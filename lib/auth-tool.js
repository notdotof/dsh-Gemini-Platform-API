/**
 * DSH raw ToolDefinition for gemini_auth.
 *
 * Actions:
 *   status  - secret-free report of ADC, API key presence/source/mode,
 *             authMode/effectiveAuth, project, location, provider record
 *             readiness, gcloud availability, and nextStep.
 *   login   - runs `gcloud auth application-default login --quiet` through the
 *             safe fixed-argument runner, sets the ADC quota project when a
 *             project is known, re-provisions the provider record, and returns
 *             the fresh status.
 *   refresh - re-detects project/ADC and re-provisions the provider record.
 *
 * execute always resolves to canonical JSON; normal failures never throw.
 */

import { inspectAdc, collectAuthStatus } from './status.js';
import { normalizeConfig, isPlainObject, PROJECT_PATTERN } from './config.js';
import { errorResult, truncateText } from './errors.js';
import { runGcloudCommand } from './gcloud.js';
import { createTargetResolver } from './target.js';
import { provisionProviderRecord } from './provision.js';

export const AUTH_TOOL_NAME = 'gemini_auth';
export const AUTH_ACTIONS = Object.freeze(['status', 'login', 'refresh']);
export const LOGIN_TIMEOUT_MS = 300000;
export const QUOTA_PROJECT_TIMEOUT_MS = 60000;
/**
 * Whole-tool budget: login (300 s) + quota-project update (60 s) + status and
 * gcloud probes/provisioning with a 60 s margin. Per-step timeouts stay as
 * declared above.
 */
export const AUTH_TOOL_TIMEOUT_MS = LOGIN_TIMEOUT_MS + QUOTA_PROJECT_TIMEOUT_MS + 60000;

function invalidArgument(message, hint) {
  const error = { code: 'INVALID_ARGUMENT', message };
  if (hint) error.hint = hint;
  return { ok: false, error };
}

/** Validate gemini_auth arguments; action defaults to "status". */
export function validateAuthArgs(args) {
  if (args === undefined || args === null) return { ok: true, value: { action: 'status' } };
  if (!isPlainObject(args)) {
    return invalidArgument('Arguments must be a JSON object with an optional "action" field.');
  }
  for (const key of Object.keys(args)) {
    if (key !== 'action') {
      return invalidArgument(`Unknown parameter "${truncateText(key, 40)}". Allowed parameters: action.`);
    }
  }
  const action = args.action === undefined ? 'status' : args.action;
  if (typeof action !== 'string' || !AUTH_ACTIONS.includes(action)) {
    return invalidArgument('"action" must be one of: status, login, refresh.');
  }
  return { ok: true, value: { action } };
}

const STATUS_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    adc: {
      type: 'object',
      additionalProperties: true,
      properties: {
        found: { type: 'boolean', description: 'True when an ADC file was read.' },
        valid: { type: 'boolean', description: 'True when the ADC file parses as authorized_user or service_account.' },
        path: { type: 'string', description: 'ADC file path checked (absolute).' },
        type: { type: 'string', description: 'ADC credential type, or empty when unknown.' },
        projectHint: { type: 'string', description: 'quota_project_id/project_id from the ADC file, or empty.' },
      },
      required: ['found', 'valid', 'path'],
    },
    apiKey: {
      type: 'object',
      additionalProperties: true,
      properties: {
        present: { type: 'boolean', description: 'True when an API key was found via apiKeyEnv or GOOGLE_API_KEY/GOOGLE_CLOUD_API_KEY/GEMINI_API_KEY.' },
        source: { type: 'string', description: 'Environment/credential reference name only (never the key value), or empty when absent.' },
        mode: { type: 'string', description: 'Effective API key mode: express or standard; empty when no key is present.' },
      },
      required: ['present', 'source', 'mode'],
    },
    authMode: { type: 'string', description: 'Configured authentication mode: auto, adc, or apiKey.' },
    effectiveAuth: { type: 'string', description: 'Effective authentication path: apiKey, adc, or none.' },
    project: { type: 'string', description: 'Resolved GCP project id, or empty when none was found.' },
    location: { type: 'string', description: 'Location the gemini_generate and gemini_models tools will use next (default global).' },
    selectorLocation: { type: 'string', description: 'Location currently stored for the model selector credential record (may differ while auto-failover is active); empty when no valid record location exists.' },
    autoFailover: { type: 'boolean', description: 'True when cross-region failover (global/us/eu) is enabled (default true).' },
    providerRecord: {
      type: 'object',
      additionalProperties: true,
      properties: {
        key: { type: 'string', description: 'DSH credential record key.' },
        present: { type: 'boolean', description: 'True when a record exists.' },
        kind: { type: 'string', description: 'Record kind, or empty when absent.' },
        ready: { type: 'boolean', description: 'True when the record carries the expected provider env.' },
        reason: { type: 'string', description: 'Empty when ready; otherwise a short reason code.' },
      },
      required: ['key', 'present', 'ready', 'reason'],
    },
    gcloud: {
      type: 'object',
      additionalProperties: true,
      properties: {
        available: { type: 'boolean', description: 'True when gcloud --version succeeded.' },
        version: { type: 'string', description: 'First line of gcloud --version when available.' },
      },
      required: ['available'],
    },
    ready: { type: 'boolean', description: 'True when the tools are usable: ADC is valid with a project, or a usable API key is present (express, or standard with a project).' },
    nextStep: { type: 'string', description: 'Actionable next step, without secrets.' },
  },
  required: ['adc', 'apiKey', 'authMode', 'effectiveAuth', 'project', 'location', 'selectorLocation', 'providerRecord', 'gcloud', 'ready', 'nextStep'],
};

export const AUTH_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'True when the action succeeded.' },
    action: { type: 'string', description: 'Requested action: status, login, refresh; "invalid" for rejected arguments.' },
    status: STATUS_SCHEMA,
    provision: {
      type: 'object',
      additionalProperties: true,
      properties: {
        attempted: { type: 'boolean' },
        changed: { type: 'boolean' },
        reason: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['attempted', 'changed', 'reason'],
    },
    login: {
      type: 'object',
      additionalProperties: true,
      properties: {
        attempted: { type: 'boolean' },
        ok: { type: 'boolean' },
      },
      required: ['attempted', 'ok'],
    },
    quotaProject: {
      type: 'object',
      additionalProperties: true,
      properties: {
        project: { type: 'string' },
        applied: { type: 'boolean' },
        skipped: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['applied'],
    },
    hint: { type: 'string', description: 'Actionable next step.' },
    error: {
      type: 'object',
      additionalProperties: true,
      properties: {
        code: { type: 'string', description: 'Stable error code such as AUTH_FAILED, INVALID_ARGUMENT, or ABORTED.' },
        status: { type: 'integer', description: 'HTTP status when the failure came from an HTTP response.' },
        message: { type: 'string', description: 'Bounded, human-readable failure detail.' },
        hint: { type: 'string', description: 'Actionable next step for the error.' },
      },
      required: ['code', 'message'],
    },
  },
  required: ['ok'],
  additionalProperties: true,
};

function buildDescription() {
  return [
    'Inspect or repair Google Cloud Application Default Credentials (ADC) or API key authentication and the DSH Gemini Platform provider record.',
    'Actions: status (default) reports ADC found/type, API key presence/source/mode (never the key), authMode, effectiveAuth, resolved project, tool location, selector location, autoFailover, provider record readiness, gcloud availability, and nextStep without secrets;',
    'login runs "gcloud auth application-default login --quiet" (ADC only; opens a browser; up to 300 s), sets the ADC quota project when a project is known, provisions the provider record, and returns the fresh status;',
    'refresh re-detects ADC/project/API key (from apiKeyEnv, GOOGLE_API_KEY, GOOGLE_CLOUD_API_KEY, or GEMINI_API_KEY) and provisions the ADC provider record.',
    'Success: {ok:true, action, status, login?, quotaProject?, provision?}. Failure: {ok:false, action, error:{code, message, hint?}, status?}.',
  ].join(' ');
}

function buildParameters() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: {
        type: 'string',
        enum: [...AUTH_ACTIONS],
        description: 'status (default): report state; login: run gcloud ADC login and set the quota project; refresh: re-detect ADC/project/API key and update the provider record.',
      },
    },
  };
}

function abortedAuthResult(action) {
  return {
    ok: false,
    action,
    error: { code: 'ABORTED', message: 'The gemini_auth request was cancelled.' },
  };
}

/**
 * Build the gemini_auth ToolDefinition.
 *
 * @param {object} [options]
 * @param {object} [options.config]
 * @param {object} [options.env]
 * @param {Function} [options.readFile] async ADC file reader
 * @param {Function} [options.runGcloud] fixed-arg runner (injectable for tests)
 * @param {Function} [options.resolveCredential] DSH credential ref resolver
 * @param {Function} [options.getCredentials] returns the DSH credentials service
 * @param {object} [options.credentials] credentials service (alternative to getCredentials)
 * @param {string} [options.platform]
 * @param {number} [options.loginTimeoutMs]
 * @param {number} [options.quotaProjectTimeoutMs]
 */
export function createGeminiAuthTool({
  config = {},
  env = process.env,
  readFile,
  runGcloud,
  resolveCredential,
  getCredentials,
  credentials,
  platform = process.platform,
  loginTimeoutMs = LOGIN_TIMEOUT_MS,
  quotaProjectTimeoutMs = QUOTA_PROJECT_TIMEOUT_MS,
} = {}) {
  const settings = normalizeConfig(config);
  const runner = typeof runGcloud === 'function' ? runGcloud : runGcloudCommand;
  const resolver = createTargetResolver({
    config: settings,
    env,
    readFile,
    resolveCredential,
    runGcloud: runner,
    platform,
  });
  const credentialsGetter = () => (typeof getCredentials === 'function' ? getCredentials() : credentials);

  async function buildStatus(signal) {
    return collectAuthStatus({
      config: settings,
      env,
      platform,
      readFile,
      resolveTarget: resolver.resolveTarget,
      resolveApiKey: resolver.resolveApiKey,
      resolveExplicitProject: resolver.resolveExplicitProject,
      runGcloud: runner,
      getCredentials: credentialsGetter,
      signal,
    });
  }

  async function detectAndProvision(target, signal) {
    const adc = await inspectAdc({ overrideAdcPath: target.adcPath, env, platform, readFile });
    const provision = await provisionProviderRecord({
      credentials: credentialsGetter(),
      project: target.project,
      location: target.location,
      adcPath: adc.path ?? undefined,
      adcFound: adc.found && adc.valid,
    });
    return provision;
  }

  async function runStatus(signal) {
    const status = await buildStatus(signal);
    return { ok: true, action: 'status', status };
  }

  async function runRefresh(signal) {
    const target = await resolver.resolveTarget({ signal });
    const provision = await detectAndProvision(target, signal);
    const status = await buildStatus(signal);
    return { ok: true, action: 'refresh', provision, status };
  }

  async function runLogin(signal) {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      if (signal?.aborted) return abortedAuthResult('login');
      const before = await resolver.resolveTarget({ signal: controller.signal });
      if (signal?.aborted) return abortedAuthResult('login');
      await runner(['auth', 'application-default', 'login', '--quiet'], {
        signal: controller.signal,
        timeoutMs: loginTimeoutMs,
      });
      if (signal?.aborted) return abortedAuthResult('login');

      let target = await resolver.resolveTarget({ signal: controller.signal });
      const project = before.project || target.project;
      let quotaProject;
      if (project && PROJECT_PATTERN.test(project)) {
        try {
          await runner(['auth', 'application-default', 'set-quota-project', project], {
            signal: controller.signal,
            timeoutMs: quotaProjectTimeoutMs,
          });
          quotaProject = { project, applied: true };
        } catch (error) {
          if (signal?.aborted || error?.code === 'ABORTED') return abortedAuthResult('login');
          quotaProject = {
            project,
            applied: false,
            message: truncateText(error?.message ?? 'gcloud auth application-default set-quota-project failed', 200),
          };
        }
      } else if (project) {
        quotaProject = {
          project,
          applied: false,
          message: 'The resolved project id is not a valid GCP project id; the quota project was not set.',
        };
      } else {
        quotaProject = { applied: false, skipped: 'no-project' };
      }
      if (signal?.aborted) return abortedAuthResult('login');

      // set-quota-project rewrites the ADC file; re-resolve so the provider
      // record carries the final ADC path and project.
      target = await resolver.resolveTarget({ signal: controller.signal });
      const provision = await detectAndProvision(target, controller.signal);
      const status = await buildStatus(controller.signal);
      return {
        ok: true,
        action: 'login',
        login: { attempted: true, ok: true },
        quotaProject,
        provision,
        status,
      };
    } catch (error) {
      if (signal?.aborted || error?.code === 'ABORTED') return abortedAuthResult('login');
      let status;
      try {
        status = await buildStatus();
      } catch {
        status = undefined;
      }
      const result = {
        ok: false,
        action: 'login',
        login: { attempted: true, ok: false },
        error: {
          code: 'AUTH_FAILED',
          message: truncateText(`gcloud auth application-default login failed: ${error?.message ?? 'gcloud failed'}.`, 800),
          hint: 'Install the Google Cloud CLI if it is missing, then run gemini_auth action "login" again, or run "gcloud auth application-default login" in a terminal. If the browser login already finished, call gemini_auth action "refresh".',
        },
      };
      if (status) result.status = status;
      return result;
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  return {
    name: AUTH_TOOL_NAME,
    description: buildDescription(),
    parameters: buildParameters(),
    output: {
      schema: AUTH_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    timeoutMs: AUTH_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args, exec = {}) {
      const signal = exec?.signal;
      const hintedAction = isPlainObject(args) && typeof args.action === 'string' && AUTH_ACTIONS.includes(args.action)
        ? args.action
        : 'status';
      if (signal?.aborted) return abortedAuthResult(hintedAction);
      const validated = validateAuthArgs(args);
      if (!validated.ok) {
        const action = isPlainObject(args) && typeof args.action === 'string' ? args.action : 'invalid';
        return { action, ...validated };
      }
      const action = validated.value.action;
      try {
        if (action === 'status') return await runStatus(signal);
        if (action === 'refresh') return await runRefresh(signal);
        return await runLogin(signal);
      } catch (error) {
        if (signal?.aborted) return abortedAuthResult(action);
        return { action, ...errorResult(error) };
      }
    },
  };
}
