/**
 * Auto-provision the DSH credential record the google-vertex pi-ai route reads.
 *
 * The record lives at `llm-pi-ai/google-vertex` and is an `api-key` record with
 * provider environment values only: project, location, and the ADC file path.
 * No secret material (API key, refresh token, client secret, private key) is
 * ever written; an existing `key` field is preserved, and unrelated
 * environment keys (for example AWS_PROFILE) are kept.
 * Writes go through modifyRecord so the mutation is exclusive and the result
 * is idempotent: an already-current record returns undefined (no write).
 */

import { isPlainObject } from './config.js';
import { truncateText } from './errors.js';

export const PROVIDER_RECORD_KEY = 'llm-pi-ai/google-vertex';

/** Environment keys this plugin owns on the provider record. */
export const PROVIDER_ENV_KEYS = Object.freeze([
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_APPLICATION_CREDENTIALS',
]);

/** Build the environment values the provider record should hold. */
export function expectedProviderEnv({ project, location, adcPath }) {
  return {
    GOOGLE_CLOUD_PROJECT: project,
    GOOGLE_CLOUD_LOCATION: location,
    GOOGLE_APPLICATION_CREDENTIALS: adcPath,
  };
}

function sameEnv(current, desired) {
  if (!isPlainObject(current)) return false;
  const currentKeys = Object.keys(current);
  const desiredKeys = Object.keys(desired);
  if (currentKeys.length !== desiredKeys.length) return false;
  return desiredKeys.every(key => Object.hasOwn(current, key) && current[key] === desired[key]);
}

/**
 * Pure mutation for one record: merge our three env values into the existing
 * record, preserve unrelated env keys and any existing `key`, and return
 * undefined when the record is already current or holds a non-api-key record.
 */
export function computeProviderRecord(existing, desired) {
  if (existing !== undefined && existing !== null && (!isPlainObject(existing) || existing.kind !== 'api-key')) {
    return undefined;
  }
  const base = isPlainObject(existing) ? existing : {};
  const currentEnv = isPlainObject(base.env) ? base.env : {};
  const nextEnv = { ...currentEnv, ...desired };
  if (base.kind === 'api-key' && sameEnv(currentEnv, nextEnv)) return undefined;
  return { ...base, kind: 'api-key', env: nextEnv };
}

/** True when the record exists as an api-key record and carries the desired env. */
export function providerRecordReady(record, desired) {
  return isPlainObject(record) && record.kind === 'api-key'
    && isPlainObject(record.env)
    && PROVIDER_ENV_KEYS.every(key => record.env[key] === desired[key]);
}

/**
 * Stable reason a record is not ready: 'missing' (no record), 'conflict' (a
 * non-api-key record is present), 'stale' (api-key record with different env),
 * or null when ready.
 */
export function providerRecordReason(record, desired) {
  if (record === undefined || record === null) return 'missing';
  if (!isPlainObject(record) || record.kind !== 'api-key') return 'conflict';
  return providerRecordReady(record, desired) ? null : 'stale';
}

/**
 * Provision the provider record when ADC, project, and the credentials
 * service are available. Best-effort: never throws.
 *
 * @param {{ credentials?: object, project?: string, location?: string, adcPath?: string, adcFound?: boolean }} options
 * @returns {Promise<{attempted: boolean, changed: boolean, reason: string, message?: string}>}
 */
export async function provisionProviderRecord({ credentials, project, location, adcPath, adcFound = true }) {
  if (!adcFound || !adcPath) return { attempted: false, changed: false, reason: 'no-adc' };
  if (!project) return { attempted: false, changed: false, reason: 'no-project' };
  if (!credentials || typeof credentials.modifyRecord !== 'function') {
    return { attempted: false, changed: false, reason: 'no-credentials-service' };
  }
  const desired = expectedProviderEnv({ project, location, adcPath });
  let changed = false;
  let conflict = false;
  try {
    await credentials.modifyRecord(PROVIDER_RECORD_KEY, (existing) => {
      if (existing !== undefined && existing !== null && (!isPlainObject(existing) || existing.kind !== 'api-key')) {
        conflict = true;
        return undefined;
      }
      const next = computeProviderRecord(existing, desired);
      if (next === undefined) return undefined;
      changed = true;
      return next;
    });
  } catch (error) {
    return {
      attempted: true,
      changed: false,
      reason: 'error',
      message: truncateText(error?.message ?? 'credential record write failed', 200),
    };
  }
  if (conflict) return { attempted: true, changed: false, reason: 'conflict' };
  return { attempted: true, changed, reason: changed ? 'provisioned' : 'unchanged' };
}

/**
 * Read the provider record for status reporting. Never returns `key` or env
 * values; callers inspect readiness with expectedProviderEnv.
 */
export async function readProviderRecord(credentials) {
  if (!credentials || typeof credentials.readRecord !== 'function') {
    return { readable: false, record: undefined };
  }
  try {
    return { readable: true, record: await credentials.readRecord(PROVIDER_RECORD_KEY) };
  } catch {
    return { readable: false, record: undefined };
  }
}
