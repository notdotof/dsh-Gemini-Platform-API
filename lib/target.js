/**
 * Zero-config target resolution for project, location, ADC path, and API key.
 *
 * Project precedence:
 *   plugin config > DSH credential ref / env GOOGLE_CLOUD_PROJECT
 *   > DSH credential ref / env GCLOUD_PROJECT
 *   > ADC quota_project_id or project_id
 *   > `gcloud config get project`
 *
 * Location precedence:
 *   plugin config > DSH credential ref / env GOOGLE_CLOUD_LOCATION > 'global'
 *
 * ADC path precedence:
 *   plugin config adcPath > DSH credential ref / env GOOGLE_APPLICATION_CREDENTIALS
 *   > platform default ADC path (resolved later by lib/auth.js)
 *
 * API key precedence:
 *   plugin config apiKeyEnv (when set) > GOOGLE_API_KEY > GOOGLE_CLOUD_API_KEY
 *   > GEMINI_API_KEY; each name checks the DSH credential ref, then the
 *   environment, and values are trimmed. Only the source name is ever exposed.
 */

import { readFile as fsReadFile } from 'node:fs/promises';
import { adcCandidatePaths, defaultAdcPath } from './auth.js';
import {
  API_KEY_ENV_NAMES,
  API_KEY_VALUE_PATTERN,
  DEFAULT_CONFIG,
  effectiveApiKeyMode,
  isPlainObject,
  normalizeConfig,
} from './config.js';
import { runGcloudCommand } from './gcloud.js';

function trimmed(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Create a target resolver bound to a config/env/dependency set.
 *
 * @param {object} [options]
 * @param {object} [options.config] plugin row config
 * @param {object} [options.env] environment map
 * @param {Function} [options.readFile] async (path, encoding) => string
 * @param {Function} [options.resolveCredential] async (name) => string | undefined
 * @param {Function} [options.runGcloud] (args, {signal, timeoutMs}) => Promise<string>
 * @param {string} [options.platform] platform name used for the default ADC path
 */
export function createTargetResolver({
  config = {},
  env = process.env,
  readFile = (filePath, encoding) => fsReadFile(filePath, encoding),
  resolveCredential,
  runGcloud = runGcloudCommand,
  platform = process.platform,
} = {}) {
  const settings = normalizeConfig(config);

  /** DSH credential ref first, then the launching environment. */
  async function credentialValue(name) {
    if (typeof resolveCredential === 'function') {
      try {
        const value = await resolveCredential(name);
        const trimmedValue = trimmed(value);
        if (trimmedValue) return trimmedValue;
      } catch {
        // The DSH credential service is optional; fall through to the environment.
      }
    }
    return trimmed(env[name]);
  }

  async function readAdcProject(override) {
    for (const candidate of adcCandidatePaths({ override, env, platform })) {
      let raw;
      try {
        raw = await readFile(candidate, 'utf8');
      } catch {
        continue;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!isPlainObject(parsed)) continue;
        const project = trimmed(parsed.quota_project_id) || trimmed(parsed.project_id);
        if (project) return project;
      } catch {
        // Malformed ADC files are reported with full detail by the auth path.
      }
    }
    return undefined;
  }

  async function readGcloudProject(signal) {
    try {
      const stdout = await runGcloud(['config', 'get', 'project'], { signal, timeoutMs: 10000 });
      const line = String(stdout ?? '').split(/\r?\n/).map(value => value.trim()).find(Boolean) || '';
      if (!line || /\s/.test(line) || /^\(unset\)$/i.test(line)) return undefined;
      return line;
    } catch {
      return undefined;
    }
  }

  /** Project from explicit configuration only (no ADC or gcloud detection). */
  async function resolveExplicitProject() {
    const [credProject, envGcloudProject] = await Promise.all([
      credentialValue('GOOGLE_CLOUD_PROJECT'),
      credentialValue('GCLOUD_PROJECT'),
    ]);
    return settings.project || credProject || envGcloudProject;
  }

  async function resolveLocation() {
    const credLocation = await credentialValue('GOOGLE_CLOUD_LOCATION');
    return settings.location || credLocation || DEFAULT_CONFIG.location;
  }

  /**
   * Resolve the first usable API key. Malformed header-unsafe values are
   * skipped; the returned object never goes to logs or status output.
   *
   * @returns {Promise<{ key: string | undefined, source: string | undefined }>}
   */
  async function resolveApiKey() {
    const names = [];
    if (settings.apiKeyEnv) names.push(settings.apiKeyEnv);
    for (const name of API_KEY_ENV_NAMES) {
      if (!names.includes(name)) names.push(name);
    }
    for (const name of names) {
      const value = await credentialValue(name);
      if (value && API_KEY_VALUE_PATTERN.test(value)) return { key: value, source: name };
    }
    return { key: undefined, source: undefined };
  }

  /**
   * Resolve API key auth material (in memory only). Standard mode uses an
   * explicit project only; express mode is projectless. Location defaults to
   * global and is only used by standard mode.
   *
   * @returns {Promise<{ key: string | undefined, source: string | undefined, mode: 'express' | 'standard', project: string | undefined, location: string }>}
   */
  async function resolveApiKeyTarget() {
    const [apiKey, explicitProject, location] = await Promise.all([
      resolveApiKey(),
      resolveExplicitProject(),
      resolveLocation(),
    ]);
    const mode = effectiveApiKeyMode(settings.apiKeyMode, explicitProject);
    return {
      key: apiKey.key,
      source: apiKey.source,
      mode,
      project: mode === 'standard' ? explicitProject : undefined,
      location,
    };
  }

  /**
   * Resolve the current ADC target. Never throws for missing values; missing
   * project surfaces later as CONFIG_ERROR with an actionable hint.
   *
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<{ project: string | undefined, location: string, adcPath: string | undefined }>}
   */
  async function resolveTarget({ signal } = {}) {
    const [explicitProject, location, credAdc] = await Promise.all([
      resolveExplicitProject(),
      resolveLocation(),
      credentialValue('GOOGLE_APPLICATION_CREDENTIALS'),
    ]);
    const adcPath = settings.adcPath || credAdc;
    let project = explicitProject;
    if (!project) project = await readAdcProject(adcPath);
    if (!project) project = await readGcloudProject(signal);
    return { project, location, adcPath };
  }

  return {
    settings,
    resolveTarget,
    resolveExplicitProject,
    resolveLocation,
    resolveApiKey,
    resolveApiKeyTarget,
    credentialValue,
    defaultAdcPath: defaultAdcPath(env, platform),
  };
}
