#!/usr/bin/env node
/**
 * Onboarding helper for dsh-gemini-platform-api.
 *
 * Detects Application Default Credentials (ADC) or an API key from the
 * environment (GOOGLE_API_KEY / GOOGLE_CLOUD_API_KEY / GEMINI_API_KEY), runs
 * `gcloud auth application-default login` when ADC auth is active and ADC is
 * missing (or --login is given), sets the ADC quota project when a project is
 * known, prints the secret-free status, and optionally runs one live smoke
 * call. API keys are never accepted as CLI flags or printed. Uses the same lib
 * helpers as the DSH tools; Node built-ins only.
 *
 * Exit code: 0 when the plugin tools are ready (ADC valid + project, or a
 * usable API key; and --smoke text is non-empty), 1 when onboarding is
 * incomplete, 2 on bad flags.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { effectiveAuthMode, normalizeConfig, PROJECT_PATTERN } from '../lib/config.js';
import { checkGcloud, runGcloudCommand } from '../lib/gcloud.js';
import { collectAuthStatus, inspectAdc } from '../lib/status.js';
import { createTargetResolver } from '../lib/target.js';
import { createClient } from '../lib/client.js';

export const USAGE = `Usage: node scripts/setup.mjs [options]

Onboarding for the Gemini Platform API plugin: detect or create Application
Default Credentials (ADC), or use an API key from GOOGLE_API_KEY /
GOOGLE_CLOUD_API_KEY / GEMINI_API_KEY (or apiKeyEnv in plugin config), set the
ADC quota project when a project is known, and print the current status.
Inside DSH the same status is available from the gemini_auth tool.

Options:
  --project <id>     Use this GCP project for this run (default: auto-detected)
  --location <name>  Gemini Platform location (default: global)
  --login            Run "gcloud auth application-default login" (ADC) even when ADC exists
  --smoke            After setup, send one live call and expect a reply
  -h, --help         Show this help

Project detection: --project > GOOGLE_CLOUD_PROJECT/GCLOUD_PROJECT >
ADC quota_project_id/project_id > "gcloud config get project".
API key auth reads the environment/plugin config only (no API key CLI flag):
GOOGLE_API_KEY / GOOGLE_CLOUD_API_KEY / GEMINI_API_KEY or apiKeyEnv.
ADC path: GOOGLE_APPLICATION_CREDENTIALS > platform default ADC path.

Exit code: 0 when plugin tools are ready (ADC valid + project, or usable API key);
1 otherwise; 2 on bad flags.`;

export function parseOptions(argv) {
  const options = {
    project: undefined,
    location: undefined,
    login: false,
    smoke: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const take = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      index += 1;
      return value;
    };
    switch (arg) {
      case '--project': options.project = take(); break;
      case '--location': options.location = take(); break;
      case '--login': options.login = true; break;
      case '--smoke': options.smoke = true; break;
      case '-h':
      case '--help': options.help = true; break;
      default: throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function printStatus(status) {
  const adcLabel = status.adc.found
    ? `${status.adc.valid ? 'valid ' : 'invalid '}${status.adc.type || 'unknown type'}`
    : 'not found';
  console.log(`ADC: ${adcLabel}`);
  console.log(`ADC path: ${status.adc.path}`);
  if (status.adc.projectHint) console.log(`ADC project hint: ${status.adc.projectHint}`);
  console.log(`auth: ${status.authMode} (effective: ${status.effectiveAuth})`);
  console.log(`API key: ${status.apiKey.present ? `present (source: ${status.apiKey.source}, mode: ${status.apiKey.mode})` : 'not found'}`);
  console.log(`project: ${status.project || '(unresolved)'}`);
  console.log(`location: ${status.location}`);
  console.log(`autoFailover: ${status.autoFailover}`);
  console.log(`gcloud: ${status.gcloud.available ? `available${status.gcloud.version ? ` (${status.gcloud.version})` : ''}` : 'not available'}`);
  if (status.providerRecord.reason === 'no-credentials-service') {
    console.log('provider record: auto-provisioned when the plugin loads in DSH (or call gemini_auth action "refresh")');
  } else {
    console.log(`provider record: ${status.providerRecord.ready ? 'ready' : `not ready (${status.providerRecord.reason})`}`);
  }
  console.log(`nextStep: ${status.nextStep}`);
}

async function main(argv) {
  let options;
  try {
    options = parseOptions(argv);
  } catch (error) {
    console.error(`setup: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  const env = process.env;
  const config = normalizeConfig({
    ...(options.project !== undefined ? { project: options.project } : {}),
    ...(options.location !== undefined ? { location: options.location } : {}),
  });
  const resolver = createTargetResolver({ config, env, runGcloud: runGcloudCommand });
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once('SIGINT', onSigint);

  try {
    let target = await resolver.resolveTarget({ signal: controller.signal });
    let adc = await inspectAdc({ overrideAdcPath: target.adcPath, env });
    const gcloud = await checkGcloud({ runGcloud: runGcloudCommand });
    const apiKeyInfo = await resolver.resolveApiKey();
    const effectiveAuth = effectiveAuthMode(config.authMode, Boolean(apiKeyInfo.key));

    const wantLogin = options.login || (effectiveAuth === 'adc' && !adc.found);
    if (wantLogin) {
      if (!gcloud.available) {
        console.error('setup: gcloud is not available. Install the Google Cloud CLI, or set GOOGLE_APPLICATION_CREDENTIALS to an authorized_user/service_account JSON file.');
        return 1;
      }
      console.log('setup: running "gcloud auth application-default login --quiet" (a browser window will open)...');
      try {
        await runGcloudCommand(['auth', 'application-default', 'login', '--quiet'], {
          signal: controller.signal,
          timeoutMs: 300000,
        });
      } catch (error) {
        if (controller.signal.aborted) {
          console.error('setup: cancelled.');
          return 1;
        }
        console.error(`setup: gcloud ADC login failed: ${error?.message ?? 'gcloud failed'}`);
        return 1;
      }
      target = await resolver.resolveTarget({ signal: controller.signal });
      adc = await inspectAdc({ overrideAdcPath: target.adcPath, env });
    }

    if (adc.found && adc.type === 'service_account' && !wantLogin) {
      console.log('setup: using the existing service_account ADC file.');
    }

    // Set the ADC quota project when a project is known and gcloud is present.
    // API-key-only runs skip ADC mutation unless --login explicitly requested it.
    const manageAdcQuota = effectiveAuth !== 'apiKey' || options.login;
    if (manageAdcQuota && target.project && gcloud.available) {
      if (PROJECT_PATTERN.test(target.project)) {
        try {
          await runGcloudCommand(['auth', 'application-default', 'set-quota-project', target.project], {
            signal: controller.signal,
            timeoutMs: 60000,
          });
          console.log(`setup: ADC quota project set to ${target.project}`);
        } catch (error) {
          if (controller.signal.aborted) {
            console.error('setup: cancelled.');
            return 1;
          }
          console.log(`setup: could not set the ADC quota project (${error?.message ?? 'gcloud failed'}); continuing.`);
        }
      } else {
        console.log('setup: resolved project id is not a valid GCP project id; skipped setting the ADC quota project.');
      }
    } else if (!manageAdcQuota) {
      console.log('setup: API key auth is active; skipped setting the ADC quota project.');
    } else if (!target.project) {
      console.log('setup: no project resolved yet; skipped setting the ADC quota project.');
    }

    target = await resolver.resolveTarget({ signal: controller.signal });
    const status = await collectAuthStatus({
      config,
      env,
      resolveTarget: resolver.resolveTarget,
      resolveApiKey: resolver.resolveApiKey,
      resolveExplicitProject: resolver.resolveExplicitProject,
      runGcloud: runGcloudCommand,
      signal: controller.signal,
    });
    printStatus(status);

    if (!status.ready) {
      console.log('setup: INCOMPLETE');
      return 1;
    }

    if (options.smoke) {
      console.log('setup: running live smoke...');
      const client = createClient({ config, env });
      const result = await client.generate({ prompt: 'Reply ONLY with the word PONG.' }, { signal: controller.signal });
      if (!result.ok) {
        console.log(`smoke error: ${JSON.stringify(result.error)}`);
        console.log('setup: FAILED (smoke)');
        return 1;
      }
      const printable = result.text.includes('\n') ? JSON.stringify(result.text) : result.text;
      console.log(`smoke model: ${result.requestedModel} -> ${result.model}`);
      if (result.location) console.log(`smoke location: ${result.location}`);
      console.log(`smoke text: ${printable}`);
      console.log(`smoke finishReason: ${result.finishReason}`);
      if (result.text.trim().length === 0) {
        console.log('setup: FAILED (smoke returned empty visible text)');
        return 1;
      }
      console.log('setup: OK (smoke passed)');
      return 0;
    }

    console.log('setup: OK');
    return 0;
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

const invokedDirectly = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`setup: unexpected failure: ${error?.message ?? error}`);
      process.exitCode = 1;
    });
}
