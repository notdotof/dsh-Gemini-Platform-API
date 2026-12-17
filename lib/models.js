/**
 * DSH raw ToolDefinition for gemini_models: the live Google Cloud Gemini
 * Platform publisher-model catalog.
 *
 * ADC requests use the us-central1 catalog host (the documented publisher
 * models listing), with the global host as fallback, and carry the bearer
 * token plus X-Goog-User-Project. Standard API keys use the same two hosts
 * with x-goog-api-key plus x-goog-user-project. Express API keys are
 * projectless and try only the global catalog host with x-goog-api-key.
 * Parameters: scope (chat|gemini|all), optional search, and limit (1..300,
 * default 100). Results are sorted with recommended/stable models first and
 * never include secrets.
 */

import { createAuth } from './auth.js';
import { effectiveAuthMode, isPlainObject, normalizeConfig } from './config.js';
import {
  GeminiError,
  abortedResult,
  createHttpError,
  errorResult,
  redactText,
  timeoutResult,
  truncateText,
} from './errors.js';
import { createTargetResolver } from './target.js';

export const MODELS_TOOL_NAME = 'gemini_models';
export const MODELS_US_URL = 'https://us-central1-aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=200';
export const MODELS_GLOBAL_URL = 'https://aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=200';
export const MODEL_SCOPES = Object.freeze(['chat', 'gemini', 'all']);
export const MODELS_DEFAULT_LIMIT = 100;
export const MODELS_MAX_LIMIT = 300;
export const MODELS_SEARCH_MAX_CHARS = 200;

/** Model-id tokens that mark non-chat Gemini variants. */
export const CHAT_EXCLUDED_TOKENS = Object.freeze([
  'image',
  'tts',
  'live',
  'transcribe',
  'audio',
  'embedding',
  'veo',
  'imagen',
  'lyria',
  'robotics',
  'computer-use',
  'deep-research',
  'nano-banana',
  'omni',
]);

/** Recommended ids always sort first, in this order. */
export const RECOMMENDED_MODELS = Object.freeze(['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite']);

const TOOL_TIMEOUT_MARGIN_MS = 60000;
const TOOL_TIMEOUT_MIN_MS = 30000;
const TOOL_TIMEOUT_MAX_MS = 600000;

/**
 * Chat-capability heuristic for a model id: a Gemini model whose id carries
 * none of the excluded modality/tooling tokens.
 */
export function isChatModel(id) {
  const lower = String(id ?? '').toLowerCase();
  if (!lower.includes('gemini')) return false;
  return !CHAT_EXCLUDED_TOKENS.some(token => lower.includes(token));
}

/** Normalize one publisherModels entry into {id, versionId, launchStage, chat}. */
export function parsePublisherModel(entry) {
  if (!isPlainObject(entry)) return undefined;
  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  if (!name) return undefined;
  const id = name.replace(/^publishers\/google\/models\//, '').replace(/^models\//, '').trim();
  if (!id || id.includes('/')) return undefined;
  return {
    id,
    versionId: typeof entry.versionId === 'string' ? entry.versionId.trim() : '',
    launchStage: typeof entry.launchStage === 'string' ? entry.launchStage.trim() : '',
    chat: isChatModel(id),
  };
}

function invalidArgument(message, hint) {
  const error = { code: 'INVALID_ARGUMENT', message };
  if (hint) error.hint = hint;
  return { ok: false, error };
}

/** Validate gemini_models arguments. */
export function validateModelsInput(args) {
  const source = args === undefined || args === null ? {} : args;
  if (!isPlainObject(source)) return invalidArgument('Arguments must be a JSON object with optional "scope", "search", and "limit" fields.');
  for (const key of Object.keys(source)) {
    if (!['scope', 'search', 'limit'].includes(key)) {
      return invalidArgument(`Unknown parameter "${truncateText(key, 40)}". Allowed parameters: scope, search, limit.`);
    }
  }
  const scope = source.scope === undefined ? 'chat' : source.scope;
  if (typeof scope !== 'string' || !MODEL_SCOPES.includes(scope)) {
    return invalidArgument('"scope" must be one of: chat, gemini, all.');
  }
  let search;
  if (source.search !== undefined) {
    if (typeof source.search !== 'string') return invalidArgument('"search" must be a string.');
    if (source.search.length > MODELS_SEARCH_MAX_CHARS) {
      return invalidArgument(`"search" is too long (${source.search.length} characters); the maximum is ${MODELS_SEARCH_MAX_CHARS}.`);
    }
    const trimmed = source.search.trim();
    if (trimmed) search = trimmed;
  }
  const limit = source.limit === undefined ? MODELS_DEFAULT_LIMIT : source.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > MODELS_MAX_LIMIT) {
    return invalidArgument(`"limit" must be an integer between 1 and ${MODELS_MAX_LIMIT}.`);
  }
  const value = { scope, limit };
  if (search !== undefined) value.search = search;
  return { ok: true, value };
}

function stabilityRank(model) {
  const id = model.id.toLowerCase();
  const recommended = RECOMMENDED_MODELS.indexOf(id);
  if (recommended >= 0) return recommended;
  const stage = (model.launchStage || '').toUpperCase();
  if (stage.includes('DEPRECATED') || stage.includes('DECOMMISSION')) return 90;
  const previewish = /preview|experimental|private/.test(id) || stage.includes('PREVIEW');
  if (previewish) return 50;
  if (stage === '' || stage === 'GA' || stage === 'GENERALLY_AVAILABLE' || stage === 'STABLE') return 30;
  return 40;
}

function variantRank(id) {
  const lower = id.toLowerCase();
  if (lower.includes('flash-lite')) return 1;
  if (lower.includes('flash')) return 0;
  if (lower.includes('pro')) return 2;
  return 3;
}

/** Deterministic comparator: recommended, then stable, then id. */
export function compareModels(a, b) {
  const stable = stabilityRank(a) - stabilityRank(b);
  if (stable !== 0) return stable;
  const variant = variantRank(a.id) - variantRank(b.id);
  if (variant !== 0) return variant;
  return a.id.localeCompare(b.id);
}

/** Filter, sort, and bound a parsed model list. */
export function selectModels(models, { scope, search, limit }) {
  const needle = typeof search === 'string' ? search.trim().toLowerCase() : '';
  const filtered = [];
  for (const model of models) {
    if (scope === 'chat' && !model.chat) continue;
    if (scope === 'gemini' && !model.id.toLowerCase().includes('gemini')) continue;
    if (needle && !model.id.toLowerCase().includes(needle)) continue;
    filtered.push(model);
  }
  filtered.sort(compareModels);
  const total = filtered.length;
  const selected = filtered.slice(0, limit);
  let hint;
  if (total === 0) {
    hint = `No models matched scope "${scope}"${needle ? ` and search "${truncateText(search, 80)}"` : ''}. Try scope "all" or a shorter search.`;
  } else if (selected.length < total) {
    hint = `Showing ${selected.length} of ${total} matching models; raise limit (max ${MODELS_MAX_LIMIT}) or narrow search. Use any listed model id with gemini_generate.`;
  } else {
    hint = 'Use any listed model id (bare id, no "models/" prefix) with gemini_generate.';
  }
  return { total, models: selected, hint };
}

export const MODELS_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'True when the catalog was listed.' },
    scope: { type: 'string', description: 'Applied scope: chat, gemini, or all.' },
    total: { type: 'integer', description: 'Number of models matching scope and search before the limit.' },
    returned: { type: 'integer', description: 'Number of models in this result.' },
    models: {
      type: 'array',
      description: 'Matching models, recommended/stable first.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Bare model id (no "models/" prefix).' },
          versionId: { type: 'string', description: 'Catalog versionId, or empty when absent.' },
          launchStage: { type: 'string', description: 'Catalog launchStage, or empty when absent.' },
          chat: { type: 'boolean', description: 'True when the id passes the chat-capability heuristic.' },
        },
        required: ['id', 'versionId', 'launchStage', 'chat'],
      },
    },
    source: { type: 'string', description: 'Catalog host that answered: us-central1 or global.' },
    hint: { type: 'string', description: 'Actionable next step.' },
    error: {
      type: 'object',
      additionalProperties: true,
      properties: {
        code: { type: 'string', description: 'Stable error code such as AUTH_MISSING, PERMISSION_DENIED, or NETWORK_ERROR.' },
        status: { type: 'integer', description: 'HTTP status code when the failure came from an HTTP response.' },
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
    'List the available Google Cloud Gemini Platform publisher models using Application Default Credentials (ADC) or a configured API key (express keys are projectless and may have a limited catalog; standard keys require an explicit project).',
    'Scopes: chat (default; text chat-capable Gemini models, excluding image/tts/live/transcribe/audio/embedding/veo/imagen/lyria/robotics/computer-use/deep-research/nano-banana/omni variants), gemini (all Gemini models), all (every publisher model).',
    'Optional search filters by model id substring; limit is 1-300 (default 100).',
    'Success: {ok:true, scope, total, returned, models:[{id, versionId, launchStage, chat}], source, hint}.',
    'Pass any returned id to gemini_generate. Failure: {ok:false, error:{code, status?, message, hint?}}.',
  ].join(' ');
}

function buildParameters() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      scope: {
        type: 'string',
        enum: [...MODEL_SCOPES],
        description: 'chat (default): text chat models; gemini: all Gemini ids; all: every publisher model.',
      },
      search: {
        type: 'string',
        maxLength: MODELS_SEARCH_MAX_CHARS,
        description: 'Optional case-insensitive substring filter on the model id.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: MODELS_MAX_LIMIT,
        description: `Maximum models to return, 1-${MODELS_MAX_LIMIT}. Defaults to ${MODELS_DEFAULT_LIMIT}.`,
      },
    },
  };
}

/**
 * Build the gemini_models ToolDefinition.
 *
 * @param {object} [options]
 * @param {object} [options.config]
 * @param {object} [options.env]
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.readFile]
 * @param {Function} [options.runGcloud]
 * @param {Function} [options.resolveCredential]
 * @param {Function} [options.now]
 * @param {string} [options.platform]
 */
export function createGeminiModelsTool({
  config = {},
  env = process.env,
  fetchImpl = globalThis.fetch,
  readFile,
  runGcloud,
  resolveCredential,
  now = Date.now,
  platform = process.platform,
} = {}) {
  const settings = normalizeConfig(config);
  const resolver = createTargetResolver({
    config: settings,
    env,
    readFile,
    resolveCredential,
    runGcloud,
    platform,
  });
  const auth = createAuth({ env, fetchImpl, readFile, runGcloud, now, platform });
  const timeoutMs = Math.min(
    Math.max(settings.timeoutMs + TOOL_TIMEOUT_MARGIN_MS, TOOL_TIMEOUT_MIN_MS),
    TOOL_TIMEOUT_MAX_MS,
  );

  async function listCatalog(input, { signal } = {}) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, settings.timeoutMs);
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    let secrets = [];
    try {
      if (signal?.aborted) return abortedResult();
      if (timedOut) return timeoutResult(settings.timeoutMs);

      let keyTarget;
      if (settings.authMode !== 'adc') {
        keyTarget = await resolver.resolveApiKeyTarget();
        if (signal?.aborted) return abortedResult();
        if (timedOut) return timeoutResult(settings.timeoutMs);
      }
      const effective = effectiveAuthMode(settings.authMode, Boolean(keyTarget?.key));
      if (effective === 'none') {
        throw new GeminiError('AUTH_MISSING', 'API key authentication is enabled but no API key was found.', {
          hint: 'Set GOOGLE_API_KEY (or GOOGLE_CLOUD_API_KEY, GEMINI_API_KEY, or the apiKeyEnv credential reference in the gemini-platform plugin config), or call gemini_auth action "login" and set authMode to "adc".',
        });
      }

      let attempts;
      if (effective === 'apiKey') {
        secrets = [keyTarget.key];
        const acceptHeader = { accept: 'application/json' };
        if (keyTarget.mode === 'express') {
          attempts = [{
            url: MODELS_GLOBAL_URL,
            source: 'global',
            headers: { ...acceptHeader, 'x-goog-api-key': keyTarget.key },
          }];
        } else {
          if (!keyTarget.project) {
            throw new GeminiError('CONFIG_ERROR', 'No GCP project id was resolved for the model catalog request in standard API key mode.', {
              hint: 'Set project in the gemini-platform plugin config, GOOGLE_CLOUD_PROJECT, or GCLOUD_PROJECT (ADC/gcloud projects are not used for API key auth), or set apiKeyMode to "express".',
            });
          }
          const headers = {
            ...acceptHeader,
            'x-goog-api-key': keyTarget.key,
            'x-goog-user-project': keyTarget.project,
          };
          attempts = [
            { url: MODELS_US_URL, source: 'us-central1', headers },
            { url: MODELS_GLOBAL_URL, source: 'global', headers },
          ];
        }
      } else {
        const target = await resolver.resolveTarget({ signal: controller.signal });
        if (signal?.aborted) return abortedResult();
        if (timedOut) return timeoutResult(settings.timeoutMs);
        if (!target.project) {
          throw new GeminiError('CONFIG_ERROR', 'No GCP project id was resolved for the model catalog request.', {
            hint: 'Set GOOGLE_CLOUD_PROJECT, configure project in the gemini-platform plugin, run "gcloud config set project PROJECT", or add quota_project_id to the ADC file; call gemini_auth action "status" for diagnostics.',
          });
        }
        const token = await auth.getAccessToken({ adcPath: target.adcPath, signal: controller.signal });
        if (signal?.aborted) return abortedResult();
        if (timedOut) return timeoutResult(settings.timeoutMs);
        secrets = [token.accessToken];
        const headers = {
          authorization: `Bearer ${token.accessToken}`,
          accept: 'application/json',
          'x-goog-user-project': target.project,
        };
        attempts = [
          { url: MODELS_US_URL, source: 'us-central1', headers },
          { url: MODELS_GLOBAL_URL, source: 'global', headers },
        ];
      }
      let catalog;
      let lastError;
      let priorityError;
      for (const attempt of attempts) {
        if (signal?.aborted) return abortedResult();
        if (timedOut) return timeoutResult(settings.timeoutMs);
        try {
          const response = await fetchImpl(attempt.url, {
            method: 'GET',
            headers: attempt.headers,
            signal: controller.signal,
          });
          const responseText = typeof response.text === 'function' ? await response.text() : '';
          if (signal?.aborted) return abortedResult();
          if (timedOut) return timeoutResult(settings.timeoutMs);
          if (!response.ok) {
            if (response.status === 401) auth.clearCache();
            throw createHttpError(response.status, response.statusText, responseText, { secrets });
          }
          let json;
          try {
            json = JSON.parse(responseText);
          } catch {
            throw new GeminiError('BAD_RESPONSE', `The Gemini Platform models API returned a non-JSON response (HTTP ${response.status}).`, {
              hint: 'Retry; if the response is an HTML page from a proxy, check network or proxy settings.',
            });
          }
          if (!isPlainObject(json) || !Array.isArray(json.publisherModels)) {
            throw new GeminiError('BAD_RESPONSE', 'The Gemini Platform models API response has no publisherModels array.', {
              hint: 'Retry; if the failure persists, check the Gemini Platform API status.',
            });
          }
          catalog = { entries: json.publisherModels, source: attempt.source };
          lastError = undefined;
          priorityError = undefined;
          break;
        } catch (error) {
          if (signal?.aborted) return abortedResult();
          if (timedOut) return timeoutResult(settings.timeoutMs);
          if (error?.name === 'AbortError') return abortedResult();
          if (error instanceof GeminiError) {
            lastError = error;
            if (!priorityError && error.status !== 404) {
              priorityError = error;
            }
          } else {
            const detail = truncateText(redactText(error?.message ?? 'network error', secrets), 200);
            lastError = new GeminiError('NETWORK_ERROR', `Could not reach the Gemini Platform models API: ${detail}`, {
              hint: 'Check network or proxy access to aiplatform.googleapis.com, then retry.',
            });
            if (!priorityError) {
              priorityError = lastError;
            }
          }
        }
      }
      if (!catalog) {
        const failure = priorityError ?? lastError ?? new GeminiError('UNKNOWN', 'The Gemini Platform models request failed.');
        if (effective === 'apiKey' && keyTarget.mode === 'express') {
          const hint = [
            failure.hint,
            'Express API keys (projectless) may have limited model-catalog support; Application Default Credentials or a standard API key with an explicit project enables the full catalog.',
          ].filter(Boolean).join(' ');
          throw new GeminiError(failure.code ?? 'UNKNOWN', redactText(failure.message ?? 'The Gemini Platform models request failed.', secrets), {
            status: failure.status,
            hint: redactText(hint, secrets),
          });
        }
        throw failure;
      }

      const parsed = [];
      for (const entry of catalog.entries) {
        const model = parsePublisherModel(entry);
        if (model) parsed.push(model);
      }
      const selected = selectModels(parsed, input);
      return {
        ok: true,
        scope: input.scope,
        total: selected.total,
        returned: selected.models.length,
        models: selected.models,
        source: catalog.source,
        hint: selected.hint,
      };
    } catch (error) {
      if (signal?.aborted) return abortedResult();
      if (timedOut) return timeoutResult(settings.timeoutMs);
      return errorResult(error, { secrets });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  return {
    name: MODELS_TOOL_NAME,
    description: buildDescription(),
    parameters: buildParameters(),
    output: {
      schema: MODELS_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec = {}) {
      const signal = exec?.signal;
      if (signal?.aborted) return abortedResult();
      const validated = validateModelsInput(args);
      if (!validated.ok) return validated;
      return listCatalog(validated.value, { signal });
    },
  };
}
