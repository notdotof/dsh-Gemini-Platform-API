/**
 * Endpoint routing, in-place retry classification, and opt-in multi-region
 * failover for Gemini Platform.
 *
 * Official Google Cloud Gemini Platform host rules:
 *   - global        -> https://aiplatform.googleapis.com
 *   - us            -> https://aiplatform.us.rep.googleapis.com
 *   - eu            -> https://aiplatform.eu.rep.googleapis.com
 *   - single-region -> https://${location}-aiplatform.googleapis.com
 *
 * Default behaviour follows the official guidance: the global endpoint is
 * recommended for availability, so transient failures (HTTP 408, 429, 5xx and
 * transport resets) are retried IN PLACE and the location never changes.
 * Moving a request to `us` / `eu` changes where ML processing happens, so
 * cross-region rotation is opt-in (`autoFailover: true`) and never applies to
 * an explicitly chosen location.
 *
 * Global-only models (preview, customtools, robotics) return 404 on us/eu, so
 * they are never rotated away from global; the llm/stream waterfall restores
 * GOOGLE_CLOUD_LOCATION to 'global' before invoking them if a prior request
 * rotated the provider record.
 */

import { DEFAULT_CONFIG, isPlainObject, LOCATION_PATTERN } from './config.js';
import { PROVIDER_RECORD_KEY } from './provision.js';

export const GLOBAL_API_HOST = 'https://aiplatform.googleapis.com';
export const DEFAULT_FAILOVER_LOCATIONS = Object.freeze(['global', 'us', 'eu']);
export const ARGON_REGIONAL_FALLBACKS = Object.freeze(['europe-west2', 'asia-southeast1']);

export const DEFAULT_MAX_RETRIES = 10;
export const DEFAULT_BACKOFF_BASE_MS = 1000;
export const DEFAULT_BACKOFF_MAX_MS = 10000;

/**
 * Resolve the official Gemini Platform API host for a location.
 *
 * @param {string} location Validated location string (global, us, eu, or a single region).
 * @returns {string}
 */
export function resolveApiHost(location) {
  const region = typeof location === 'string' ? location.trim() : '';
  if (!region || region === 'global') return GLOBAL_API_HOST;
  if (region === 'us') return 'https://aiplatform.us.rep.googleapis.com';
  if (region === 'eu') return 'https://aiplatform.eu.rep.googleapis.com';
  return `https://${region}-aiplatform.googleapis.com`;
}

/**
 * True when a model is known to be global-only (returns 404 on us/eu).
 * Preview, customtools, and robotics publisher models are global-only.
 *
 * @param {string} model
 * @returns {boolean}
 */
export function isGlobalOnlyModel(model) {
  const id = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (!id) return false;
  return id.includes('-preview') || id.includes('customtools') || id.includes('robotics');
}

/**
 * Deduplicate and validate a list of locations.
 * @param {unknown[]} values
 * @returns {string[]}
 */
function uniqueValidLocations(values) {
  const out = [];
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const loc = item.trim();
    if (loc && LOCATION_PATTERN.test(loc) && !out.includes(loc)) {
      out.push(loc);
    }
  }
  return out;
}

/**
 * Compute ordered failover candidate locations for one model.
 *
 * - A pinned location (explicit plugin config or credential/env
 *   GOOGLE_CLOUD_LOCATION) is a data-residency choice and is never rotated.
 * - Global-only models never rotate away from their primary location.
 * - When `autoFailover` is false, only the primary location is returned.
 * - When `fallbackLocations` is explicitly configured, primary is tried first
 *   followed by the configured fallbacks (deduplicated).
 * - Otherwise defaults to `[primary, 'global', 'us', 'eu']` (deduplicated), and
 *   for `gemini-4-argon` appends `europe-west2` and `asia-southeast1` as
 *   last-resort regional fallbacks.
 *
 * @param {string} model
 * @param {{ primaryLocation?: string, pinned?: boolean, fallbackLocations?: string[], autoFailover?: boolean }} [options]
 * @returns {string[]}
 */
export function locationsForModel(model, {
  primaryLocation = DEFAULT_CONFIG.location,
  pinned = false,
  fallbackLocations,
  autoFailover = true,
} = {}) {
  const primary = typeof primaryLocation === 'string' && primaryLocation.trim()
    ? primaryLocation.trim()
    : DEFAULT_CONFIG.location;

  if (pinned || !autoFailover || isGlobalOnlyModel(model)) {
    return [primary];
  }

  if (Array.isArray(fallbackLocations) && fallbackLocations.length > 0) {
    return uniqueValidLocations([primary, ...fallbackLocations]);
  }

  const id = typeof model === 'string' ? model.trim().toLowerCase() : '';
  const defaults = id === 'gemini-4-argon'
    ? [...DEFAULT_FAILOVER_LOCATIONS, ...ARGON_REGIONAL_FALLBACKS]
    : DEFAULT_FAILOVER_LOCATIONS;

  return uniqueValidLocations([primary, ...defaults]);
}

/**
 * True when the resolved location is an explicit user choice that must never
 * be rotated: plugin config `location`, or a credential/env
 * GOOGLE_CLOUD_LOCATION that is not the built-in global default (unless the
 * user also configured explicit `fallbackLocations`).
 *
 * @param {{ explicitLocation?: string, primaryLocation?: string, fallbackLocations?: string[] }} [options]
 * @returns {boolean}
 */
export const shouldFailoverError = shouldRetryError;

export function isLocationPinned({ explicitLocation, primaryLocation, fallbackLocations } = {}) {
  if (typeof explicitLocation === 'string' && explicitLocation.trim().length > 0) return true;
  const primary = typeof primaryLocation === 'string' && primaryLocation.trim().length > 0
    ? primaryLocation.trim()
    : DEFAULT_CONFIG.location;
  const hasFallbacks = Array.isArray(fallbackLocations) && fallbackLocations.length > 0;
  return primary !== DEFAULT_CONFIG.location && !hasFallbacks;
}

/**
 * Pick the next location in a cyclic candidate list.
 * Returns undefined when no distinct next location exists.
 *
 * @param {string} currentLocation
 * @param {string[]} candidates
 * @returns {string | undefined}
 */
export function nextLocation(currentLocation, candidates) {
  if (!Array.isArray(candidates) || candidates.length < 2) return undefined;
  const current = typeof currentLocation === 'string' ? currentLocation.trim() : '';
  const idx = candidates.indexOf(current);
  const next = idx >= 0 ? candidates[(idx + 1) % candidates.length] : candidates[0];
  return next && next !== current ? next : undefined;
}

/**
 * True when an HTTP status is transient per the official retry guidance:
 * 408, 429 and every 5xx. Never retries 400, 401, 403, or 404.
 */
export function isRetryableHttpStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * True when a thrown/normalized error or LLM stream failure is transient and
 * worth retrying (in place by default, on the next region only when
 * cross-region failover is enabled).
 *
 * Covers:
 *   - GeminiError with status 408/429/5xx or code RESOURCE_EXHAUSTED/INTERNAL/UNAVAILABLE/NETWORK_ERROR
 *   - DSH LlmFailure with code RATE_LIMIT / TRANSPORT / SERVER or status 408/429/5xx
 *   - Node fetch / socket errors such as ECONNRESET, ETIMEDOUT, EPIPE, ECONNREFUSED, "fetch failed"
 *
 * Explicitly excludes 400, 401, 403, 404, ABORTED, TIMEOUT (per-call deadline),
 * INVALID_ARGUMENT, AUTH_*, CONFIG_ERROR, BAD_RESPONSE.
 *
 * @param {unknown} errorOrFailure
 * @returns {boolean}
 */
export function shouldRetryError(errorOrFailure) {
  if (!errorOrFailure || typeof errorOrFailure !== 'object') return false;
  const code = typeof errorOrFailure.code === 'string' ? errorOrFailure.code.trim().toUpperCase() : '';
  const status = errorOrFailure.status;

  if (code === 'ABORTED' || code === 'CANCELLED' || code === 'INVALID_ARGUMENT'
    || code === 'UNAUTHENTICATED' || code === 'PERMISSION_DENIED' || code === 'NOT_FOUND'
    || code === 'AUTH' || code === 'AUTH_MISSING' || code === 'AUTH_FAILED'
    || code === 'CONFIG_ERROR' || code === 'BAD_RESPONSE' || code === 'FAILED_PRECONDITION') {
    return false;
  }

  if (Number.isInteger(status)) {
    return isRetryableHttpStatus(status);
  }

  if (code === 'RATE_LIMIT' || code === 'TRANSPORT' || code === 'SERVER'
    || code === 'RESOURCE_EXHAUSTED' || code === 'INTERNAL' || code === 'UNAVAILABLE'
    || code === 'NETWORK_ERROR') {
    return true;
  }

  const causeCode = typeof errorOrFailure.cause?.code === 'string'
    ? errorOrFailure.cause.code.trim().toUpperCase()
    : '';
  if (causeCode === 'ECONNRESET' || causeCode === 'EPIPE' || causeCode === 'ETIMEDOUT'
    || causeCode === 'ECONNREFUSED' || causeCode === 'UND_ERR_SOCKET' || causeCode === 'UND_ERR_CONNECT_TIMEOUT') {
    return true;
  }

  const msg = typeof errorOrFailure.message === 'string' ? errorOrFailure.message.toLowerCase() : '';
  if (msg.includes('econnreset') || msg.includes('fetch failed') || msg.includes('socket hang up')
    || msg.includes('other side closed')) {
    return true;
  }

  return false;
}

/**
 * Exponential backoff delay for 1-based retry index (1 -> 1000ms, 2 -> 2000ms),
 * capped at maxMs. Always >= 1000ms for compliant retry policy when baseMs >= 1000.
 */
export function computeBackoffMs(retryNumber, {
  baseMs = DEFAULT_BACKOFF_BASE_MS,
  maxMs = DEFAULT_BACKOFF_MAX_MS,
} = {}) {
  const n = Math.max(1, Math.trunc(retryNumber));
  return Math.min(Math.round(baseMs * (2 ** (n - 1))), maxMs);
}

/**
 * Sleep for `ms` milliseconds, resolving `false` immediately if `signal` aborts.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<boolean>} true when sleep completed, false when aborted
 */
export function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isAdcProviderRecord(record) {
  return isPlainObject(record)
    && record.kind === 'api-key'
    && isPlainObject(record.env)
    && typeof record.env.GOOGLE_CLOUD_PROJECT === 'string'
    && record.env.GOOGLE_CLOUD_PROJECT.trim().length > 0
    && typeof record.env.GOOGLE_APPLICATION_CREDENTIALS === 'string'
    && record.env.GOOGLE_APPLICATION_CREDENTIALS.trim().length > 0;
}

function isContentChunk(chunk) {
  if (!chunk || typeof chunk !== 'object') return false;
  return chunk.type === 'text-delta'
    || chunk.type === 'reasoning-delta'
    || chunk.type === 'tool-call-delta'
    || chunk.type === 'block-start'
    || chunk.type === 'block-end';
}

/**
 * Create the `llm/stream` waterfall listener for `google-vertex` multi-region
 * failover.
 *
 * Behavior:
 *   - Only activates when `options.provider === 'google-vertex'` and
 *     `settings.autoFailover` is true. An explicitly chosen location (plugin
 *     config or credential/env GOOGLE_CLOUD_LOCATION) is a data-residency
 *     choice and is never rotated.
 *   - Before iterating `next()`: if `options.model` is a global-only model
 *     (e.g. `*-preview`, `*customtools*`, `*robotics*`) and the ADC provider
 *     record currently points to a non-`global` location, restores
 *     `GOOGLE_CLOUD_LOCATION: 'global'` so global-only models never 404 after a
 *     prior rotation.
 *   - While iterating `next()`: tracks whether any assistant content chunk has
 *     been yielded. If the stream ends with a terminal error finish chunk whose
 *     `failure` is transient (`RATE_LIMIT`, `TRANSPORT`, `SERVER`, or status
 *     408/429/5xx) and no content was streamed yet, rotates
 *     `GOOGLE_CLOUD_LOCATION` on `llm-pi-ai/google-vertex` to the next candidate
 *     location for `options.model` BEFORE yielding the finish chunk — so DSH's
 *     `dsh-llm-retry` retries on the next region (`global` -> `us` -> `eu`).
 *   - Never touches `record.key` or unrelated `record.env` keys; only updates
 *     ADC `api-key` records that carry `GOOGLE_CLOUD_PROJECT` and
 *     `GOOGLE_APPLICATION_CREDENTIALS`. Best-effort: credential errors never
 *     break streaming.
 *
 * @param {{ settings: object, getCredentials: () => object | undefined, primaryLocation?: string }} options
 */
export function createProviderFailover({ settings, getCredentials, primaryLocation }) {
  const autoFailover = settings?.autoFailover !== false;
  const configuredLocation = typeof settings?.location === 'string' && settings.location.trim().length > 0
    ? settings.location.trim()
    : undefined;
  const configuredFallbacks = Array.isArray(settings?.fallbackLocations) && settings.fallbackLocations.length > 0
    ? settings.fallbackLocations
    : undefined;
  const baseLocation = typeof primaryLocation === 'string' && primaryLocation.trim().length > 0
    ? primaryLocation.trim()
    : DEFAULT_CONFIG.location;
  const pinned = isLocationPinned({
    explicitLocation: configuredLocation,
    primaryLocation: baseLocation,
    fallbackLocations: configuredFallbacks,
  });

  /** Read the location the provider record currently names, without mutating it. */
  async function readRecordLocation() {
    const credentials = typeof getCredentials === 'function' ? getCredentials() : undefined;
    if (!credentials || typeof credentials.readRecord !== 'function') return undefined;
    try {
      const record = await credentials.readRecord(PROVIDER_RECORD_KEY);
      if (!isAdcProviderRecord(record)) return undefined;
      const location = typeof record.env.GOOGLE_CLOUD_LOCATION === 'string'
        ? record.env.GOOGLE_CLOUD_LOCATION.trim()
        : '';
      return location || undefined;
    } catch {
      return undefined;
    }
  }

  async function ensureGlobalForGlobalOnlyModel() {
    const credentials = typeof getCredentials === 'function' ? getCredentials() : undefined;
    if (!credentials || typeof credentials.modifyRecord !== 'function') return;
    try {
      await credentials.modifyRecord(PROVIDER_RECORD_KEY, async (existing) => {
        if (!isAdcProviderRecord(existing)) return undefined;
        const current = typeof existing.env.GOOGLE_CLOUD_LOCATION === 'string'
          ? existing.env.GOOGLE_CLOUD_LOCATION.trim()
          : '';
        if (current === DEFAULT_CONFIG.location) return undefined;
        return {
          ...existing,
          env: {
            ...existing.env,
            GOOGLE_CLOUD_LOCATION: DEFAULT_CONFIG.location,
          },
        };
      });
    } catch {
      // Best-effort: never fail the LLM call because of credential storage.
    }
  }

  async function rotateLocationForModel(model, fromLocation) {
    const credentials = typeof getCredentials === 'function' ? getCredentials() : undefined;
    if (!credentials || typeof credentials.modifyRecord !== 'function') return undefined;
    let rotatedTo;
    try {
      await credentials.modifyRecord(PROVIDER_RECORD_KEY, async (existing) => {
        if (!isAdcProviderRecord(existing)) return undefined;
        const current = typeof existing.env.GOOGLE_CLOUD_LOCATION === 'string' && existing.env.GOOGLE_CLOUD_LOCATION.trim()
          ? existing.env.GOOGLE_CLOUD_LOCATION.trim()
          : DEFAULT_CONFIG.location;
        // Compare-and-set: a request may only advance the shared record from
        // the location its failed attempt actually used. When two requests
        // fail at the same location, the first advances it and the second
        // leaves it alone, so no candidate region is skipped.
        if (fromLocation !== undefined && current !== fromLocation) return undefined;
        const candidates = locationsForModel(model, {
          primaryLocation: baseLocation,
          pinned,
          fallbackLocations: configuredFallbacks,
          autoFailover: true,
        });
        const next = nextLocation(current, candidates);
        if (!next) return undefined;
        rotatedTo = next;
        return {
          ...existing,
          env: {
            ...existing.env,
            GOOGLE_CLOUD_LOCATION: next,
          },
        };
      });
    } catch {
      return undefined;
    }
    return rotatedTo;
  }

  /**
   * Synchronous `llm/stream` waterfall listener returning an `AsyncIterable<StreamChunk>`.
   */
  function onLlmStream(options, next) {
    // Nothing to do unless cross-region failover is on and the location is
    // not an explicit user choice: the record is never written by default.
    if (!options || options.provider !== 'google-vertex' || !autoFailover || pinned) {
      return next();
    }

    const model = typeof options.model === 'string' ? options.model : '';
    const globalOnly = isGlobalOnlyModel(model);

    return (async function* wrappedStream() {
      if (globalOnly) {
        await ensureGlobalForGlobalOnlyModel();
      }

      // Capture the location this attempt uses before starting the stream.
      // pi-ai reads the same credential record when the stream starts, so on
      // failure this is the "from" side of the compare-and-set in
      // rotateLocationForModel.
      const attemptedLocation = await readRecordLocation();
      const inner = next();
      let sawContent = false;
      for await (const chunk of inner) {
        if (isContentChunk(chunk)) {
          sawContent = true;
          yield chunk;
          continue;
        }
        if (
          !globalOnly
          && !sawContent
          && chunk?.type === 'finish'
          && chunk.reason?.kind === 'error'
          && shouldRetryError(chunk.reason.failure)
        ) {
          await rotateLocationForModel(model, attemptedLocation);
        }
        yield chunk;
      }
    }());
  }

  return {
    onLlmStream,
    ensureGlobalForGlobalOnlyModel,
    rotateLocationForModel,
  };
}
