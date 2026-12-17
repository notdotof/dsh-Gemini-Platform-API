/**
 * Secret-free auth status detection shared by the gemini_auth tool and
 * scripts/setup.mjs.
 *
 * Status output never contains API keys, token values, refresh tokens, client
 * secrets, private keys, or the `key` field of the provider credential record.
 */

import { readFile as fsReadFile } from 'node:fs/promises';
import { adcCandidatePaths, defaultAdcPath, parseAdcCredentials } from './auth.js';
import {
  DEFAULT_CONFIG,
  LOCATION_PATTERN,
  PROJECT_PATTERN,
  effectiveApiKeyMode,
  effectiveAuthMode,
  isPlainObject,
  normalizeConfig,
} from './config.js';
import { checkGcloud } from './gcloud.js';
import { isLocationPinned } from './failover.js';
import {
  PROVIDER_RECORD_KEY,
  expectedProviderEnv,
  providerRecordReason,
  providerRecordReady,
} from './provision.js';
import { createTargetResolver } from './target.js';

function trimmed(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function validProject(value) {
  return typeof value === 'string' && PROJECT_PATTERN.test(value);
}

function validLocation(value) {
  return typeof value === 'string' && LOCATION_PATTERN.test(value);
}

/**
 * Inspect ADC candidates without exposing any secret field. The first valid
 * candidate wins; when none is valid, the first readable one is reported so a
 * broken override is still visible. This is the same preference order the
 * token reader uses (it skips unreadable or invalid files and keeps looking).
 *
 * @param {{ overrideAdcPath?: string, env?: object, platform?: string, readFile?: Function }} [options]
 * @returns {Promise<{found: boolean, valid: boolean, path: string | null, defaultPath: string, type: string | null, projectHint: string | null}>}
 */
export async function inspectAdc({
  overrideAdcPath,
  env = process.env,
  platform = process.platform,
  readFile = (filePath, encoding) => fsReadFile(filePath, encoding),
} = {}) {
  const defaultPath = defaultAdcPath(env, platform);
  const candidates = adcCandidatePaths({ override: overrideAdcPath, env, platform });
  let firstReadable;
  for (const candidate of candidates) {
    let raw;
    try {
      raw = await readFile(candidate, 'utf8');
    } catch {
      // Try the next candidate.
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      if (!firstReadable) {
        firstReadable = { found: true, valid: false, path: candidate, defaultPath, type: null, projectHint: null };
      }
      continue;
    }
    let valid = false;
    try {
      parseAdcCredentials(raw, candidate);
      valid = true;
    } catch {
      valid = false;
    }
    const type = isPlainObject(parsed) && typeof parsed.type === 'string' ? trimmed(parsed.type) ?? null : null;
    const projectHint = isPlainObject(parsed)
      ? (trimmed(parsed.quota_project_id) ?? trimmed(parsed.project_id) ?? null)
      : null;
    const info = { found: true, valid, path: candidate, defaultPath, type, projectHint };
    if (valid) return info;
    if (!firstReadable) firstReadable = info;
  }
  return firstReadable ?? { found: false, valid: false, path: null, defaultPath, type: null, projectHint: null };
}

function nextStepFor({
  adc,
  targetProject,
  adcProjectValid,
  explicitProject,
  explicitProjectValid,
  locationValid,
  apiKeyMode,
  effectiveAuth,
  providerRecord,
  gcloud,
  locationDrift,
}) {
  if (effectiveAuth === 'none') {
    return 'Set an API key: GOOGLE_API_KEY (or GOOGLE_CLOUD_API_KEY, GEMINI_API_KEY, or the apiKeyEnv reference in the gemini-platform plugin config), or call gemini_auth action "login" and set authMode to "adc".';
  }
  if (effectiveAuth === 'apiKey') {
    if (apiKeyMode === 'standard' && !explicitProject) {
      return 'Standard API key mode needs an explicit GCP project: set project in the gemini-platform plugin config, GOOGLE_CLOUD_PROJECT, or GCLOUD_PROJECT (ADC/gcloud projects are not used for API key auth), or set apiKeyMode to "express".';
    }
    if (apiKeyMode === 'standard' && (!explicitProjectValid || !locationValid)) {
      return 'The configured GCP project or location is invalid for standard API key mode: set a valid project (letters, digits, hyphens, dots, colons; up to 128 characters) and a valid location such as global or us-central1 (plugin config or GOOGLE_CLOUD_LOCATION), or set apiKeyMode to "express".';
    }
    return `API key auth is ready for gemini_generate and gemini_models (${apiKeyMode} mode). For the "Gemini Platform (GCP)" model selector, provide ADC (gemini_auth action "login") or the provider key: GOOGLE_CLOUD_API_KEY or a DSH credential key.`;
  }
  if (!adc.found) {
    if (!gcloud.available) {
      return `Install the Google Cloud CLI, then run gemini_auth action "login" (or place an ADC file at ${adc.defaultPath}).`;
    }
    return 'Run gemini_auth action "login" to sign in with Application Default Credentials.';
  }
  if (!adc.valid) {
    return 'The ADC file exists but is not a usable authorized_user or service_account credential; run gemini_auth action "login" to recreate it.';
  }
  if (!targetProject) {
    return 'Set a GCP project: configure project in the gemini-platform plugin, set GOOGLE_CLOUD_PROJECT, or run "gcloud config set project PROJECT".';
  }
  if (!adcProjectValid || !locationValid) {
    return 'The resolved GCP project or location is invalid: set a valid project (letters, digits, hyphens, dots, colons; up to 128 characters) and a valid location such as global or us-central1 in the gemini-platform plugin config, the environment, ADC, or gcloud settings.';
  }
  if (locationDrift) {
    return 'Ready for gemini_generate and gemini_models. The model selector\'s provider record currently points at a failover location instead of the configured one; the next selector failure advances it. Use gemini_models to list models, then select a model in the "Gemini Platform (GCP)" model selector or call gemini_generate.';
  }
  if (!providerRecord.ready) {
    if (providerRecord.reason === 'no-credentials-service') {
      return 'The DSH credentials service is unavailable in this context; inside DSH run gemini_auth action "refresh" to provision the provider record.';
    }
    if (providerRecord.reason === 'conflict') {
      return 'The existing llm-pi-ai/google-vertex credential record is not an api-key record; leave it untouched or remove it in DSH, then run gemini_auth action "refresh".';
    }
    if (providerRecord.reason === 'read-error') {
      return 'The provider credential record could not be read; run gemini_auth action "refresh" to retry provisioning.';
    }
    return 'Run gemini_auth action "refresh" to provision or update the Gemini Platform provider record.';
  }
  return 'Ready. Use gemini_models to list models, then select a model in the "Gemini Platform (GCP)" model selector or call gemini_generate.';
}

/**
 * Assemble the complete secret-free status report.
 *
 * @param {object} options
 * @param {object} [options.config] plugin row config
 * @param {object} [options.env]
 * @param {string} [options.platform]
 * @param {Function} [options.readFile]
 * @param {Function} options.resolveTarget async ({signal}) => {project, location, adcPath}
 * @param {Function} [options.resolveApiKey] async () => {key, source} (from a target resolver)
 * @param {Function} [options.resolveExplicitProject] async () => string | undefined (from a target resolver)
 * @param {Function} [options.runGcloud]
 * @param {Function} [options.getCredentials] returns the DSH credentials service or undefined
 * @param {boolean} [options.probeGcloud] set false to skip the `gcloud --version` probe
 * @param {AbortSignal} [options.signal]
 */
export async function collectAuthStatus({
  config = {},
  env = process.env,
  platform = process.platform,
  readFile,
  resolveTarget,
  resolveApiKey,
  resolveExplicitProject,
  runGcloud,
  getCredentials,
  probeGcloud = true,
  signal,
} = {}) {
  const settings = normalizeConfig(config);
  const fallbackResolver = createTargetResolver({ config: settings, env, platform });
  const target = await resolveTarget({ signal });
  const location = target.location || settings.location || DEFAULT_CONFIG.location;
  const adc = await inspectAdc({ overrideAdcPath: target.adcPath, env, platform, readFile });
  const keyInfo = typeof resolveApiKey === 'function'
    ? await resolveApiKey()
    : await fallbackResolver.resolveApiKey();
  const explicitProject = typeof resolveExplicitProject === 'function'
    ? await resolveExplicitProject()
    : await fallbackResolver.resolveExplicitProject();
  const apiKeyPresent = Boolean(keyInfo?.key);
  const apiKeyMode = apiKeyPresent ? effectiveApiKeyMode(settings.apiKeyMode, explicitProject) : '';
  const effectiveAuth = effectiveAuthMode(settings.authMode, apiKeyPresent);
  const adcProject = target.project || null;
  const project = effectiveAuth === 'adc'
    ? adcProject
    : effectiveAuth === 'apiKey' && apiKeyMode === 'express'
      ? null
      : explicitProject || null;

  const credentials = typeof getCredentials === 'function' ? getCredentials() : undefined;
  const desired = expectedProviderEnv({ project: adcProject ?? undefined, location, adcPath: adc.path ?? undefined });
  let selectorLocation = '';
  let locationDrift = false;
  let providerRecord = {
    key: PROVIDER_RECORD_KEY,
    present: false,
    kind: null,
    ready: false,
    reason: 'no-credentials-service',
  };
  if (credentials && typeof credentials.readRecord === 'function') {
    let readable = true;
    let record;
    try {
      record = await credentials.readRecord(PROVIDER_RECORD_KEY);
    } catch {
      readable = false;
    }
    if (!readable) {
      providerRecord = {
        key: PROVIDER_RECORD_KEY,
        present: false,
        kind: null,
        ready: false,
        reason: 'read-error',
      };
    } else {
      const present = record !== undefined && record !== null;
      const kind = isPlainObject(record) && typeof record.kind === 'string' ? record.kind : null;
      let reason = providerRecordReady(record, desired) ? null : providerRecordReason(record, desired);
      const recordLocation = isPlainObject(record?.env) ? trimmed(record.env.GOOGLE_CLOUD_LOCATION) : undefined;
      if (recordLocation && validLocation(recordLocation)) selectorLocation = recordLocation;
      const pinned = isLocationPinned({
        explicitLocation: settings.location,
        primaryLocation: location,
        fallbackLocations: settings.fallbackLocations,
      });
      if (reason === 'stale' && settings.autoFailover && !pinned && recordLocation && validLocation(recordLocation)
        && record.env.GOOGLE_CLOUD_PROJECT === desired.GOOGLE_CLOUD_PROJECT
        && record.env.GOOGLE_APPLICATION_CREDENTIALS === desired.GOOGLE_APPLICATION_CREDENTIALS) {
        locationDrift = true;
      }
      if (!adcProject || !adc.path) reason = reason ?? 'missing';
      providerRecord = {
        key: PROVIDER_RECORD_KEY,
        present,
        kind,
        ready: reason === null,
        reason,
      };
    }
  }

  const gcloud = probeGcloud
    ? await checkGcloud({ runGcloud, signal })
    : { available: false };
  const adcProjectValid = validProject(adcProject);
  const explicitProjectValid = validProject(explicitProject);
  const locationValid = validLocation(location);
  const adcReady = effectiveAuth === 'adc' && adc.valid && adcProjectValid && locationValid;
  const apiKeyReady = effectiveAuth === 'apiKey' && apiKeyPresent
    && (apiKeyMode === 'express' || (apiKeyMode === 'standard' && explicitProjectValid && locationValid));
  const ready = adcReady || apiKeyReady;
  const nextStep = nextStepFor({
    adc,
    targetProject: adcProject,
    adcProjectValid,
    explicitProject,
    explicitProjectValid,
    locationValid,
    apiKeyMode,
    effectiveAuth,
    providerRecord,
    gcloud,
    locationDrift,
  });
  const status = {
    adc: {
      found: adc.found,
      valid: adc.valid,
      path: adc.path ?? adc.defaultPath,
      type: adc.type ?? '',
      projectHint: adc.projectHint ?? '',
    },
    apiKey: {
      present: apiKeyPresent,
      source: apiKeyPresent ? (keyInfo?.source ?? '') : '',
      mode: apiKeyMode,
    },
    authMode: settings.authMode,
    effectiveAuth,
    project: project ?? '',
    location,
    selectorLocation,
    autoFailover: settings.autoFailover,
    providerRecord: {
      key: providerRecord.key,
      present: providerRecord.present,
      kind: providerRecord.kind ?? '',
      ready: providerRecord.ready,
      reason: providerRecord.reason ?? '',
    },
    gcloud: gcloud.version ? { available: gcloud.available, version: gcloud.version } : { available: gcloud.available },
    ready,
    nextStep,
  };
  return status;
}
