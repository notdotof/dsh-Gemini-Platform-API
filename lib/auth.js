/**
 * Application Default Credentials (ADC) and OAuth token acquisition.
 *
 * Supported credential sources, in order:
 *   1. A candidate ADC file: explicit override (DSH credential ref), then
 *      GOOGLE_APPLICATION_CREDENTIALS, then the gcloud default ADC path.
 *      Types: authorized_user (refresh token) and service_account (RS256 JWT).
 *   2. `gcloud auth application-default print-access-token` as a fallback when
 *      no ADC file could produce a token.
 *
 * Access tokens live in memory only, are refreshed shortly before expiry, and
 * are never logged, returned in tool output, or written to disk. Error messages
 * redact the secret fields of the credential in use.
 */

import { createSign } from 'node:crypto';
import { readFile as fsReadFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { isPlainObject } from './config.js';
import { GeminiError, redactText, stripHtml, truncateText } from './errors.js';
import { runGcloudCommand } from './gcloud.js';

export const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
export const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

const TOKEN_SKEW_MS = 5 * 60 * 1000;
const GCLOUD_TOKEN_TTL_MS = 5 * 60 * 1000;
const GCLOUD_TOKEN_SKEW_MS = 60 * 1000;
const GCLOUD_TIMEOUT_MS = 30000;
const GCLOUD_FALLBACK_COMMAND = ['auth', 'application-default', 'print-access-token'];

const LOGIN_HINT = 'Run "gcloud auth application-default login" in a terminal, or in DSH call the gemini_auth tool with action "login", then retry.';

/** Default gcloud ADC file location for the given environment and platform. */
export function defaultAdcPath(env = process.env, platform = process.platform) {
  const configDir = typeof env.CLOUDSDK_CONFIG === 'string' ? env.CLOUDSDK_CONFIG.trim() : '';
  if (configDir) return path.join(path.resolve(configDir), 'application_default_credentials.json');
  if (platform === 'win32') {
    const appData = (typeof env.APPDATA === 'string' && env.APPDATA.trim())
      || (typeof env.USERPROFILE === 'string' && env.USERPROFILE.trim()
        ? path.join(env.USERPROFILE.trim(), 'AppData', 'Roaming')
        : undefined)
      || path.join(homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'gcloud', 'application_default_credentials.json');
  }
  const home = (typeof env.HOME === 'string' && env.HOME.trim())
    || (typeof env.USERPROFILE === 'string' && env.USERPROFILE.trim())
    || homedir();
  return path.join(home, '.config', 'gcloud', 'application_default_credentials.json');
}

/**
 * ADC file candidates in priority order: explicit override, then
 * GOOGLE_APPLICATION_CREDENTIALS, then the platform default. Absolute paths
 * are deduplicated while preserving order.
 */
export function adcCandidatePaths({ override, env = process.env, platform = process.platform } = {}) {
  const list = [];
  const add = (value) => {
    if (typeof value !== 'string' || value.trim().length === 0) return;
    const resolved = path.resolve(value.trim());
    if (!list.includes(resolved)) list.push(resolved);
  };
  add(override);
  add(env.GOOGLE_APPLICATION_CREDENTIALS);
  add(defaultAdcPath(env, platform));
  return list;
}

function defaultReadFile(filePath) {
  return fsReadFile(filePath, 'utf8');
}

function base64url(value) {
  return Buffer.from(value, 'utf8').toString('base64url');
}

/** Default runner: the safe fixed-argument runner from lib/gcloud.js. */
function defaultRunGcloud(args, { signal, timeoutMs = GCLOUD_TIMEOUT_MS } = {}) {
  return runGcloudCommand(args, { signal, timeoutMs });
}

function parseTokenUri(value) {
  if (value === undefined || value === null || value === '') return OAUTH_TOKEN_URL;
  if (typeof value !== 'string') {
    throw new GeminiError('AUTH_FAILED', 'The service_account ADC file has a non-string token_uri.', {
      hint: 'Remove token_uri to use the default https://oauth2.googleapis.com/token endpoint, or recreate the ADC file.',
    });
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new GeminiError('AUTH_FAILED', 'The service_account ADC file has an invalid token_uri.', {
      hint: 'Remove token_uri to use the default https://oauth2.googleapis.com/token endpoint, or recreate the ADC file.',
    });
  }
  if (url.protocol !== 'https:') {
    throw new GeminiError('AUTH_FAILED', 'The service_account ADC file token_uri must use https.', {
      hint: 'Remove token_uri to use the default https://oauth2.googleapis.com/token endpoint, or recreate the ADC file.',
    });
  }
  return url.toString();
}

function requiredString(record, field) {
  return typeof record[field] === 'string' && record[field].trim().length > 0 ? record[field].trim() : undefined;
}

/** Parse an ADC file's JSON into a supported credential descriptor. */
export function parseAdcCredentials(raw, filePath = 'the ADC file') {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new GeminiError('AUTH_FAILED', `The ADC file at ${filePath} is not valid JSON.`, {
      hint: 'Recreate it with "gcloud auth application-default login", or point GOOGLE_APPLICATION_CREDENTIALS at a valid service-account JSON file.',
    });
  }
  if (!isPlainObject(parsed)) {
    throw new GeminiError('AUTH_FAILED', `The ADC file at ${filePath} does not contain a JSON object.`, {
      hint: 'Recreate it with "gcloud auth application-default login", or point GOOGLE_APPLICATION_CREDENTIALS at a valid service-account JSON file.',
    });
  }
  const type = parsed.type;
  if (type === 'authorized_user') {
    const clientId = requiredString(parsed, 'client_id');
    const clientSecret = requiredString(parsed, 'client_secret');
    const refreshToken = requiredString(parsed, 'refresh_token');
    if (!clientId || !clientSecret || !refreshToken) {
      throw new GeminiError('AUTH_FAILED', 'The authorized_user ADC file is missing client_id, client_secret, or refresh_token.', {
        hint: LOGIN_HINT,
      });
    }
    return {
      type,
      clientId,
      clientSecret,
      refreshToken,
      quotaProjectId: requiredString(parsed, 'quota_project_id'),
    };
  }
  if (type === 'service_account') {
    const clientEmail = requiredString(parsed, 'client_email');
    const privateKey = typeof parsed.private_key === 'string' && parsed.private_key.includes('BEGIN')
      ? parsed.private_key
      : undefined;
    if (!clientEmail || !privateKey) {
      throw new GeminiError('AUTH_FAILED', 'The service_account ADC file is missing client_email or private_key.', {
        hint: 'Download a complete service-account JSON key, or run "gcloud auth application-default login".',
      });
    }
    const quotaProjectId = requiredString(parsed, 'quota_project_id') || requiredString(parsed, 'project_id');
    return {
      type,
      clientEmail,
      privateKey,
      tokenUri: parseTokenUri(parsed.token_uri),
      quotaProjectId,
    };
  }
  const label = truncateText(String(type ?? 'missing'), 40);
  throw new GeminiError('AUTH_FAILED', `Unsupported ADC credential type "${label}".`, {
    hint: 'Supported types are authorized_user (from "gcloud auth application-default login") and service_account. External account, workforce identity, and impersonated credentials are not supported by this plugin.',
  });
}

function secretValues(creds) {
  if (creds.type === 'authorized_user') return [creds.clientSecret, creds.refreshToken];
  return [creds.privateKey];
}

function redactError(error, secrets) {
  if (!(error instanceof GeminiError)) return error;
  const message = redactText(error.message, secrets);
  const hint = error.hint === undefined ? undefined : redactText(error.hint, secrets);
  if (message === error.message && hint === error.hint) return error;
  return new GeminiError(error.code, message, { status: error.status, hint });
}

/**
 * Extract a bounded OAuth error summary. Secret values are redacted from the
 * complete body/fields BEFORE any truncation, so long echoed tokens or JWT
 * assertions cannot leak a prefix through the 300-char limit.
 */
function extractOAuthError(text, secrets = []) {
  const raw = typeof text === 'string' ? text : '';
  try {
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed)) {
      const code = typeof parsed.error === 'string' ? parsed.error.trim() : '';
      const description = typeof parsed.error_description === 'string' ? parsed.error_description.trim() : '';
      const combined = [code, description].filter(Boolean).join(': ');
      if (combined) return truncateText(redactText(combined, secrets), 300);
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        return truncateText(redactText(parsed.message.trim(), secrets), 300);
      }
    }
  } catch {
    // Not JSON; fall through to text/HTML handling.
  }
  // Raw/HTML branch: redact the complete body before stripping or truncating.
  const redactedRaw = redactText(raw, secrets);
  if (/<[a-z!/][^>]*>/i.test(redactedRaw)) {
    const text = stripHtml(redactedRaw);
    return text ? truncateText(text, 300) : '';
  }
  return truncateText(redactedRaw, 300);
}

/**
 * Create a token provider with an in-memory cache.
 *
 * @param {object} [options]
 * @param {object} [options.env] Environment map (defaults to process.env).
 * @param {Function} [options.fetchImpl] fetch implementation used for OAuth token requests.
 * @param {Function} [options.readFile] Text file reader used for ADC files.
 * @param {Function} [options.runGcloud] Runner for the gcloud fallback: (args, {signal, timeoutMs}) => Promise<string>.
 * @param {Function} [options.now] Clock returning milliseconds.
 * @param {string} [options.platform] Platform name used for the default ADC path.
 */
export function createAuth({
  env = process.env,
  fetchImpl = globalThis.fetch,
  readFile = defaultReadFile,
  runGcloud = defaultRunGcloud,
  now = Date.now,
  platform = process.platform,
} = {}) {
  /** @type {Map<string, {accessToken: string, expiresAt: number, source: string}>} */
  const cache = new Map();

  function adcCandidates(override) {
    return adcCandidatePaths({ override, env, platform });
  }

  function getCached(key) {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (now() >= entry.expiresAt) {
      cache.delete(key);
      return undefined;
    }
    return entry;
  }

  async function requestToken(url, form, { signal, failureMessage, failureHint, secrets }) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
        signal,
      });
    } catch (error) {
      if (signal?.aborted) {
        throw new GeminiError('ABORTED', 'Gemini request was cancelled while acquiring an access token.');
      }
      const detail = truncateText(redactText(error?.message ?? 'network error', secrets), 200);
      throw new GeminiError('AUTH_FAILED', `Could not reach the Google OAuth token endpoint (${url}): ${detail}`, {
        hint: 'Check network or proxy access to oauth2.googleapis.com, then retry.',
      });
    }
    let text = '';
    try {
      text = await response.text();
    } catch (error) {
      if (signal?.aborted) {
        throw new GeminiError('ABORTED', 'Gemini request was cancelled while acquiring an access token.');
      }
      throw new GeminiError('AUTH_FAILED', 'The Google OAuth token response could not be read.', {
        hint: 'Check network or proxy access to oauth2.googleapis.com, then retry.',
      });
    }
    if (!response.ok) {
      const detail = extractOAuthError(text, secrets);
      const rawMessage = `${failureMessage} (HTTP ${response.status})${detail ? `: ${detail}` : ''}.`;
      throw new GeminiError('AUTH_FAILED', redactText(rawMessage, secrets), {
        status: response.status,
        hint: redactText(failureHint, secrets),
      });
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new GeminiError('AUTH_FAILED', 'The Google OAuth token endpoint returned a non-JSON response.', {
        status: response.status,
        hint: 'Retry; if it persists, check network or proxy access to oauth2.googleapis.com.',
      });
    }
    const accessToken = isPlainObject(payload) && typeof payload.access_token === 'string' ? payload.access_token : '';
    if (!accessToken) {
      throw new GeminiError('AUTH_FAILED', 'The Google OAuth token response did not include an access_token.', {
        hint: 'Retry; if it persists, run "gcloud auth application-default login".',
      });
    }
    const rawExpiresIn = Number(payload.expires_in);
    const expiresInSeconds = Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? rawExpiresIn : 3600;
    return { accessToken, expiresInSeconds };
  }

  async function refreshAuthorizedUser(creds, { signal }) {
    const secrets = [creds.clientSecret, creds.refreshToken];
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: creds.refreshToken,
    });
    let payload;
    try {
      payload = await requestToken(OAUTH_TOKEN_URL, form, {
        signal,
        failureMessage: 'Google OAuth rejected the ADC refresh token',
        failureHint: 'The stored ADC login is expired, revoked, or invalid. Run "gcloud auth application-default login" in a terminal, then retry.',
        secrets,
      });
    } catch (error) {
      // Re-redact every error path with the active credential secrets.
      throw redactError(error, secrets);
    }
    return {
      accessToken: payload.accessToken,
      expiresAt: now() + Math.max(0, payload.expiresInSeconds * 1000 - TOKEN_SKEW_MS),
      source: 'adc:authorized_user',
    };
  }

  async function refreshServiceAccount(creds, { signal }) {
    const issuedAt = Math.floor(now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const claims = {
      iss: creds.clientEmail,
      scope: CLOUD_PLATFORM_SCOPE,
      aud: creds.tokenUri,
      iat: issuedAt,
      exp: issuedAt + 3600,
    };
    const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
    let assertion;
    let signatureValue;
    try {
      const signature = createSign('RSA-SHA256').update(signingInput).sign(creds.privateKey);
      signatureValue = signature.toString('base64url');
      assertion = `${signingInput}.${signatureValue}`;
    } catch {
      throw new GeminiError('AUTH_FAILED', 'The service_account ADC private_key could not sign a JWT assertion.', {
        hint: 'Check that the ADC file contains a valid RSA PEM private_key, or run "gcloud auth application-default login" instead.',
      });
    }
    // The JWT assertion is a bearer credential until it expires: redact the
    // full token and its signing input/signature segments from every error path.
    const secrets = [creds.privateKey, assertion, signingInput, signatureValue];
    const form = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });
    let payload;
    try {
      payload = await requestToken(creds.tokenUri, form, {
        signal,
        failureMessage: 'Google OAuth rejected the service-account JWT assertion',
        failureHint: 'Check that the service account is enabled and its key is current; the account needs roles/aiplatform.user on the target project.',
        secrets,
      });
    } catch (error) {
      // Re-redact every error path with the private key and assertion material.
      throw redactError(error, secrets);
    }
    return {
      accessToken: payload.accessToken,
      expiresAt: now() + Math.max(0, payload.expiresInSeconds * 1000 - TOKEN_SKEW_MS),
      source: 'adc:service_account',
    };
  }

  async function tokenFromAdc(creds, filePath, { signal }) {
    const cacheKey = `adc:${creds.type}:${filePath}`;
    const cached = getCached(cacheKey);
    if (cached) return cached;
    const token = creds.type === 'authorized_user'
      ? await refreshAuthorizedUser(creds, { signal })
      : await refreshServiceAccount(creds, { signal });
    cache.set(cacheKey, token);
    return token;
  }

  async function tokenFromGcloud({ signal }) {
    const cached = getCached('gcloud');
    if (cached) return cached;
    let stdout;
    try {
      stdout = await runGcloud(GCLOUD_FALLBACK_COMMAND, { signal, timeoutMs: GCLOUD_TIMEOUT_MS });
    } catch (error) {
      if (signal?.aborted || error?.code === 'ABORTED') throw error;
      throw new GeminiError('AUTH_FAILED', `The gcloud fallback failed: ${truncateText(error?.message ?? 'gcloud failed', 200)}`, {
        hint: 'Install the Google Cloud CLI and run "gcloud auth application-default login" in a terminal (or call the gemini_auth tool with action "login"), or set GOOGLE_APPLICATION_CREDENTIALS to a service-account JSON file.',
      });
    }
    const token = typeof stdout === 'string' ? stdout.trim() : '';
    if (!token || /\s/.test(token)) {
      throw new GeminiError('AUTH_FAILED', 'gcloud auth application-default print-access-token did not print a usable access token.', {
        hint: LOGIN_HINT,
      });
    }
    const entry = {
      accessToken: token,
      expiresAt: now() + GCLOUD_TOKEN_TTL_MS - GCLOUD_TOKEN_SKEW_MS,
      source: 'gcloud',
    };
    cache.set('gcloud', entry);
    return entry;
  }

  /**
   * Resolve a usable access token, trying ADC files then the gcloud fallback.
   * @param {{ adcPath?: string, signal?: AbortSignal }} [options]
   */
  async function getAccessToken({ adcPath, signal } = {}) {
    if (signal?.aborted) {
      throw new GeminiError('ABORTED', 'Gemini request was cancelled before credentials were acquired.');
    }
    let adcFailure;
    for (const candidate of adcCandidates(adcPath)) {
      let raw;
      try {
        raw = await readFile(candidate, 'utf8');
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          adcFailure = new GeminiError('AUTH_FAILED', `Could not read the ADC file at ${candidate}: ${truncateText(error?.message ?? 'unknown error', 160)}`, {
            hint: 'Check file permissions and GOOGLE_APPLICATION_CREDENTIALS, or run "gcloud auth application-default login" and retry.',
          });
        }
        continue;
      }
      let creds;
      try {
        creds = parseAdcCredentials(raw, candidate);
      } catch (error) {
        adcFailure = error;
        continue;
      }
      try {
        return await tokenFromAdc(creds, candidate, { signal });
      } catch (error) {
        if (signal?.aborted || error?.code === 'ABORTED') throw error;
        adcFailure = redactError(error, secretValues(creds));
      }
    }

    // No ADC file produced a token; try `gcloud auth application-default print-access-token`.
    try {
      return await tokenFromGcloud({ signal });
    } catch (error) {
      if (signal?.aborted || error?.code === 'ABORTED') throw error;
      const gcloudDetail = truncateText(error?.message ?? 'gcloud failed', 200);
      if (adcFailure) {
        const hintParts = [];
        if (adcFailure.hint) hintParts.push(adcFailure.hint);
        hintParts.push(`The gcloud fallback ("gcloud auth application-default print-access-token") also failed: ${gcloudDetail}`);
        throw new GeminiError('AUTH_FAILED', adcFailure.message, {
          status: adcFailure.status,
          hint: hintParts.join(' '),
        });
      }
      throw new GeminiError('AUTH_MISSING', `No usable Application Default Credentials were found and the gcloud fallback failed: ${gcloudDetail}`, {
        hint: `Run "gcloud auth application-default login" in a terminal, or call the gemini_auth tool with action "login" (or set GOOGLE_APPLICATION_CREDENTIALS to a service-account JSON file), then retry. Expected ADC file: ${defaultAdcPath(env, platform)}`,
      });
    }
  }

  /**
   * Read quota_project_id (or a project_id) from the first readable ADC file.
   * Used only when neither config nor environment names a project.
   */
  async function readQuotaProjectId(adcPath) {
    for (const candidate of adcCandidates(adcPath)) {
      let raw;
      try {
        raw = await readFile(candidate, 'utf8');
      } catch {
        continue;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!isPlainObject(parsed)) continue;
        const quota = requiredString(parsed, 'quota_project_id') || requiredString(parsed, 'project_id');
        if (quota) return quota;
      } catch {
        // Malformed files are reported with full detail by getAccessToken.
      }
    }
    return undefined;
  }

  return {
    getAccessToken,
    readQuotaProjectId,
    clearCache() {
      cache.clear();
    },
    adcCandidates,
  };
}
