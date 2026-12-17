/**
 * Configuration defaults, normalization, and shared value patterns.
 *
 * Nothing here hardcodes a GCP project or a user-specific path. The plugin row
 * config may set project/location/adcPath explicitly; missing values are
 * resolved by lib/target.js from credential refs, the environment, ADC
 * metadata, and `gcloud config get project`, with `global` as the location
 * default.
 */

export const DEFAULT_CONFIG = Object.freeze({
  authMode: 'auto',
  apiKeyMode: 'auto',
  location: 'global',
  defaultModel: 'gemini-3.8-flash',
  timeoutMs: 120000,
  defaultMaxOutputTokens: 8192,
  // Enabled by default: on transient 408/429/5xx or network resets, requests
  // rotate across `global -> us -> eu` in a cycle. Set an explicit `location`
  // or `autoFailover: false` to pin a single region for data residency.
  autoFailover: true,
});

/** Authentication selection: auto uses an API key when present, else ADC. */
export const AUTH_MODES = Object.freeze(['auto', 'adc', 'apiKey']);
/** API key endpoint selection: auto uses standard only with an explicit project. */
export const API_KEY_MODES = Object.freeze(['auto', 'express', 'standard']);
/** API key environment/credential reference names, in default precedence order. */
export const API_KEY_ENV_NAMES = Object.freeze(['GOOGLE_API_KEY', 'GOOGLE_CLOUD_API_KEY', 'GEMINI_API_KEY']);
/** Environment/DSH credential reference names are POSIX shell identifiers. */
export const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** API keys must be printable ASCII without whitespace so they can sit in an HTTP header. */
export const API_KEY_VALUE_PATTERN = /^[\x21-\x7E]+$/;

/** Model ids are bare names such as gemini-3.8-flash (no "models/" prefix). */
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** Project ids and numbers, including domain-scoped ids such as example.com:proj. */
export const PROJECT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Locations such as global, us-central1, us, europe-west4. */
export const LOCATION_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

export const TIMEOUT_MS_MIN = 100;
export const TIMEOUT_MS_MAX = 540000;
export const MAX_OUTPUT_TOKENS_MIN = 1;
export const MAX_OUTPUT_TOKENS_MAX = 65536;

/** Plain JSON object check that rejects arrays and null. */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function trimmedString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function clampInteger(value, min, max, fallback) {
  return Number.isInteger(value) ? Math.min(Math.max(value, min), max) : fallback;
}

function normalizeFallbackLocations(value) {
  if (!Array.isArray(value)) return undefined;
  const list = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const loc = item.trim();
    if (loc && LOCATION_PATTERN.test(loc) && !list.includes(loc)) {
      list.push(loc);
    }
  }
  return list.length > 0 ? list : undefined;
}

/** Effective auth path for the configured mode and API key presence. */
export function effectiveAuthMode(authMode, apiKeyPresent) {
  if (authMode === 'adc') return 'adc';
  if (apiKeyPresent) return 'apiKey';
  return authMode === 'apiKey' ? 'none' : 'adc';
}

/**
 * Effective API key endpoint mode. Auto uses standard only when an explicit
 * project (plugin config or GOOGLE_CLOUD_PROJECT/GCLOUD_PROJECT) is set;
 * ADC/gcloud project detection never drives this choice.
 */
export function effectiveApiKeyMode(apiKeyMode, explicitProject) {
  if (apiKeyMode === 'express' || apiKeyMode === 'standard') return apiKeyMode;
  return explicitProject ? 'standard' : 'express';
}

/**
 * Normalize one config object into the supported fields.
 *
 * project, location, and adcPath stay undefined when omitted so target
 * resolution can auto-detect them. Invalid project/location strings are kept
 * so the client reports a clear CONFIG_ERROR instead of silently calling a
 * different project. An invalid defaultModel falls back to the built-in
 * default; timeout values are clamped.
 */
export function normalizeConfig(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const authModeRaw = trimmedString(source.authMode);
  const apiKeyModeRaw = trimmedString(source.apiKeyMode);
  const apiKeyEnvRaw = trimmedString(source.apiKeyEnv);
  const project = trimmedString(source.project);
  const location = trimmedString(source.location);
  const adcPath = trimmedString(source.adcPath);
  const defaultModel = trimmedString(source.defaultModel);
  const autoFailover = typeof source.autoFailover === 'boolean' ? source.autoFailover : DEFAULT_CONFIG.autoFailover;
  const fallbackLocations = normalizeFallbackLocations(source.fallbackLocations);
  return {
    authMode: AUTH_MODES.includes(authModeRaw) ? authModeRaw : DEFAULT_CONFIG.authMode,
    apiKeyMode: API_KEY_MODES.includes(apiKeyModeRaw) ? apiKeyModeRaw : DEFAULT_CONFIG.apiKeyMode,
    apiKeyEnv: apiKeyEnvRaw && CREDENTIAL_REF_PATTERN.test(apiKeyEnvRaw) ? apiKeyEnvRaw : undefined,
    project,
    location,
    adcPath,
    defaultModel: defaultModel && MODEL_PATTERN.test(defaultModel) ? defaultModel : DEFAULT_CONFIG.defaultModel,
    timeoutMs: clampInteger(source.timeoutMs, TIMEOUT_MS_MIN, TIMEOUT_MS_MAX, DEFAULT_CONFIG.timeoutMs),
    defaultMaxOutputTokens: clampInteger(
      source.defaultMaxOutputTokens,
      MAX_OUTPUT_TOKENS_MIN,
      MAX_OUTPUT_TOKENS_MAX,
      DEFAULT_CONFIG.defaultMaxOutputTokens,
    ),
    autoFailover,
    fallbackLocations,
  };
}
