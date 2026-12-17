/**
 * Gemini Platform (formerly Vertex AI) generateContent client.
 *
 * Official Google Cloud Gemini Platform host routing:
 *   - global        -> https://aiplatform.googleapis.com
 *   - us            -> https://aiplatform.us.rep.googleapis.com
 *   - eu            -> https://aiplatform.eu.rep.googleapis.com
 *   - single-region -> https://${location}-aiplatform.googleapis.com
 *
 * Express API keys are projectless and always target https://aiplatform.googleapis.com.
 * By default (`autoFailover: true`), transient errors (HTTP 408 / 429 / 5xx or
 * network resets) rotate across `global -> us -> eu` in a cycle for up to 10
 * retries (11 total attempts) with >=1000 ms capped exponential backoff. Set
 * an explicit `location` or `autoFailover: false` to retry in place.
 *
 * The client is injectable (env, fetch, ADC file reader, gcloud runner, clock)
 * so unit tests never touch the network or the real credentials store.
 */

import { createAuth } from './auth.js';
import {
  effectiveAuthMode,
  isPlainObject,
  LOCATION_PATTERN,
  MODEL_PATTERN,
  normalizeConfig,
  PROJECT_PATTERN,
} from './config.js';
import { createTargetResolver } from './target.js';
import {
  GeminiError,
  abortedResult,
  createHttpError,
  errorResult,
  redactText,
  stripHtml,
  timeoutResult,
  truncateText,
} from './errors.js';
import {
  computeBackoffMs,
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_MAX_MS,
  DEFAULT_MAX_RETRIES,
  GLOBAL_API_HOST,
  isLocationPinned,
  locationsForModel,
  resolveApiHost,
  shouldRetryError,
  sleepAbortable,
} from './failover.js';

export const API_HOST = GLOBAL_API_HOST;
export const API_VERSION = 'v1';
export { resolveApiHost };

export const LIMITS = Object.freeze({
  promptMaxChars: 100000,
  systemMaxChars: 100000,
  temperatureMin: 0,
  temperatureMax: 2,
  maxOutputTokensMin: 1,
  maxOutputTokensMax: 65536,
});

function invalidArgument(message, hint) {
  const error = { code: 'INVALID_ARGUMENT', message };
  if (hint) error.hint = hint;
  return { ok: false, error };
}

/**
 * Validate and normalize one gemini_generate argument object.
 * @returns {{ok: true, value: {prompt: string, model?: string, system?: string, temperature?: number, maxOutputTokens?: number}} | {ok: false, error: {code: string, message: string, hint?: string}}}
 */
export function validateGenerationInput(args) {
  if (!isPlainObject(args)) return invalidArgument('Arguments must be a JSON object with a "prompt" field.');
  const allowed = ['prompt', 'model', 'system', 'temperature', 'maxOutputTokens'];
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      return invalidArgument(`Unknown parameter "${truncateText(key, 40)}". Allowed parameters: prompt, model, system, temperature, maxOutputTokens.`);
    }
  }
  const { prompt, model, system, temperature, maxOutputTokens } = args;
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    return invalidArgument('"prompt" is required and must be a non-empty string (1-100000 characters).');
  }
  if (prompt.length > LIMITS.promptMaxChars) {
    return invalidArgument(`"prompt" is too long (${prompt.length} characters); the maximum is ${LIMITS.promptMaxChars}.`);
  }
  let normalizedModel;
  if (model !== undefined) {
    if (typeof model !== 'string' || !MODEL_PATTERN.test(model.trim())) {
      return invalidArgument(
        '"model" must be a bare model id matching [A-Za-z0-9._-], for example gemini-3.8-flash (no "models/" prefix).',
        'Pass a bare model id such as gemini-3.8-flash (no "models/" prefix), or omit "model" to use the configured default.',
      );
    }
    normalizedModel = model.trim();
  }
  if (system !== undefined) {
    if (typeof system !== 'string') return invalidArgument('"system" must be a string.');
    if (system.length > LIMITS.systemMaxChars) {
      return invalidArgument(`"system" is too long (${system.length} characters); the maximum is ${LIMITS.systemMaxChars}.`);
    }
  }
  if (temperature !== undefined) {
    if (typeof temperature !== 'number' || !Number.isFinite(temperature)
      || temperature < LIMITS.temperatureMin || temperature > LIMITS.temperatureMax) {
      return invalidArgument('"temperature" must be a number between 0 and 2.');
    }
  }
  if (maxOutputTokens !== undefined) {
    if (!Number.isInteger(maxOutputTokens)
      || maxOutputTokens < LIMITS.maxOutputTokensMin || maxOutputTokens > LIMITS.maxOutputTokensMax) {
      return invalidArgument(`"maxOutputTokens" must be an integer between ${LIMITS.maxOutputTokensMin} and ${LIMITS.maxOutputTokensMax}.`);
    }
  }
  const value = { prompt };
  if (normalizedModel !== undefined) value.model = normalizedModel;
  if (system !== undefined) value.system = system;
  if (temperature !== undefined) value.temperature = temperature;
  if (maxOutputTokens !== undefined) value.maxOutputTokens = maxOutputTokens;
  return { ok: true, value };
}

function validatedModelId(model) {
  const modelId = typeof model === 'string' ? model.trim() : '';
  if (!MODEL_PATTERN.test(modelId)) {
    throw new GeminiError('INVALID_ARGUMENT', `Invalid model id: ${truncateText(JSON.stringify(model ?? ''), 80)}`, {
      hint: 'Use a bare model id such as gemini-3.8-flash (no "models/" prefix, no slash), matching [A-Za-z0-9._-].',
    });
  }
  return modelId;
}

/**
 * Build the generateContent URL for ADC and standard API key requests. Path
 * segments are URL-encoded and each value is validated before it can reach
 * the URL. With apiKeyStandard, project hints name only explicit project
 * sources (ADC/gcloud projects are not used for API key auth).
 */
export function buildGenerateContentUrl({ project, location, model, apiKeyStandard = false }) {
  const projectId = typeof project === 'string' ? project.trim() : '';
  if (!projectId) {
    throw new GeminiError('CONFIG_ERROR', 'No GCP project id was resolved.', {
      hint: apiKeyStandard
        ? 'Standard API key mode needs an explicit project: set project in the gemini-platform plugin config, GOOGLE_CLOUD_PROJECT, or GCLOUD_PROJECT (ADC/gcloud projects are not used for API key auth), or set apiKeyMode to "express".'
        : 'Set GOOGLE_CLOUD_PROJECT or GCLOUD_PROJECT, configure project in the gemini-platform plugin, run "gcloud config set project PROJECT", or add quota_project_id to the ADC file; call gemini_auth action "status" for diagnostics.',
    });
  }
  if (!PROJECT_PATTERN.test(projectId)) {
    throw new GeminiError('CONFIG_ERROR', `Invalid GCP project id: ${truncateText(JSON.stringify(project ?? ''), 80)}`, {
      hint: apiKeyStandard
        ? 'Set a valid project in the gemini-platform plugin config or GOOGLE_CLOUD_PROJECT/GCLOUD_PROJECT: letters, digits, hyphens, dots, colons; up to 128 characters.'
        : 'Set a valid project in the gemini-platform plugin config, GOOGLE_CLOUD_PROJECT/GCLOUD_PROJECT, the ADC quota_project_id/project_id, or gcloud config project: letters, digits, hyphens, dots, colons; up to 128 characters. Run gemini_auth action "status" for diagnostics.',
    });
  }
  const region = typeof location === 'string' ? location.trim() : '';
  if (!LOCATION_PATTERN.test(region)) {
    throw new GeminiError('CONFIG_ERROR', `Invalid Gemini Platform location: ${truncateText(JSON.stringify(location ?? ''), 80)}`, {
      hint: 'Use a location such as global (default) or us-central1; set it in the gemini-platform plugin config or GOOGLE_CLOUD_LOCATION.',
    });
  }
  const modelId = validatedModelId(model);
  const encodedProject = encodeURIComponent(projectId);
  const encodedLocation = encodeURIComponent(region);
  const encodedModel = encodeURIComponent(modelId);
  const host = resolveApiHost(region);
  return `${host}/${API_VERSION}/projects/${encodedProject}/locations/${encodedLocation}/publishers/google/models/${encodedModel}:generateContent`;
}

/**
 * Build the projectless express-mode API key generateContent URL.
 * Express keys have no project or location path segment.
 */
export function buildExpressGenerateContentUrl({ model }) {
  const modelId = validatedModelId(model);
  return `${API_HOST}/${API_VERSION}/publishers/google/models/${encodeURIComponent(modelId)}:generateContent`;
}

/** Build the Gemini generateContent request body. */
export function buildRequestBody({ prompt, system, temperature, maxOutputTokens }) {
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { maxOutputTokens },
  };
  if (typeof system === 'string' && system.length > 0) {
    body.systemInstruction = { parts: [{ text: system }] };
  }
  if (temperature !== undefined) {
    body.generationConfig.temperature = temperature;
  }
  return body;
}

function extractUsage(metadata) {
  const source = isPlainObject(metadata) ? metadata : {};
  const count = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined);
  const inputTokens = count(source.promptTokenCount) ?? 0;
  const outputTokens = count(source.candidatesTokenCount) ?? 0;
  const reasoningTokens = count(source.thoughtsTokenCount);
  const totalTokens = count(source.totalTokenCount) ?? (inputTokens + outputTokens + (reasoningTokens ?? 0));
  const usage = { inputTokens, outputTokens };
  if (reasoningTokens !== undefined) usage.reasoningTokens = reasoningTokens;
  usage.totalTokens = totalTokens;
  return usage;
}

const SAFETY_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
]);

/**
 * Parse a generateContent response. Reasoning/thought parts are excluded from
 * visible text; empty MAX_TOKENS responses carry a clear hint to raise
 * maxOutputTokens.
 */
export function parseGenerateContentResponse(json, requestedModel) {
  if (!isPlainObject(json)) {
    throw new GeminiError('BAD_RESPONSE', 'Gemini Platform API returned a non-object JSON response.', {
      hint: 'Retry; if the failure persists, check the Gemini Platform API status.',
    });
  }
  const candidates = Array.isArray(json.candidates) ? json.candidates.filter(isPlainObject) : [];
  const promptFeedback = isPlainObject(json.promptFeedback) ? json.promptFeedback : undefined;
  if (!Array.isArray(json.candidates) && !promptFeedback) {
    throw new GeminiError('BAD_RESPONSE', 'Gemini Platform API returned JSON without candidates.', {
      hint: 'Retry; if the failure persists, check the Gemini Platform API status.',
    });
  }
  const candidate = candidates[0];
  const blockReason = typeof promptFeedback?.blockReason === 'string' && promptFeedback.blockReason
    ? promptFeedback.blockReason
    : undefined;
  if (!candidate && !blockReason) {
    throw new GeminiError('BAD_RESPONSE', 'Gemini Platform API returned no candidates and no block reason.', {
      hint: 'Retry; if the failure persists, check the Gemini Platform API status.',
    });
  }
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  const visibleParts = [];
  for (const part of parts) {
    if (!isPlainObject(part)) continue;
    // Only parts explicitly marked thought === true are excluded; a visible text part that also carries a thoughtSignature is kept.
    if (part.thought === true) continue;
    if (typeof part.text === 'string') visibleParts.push(part.text);
  }
  const text = visibleParts.join('');
  let finishReason = typeof candidate?.finishReason === 'string' && candidate.finishReason ? candidate.finishReason : '';
  if (!finishReason && blockReason) finishReason = blockReason;
  if (!finishReason) finishReason = 'UNKNOWN';
  const modelVersion = typeof json.modelVersion === 'string' && json.modelVersion.trim() ? json.modelVersion.trim() : '';
  const model = modelVersion || requestedModel;
  const usage = extractUsage(json.usageMetadata);
  let hint;
  if (text.trim().length === 0) {
    if (finishReason === 'MAX_TOKENS') {
      hint = 'Gemini returned no visible text because the output budget was spent on reasoning/thoughts. Increase maxOutputTokens (for example 4096 or 8192) and retry.';
    } else if (!candidate && blockReason) {
      hint = `The prompt was blocked by Gemini safety filters (blockReason: ${blockReason}); rephrase the prompt.`;
    } else if (SAFETY_FINISH_REASONS.has(finishReason)) {
      hint = `The response was blocked by Gemini safety filters (finishReason: ${finishReason}); rephrase the prompt or remove sensitive content.`;
    } else {
      hint = `The model returned no visible text (finishReason: ${finishReason}). Retry or rephrase the prompt.`;
    }
  }
  const parsed = { model, requestedModel, text, finishReason, usage };
  if (hint) parsed.hint = hint;
  return parsed;
}

/**
 * Create a Gemini Platform client.
 *
 * @param {object} [options]
 * @param {object} [options.config] Plugin row config (normalized with normalizeConfig).
 * @param {object} [options.env] Environment map (defaults to process.env).
 * @param {Function} [options.fetchImpl] fetch implementation.
 * @param {Function} [options.readFile] ADC file reader.
 * @param {Function} [options.runGcloud] gcloud fallback runner.
 * @param {Function} [options.resolveCredential] async (name) => string | undefined, the DSH credential ref resolver.
 * @param {Function} [options.now] Clock returning milliseconds.
 * @param {string} [options.platform] Platform name used for the default ADC path.
 */
export function createClient({
  config = {},
  env = process.env,
  fetchImpl = globalThis.fetch,
  readFile,
  runGcloud,
  resolveCredential,
  now = Date.now,
  platform = process.platform,
  sleep = sleepAbortable,
  backoffBaseMs = DEFAULT_BACKOFF_BASE_MS,
  backoffMaxMs = DEFAULT_BACKOFF_MAX_MS,
} = {}) {
  const settings = normalizeConfig(config);
  const auth = createAuth({ env, fetchImpl, readFile, runGcloud, now, platform });
  const resolver = createTargetResolver({
    config: settings,
    env,
    readFile,
    resolveCredential,
    runGcloud,
    platform,
  });
  const resolveTarget = resolver.resolveTarget;

  /**
   * Run one generateContent call. Always resolves to a canonical result object
   * ({ok:true, ...} or {ok:false, error:{...}}); it does not throw for normal
   * API, auth, network, timeout, or cancellation failures.
   *
   * @param {object} input gemini_generate arguments (prompt, model?, system?, temperature?, maxOutputTokens?).
   * @param {{signal?: AbortSignal}} [options]
   */
  async function generate(input, { signal } = {}) {
    const startedAt = now();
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
      const validated = validateGenerationInput(input);
      if (!validated.ok) return validated;
      const request = validated.value;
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

      const model = request.model || settings.defaultModel;
      const body = buildRequestBody({
        prompt: request.prompt,
        system: request.system,
        temperature: request.temperature,
        maxOutputTokens: request.maxOutputTokens ?? settings.defaultMaxOutputTokens,
      });

      let isExpress = false;
      let project;
      let primaryLocation;
      let apiKeyStandard = false;
      let headers;
      if (effective === 'adc') {
        const target = await resolveTarget({ signal: controller.signal });
        if (signal?.aborted) return abortedResult();
        if (timedOut) return timeoutResult(settings.timeoutMs);

        project = target.project;
        primaryLocation = target.location;
        // Validate project/location/model upfront before acquiring an access token.
        buildGenerateContentUrl({ project, location: primaryLocation, model });
        const token = await auth.getAccessToken({ adcPath: target.adcPath, signal: controller.signal });
        if (signal?.aborted) return abortedResult();
        if (timedOut) return timeoutResult(settings.timeoutMs);
        secrets = [token.accessToken];
        headers = {
          authorization: `Bearer ${token.accessToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'x-goog-user-project': target.project,
        };
      } else {
        secrets = [keyTarget.key];
        if (keyTarget.mode === 'express') {
          isExpress = true;
          headers = {
            'x-goog-api-key': keyTarget.key,
            'content-type': 'application/json',
            accept: 'application/json',
          };
        } else {
          project = keyTarget.project;
          primaryLocation = keyTarget.location;
          apiKeyStandard = true;
          headers = {
            'x-goog-api-key': keyTarget.key,
            'content-type': 'application/json',
            accept: 'application/json',
            'x-goog-user-project': keyTarget.project,
          };
        }
      }
      if (signal?.aborted) return abortedResult();
      if (timedOut) return timeoutResult(settings.timeoutMs);

      const bodyJson = JSON.stringify(body);
      const totalAttempts = DEFAULT_MAX_RETRIES + 1;
      let attempts;
      if (isExpress) {
        // Express API keys are projectless and always target global; retry in place up to DEFAULT_MAX_RETRIES times.
        const url = buildExpressGenerateContentUrl({ model });
        attempts = Array.from({ length: totalAttempts }, () => ({ url, location: undefined }));
      } else {
        const pinned = isLocationPinned({
          explicitLocation: settings.location,
          primaryLocation,
          fallbackLocations: settings.fallbackLocations,
        });
        const candidates = locationsForModel(model, {
          primaryLocation,
          pinned,
          fallbackLocations: settings.fallbackLocations,
          autoFailover: settings.autoFailover,
        });
        // Cycle through candidate locations up to totalAttempts (11 = 1 + 10 retries).
        // Single-candidate mode repeats that location; multi-candidate mode cycles
        // e.g. global -> us -> eu -> global -> ... across all 11 attempts.
        const locations = Array.from({ length: totalAttempts }, (_, i) => candidates[i % candidates.length]);
        attempts = locations.map(location => ({
          url: buildGenerateContentUrl({ project, location, model, apiKeyStandard }),
          location,
        }));
      }

      let primaryRetryableError;
      let lastError;
      const skipped404Locations = new Set();
      let backoffStep = 0;

      for (let index = 0; index < attempts.length; index += 1) {
        const attempt = attempts[index];
        if (attempt.location && skipped404Locations.has(attempt.location)) {
          continue;
        }
        if (backoffStep > 0) {
          const delayMs = computeBackoffMs(backoffStep, { baseMs: backoffBaseMs, maxMs: backoffMaxMs });
          const completed = await sleep(delayMs, controller.signal);
          if (signal?.aborted) return abortedResult();
          if (timedOut) return timeoutResult(settings.timeoutMs);
          if (!completed) return abortedResult();
        }
        backoffStep += 1;

        let response;
        let responseText;
        let attemptError;
        try {
          response = await fetchImpl(attempt.url, {
            method: 'POST',
            headers,
            body: bodyJson,
            signal: controller.signal,
          });
          responseText = typeof response.text === 'function' ? await response.text() : '';
        } catch (error) {
          if (signal?.aborted) return abortedResult();
          if (timedOut) return timeoutResult(settings.timeoutMs);
          if (error?.name === 'AbortError') return abortedResult();
          const detail = truncateText(redactText(error?.message ?? 'network error', secrets), 200);
          attemptError = new GeminiError('NETWORK_ERROR', `Could not reach the Gemini Platform API: ${detail}`, {
            hint: 'Check network or proxy access to aiplatform.googleapis.com, then retry.',
            cause: error,
          });
        }

        if (signal?.aborted) return abortedResult();
        if (timedOut) return timeoutResult(settings.timeoutMs);

        if (!attemptError && !response.ok) {
          // Scrub the active credential from API/proxy error bodies before extracting or truncating them.
          attemptError = createHttpError(response.status, response.statusText, responseText, { secrets });
          // A rejected token may be stale (for example a revoked ADC login);
          // drop the in-memory cache so the next call refreshes it.
          if (response.status === 401) auth.clearCache();
        }

        if (attemptError) {
          lastError = attemptError;
          if (index === 0 && shouldRetryError(attemptError)) {
            primaryRetryableError = attemptError;
          }
          const hasNext = index + 1 < attempts.length;
          const isFallback404AfterRetryable = index > 0 && attempt.location !== attempts[0].location && attemptError.status === 404 && Boolean(primaryRetryableError);
          if (isFallback404AfterRetryable && attempt.location) {
            skipped404Locations.add(attempt.location);
          }
          if (hasNext && (shouldRetryError(attemptError) || isFallback404AfterRetryable)) {
            continue;
          }
          if (isFallback404AfterRetryable) {
            throw primaryRetryableError;
          }
          throw attemptError;
        }

        let json;
        try {
          json = JSON.parse(responseText);
        } catch {
          const snippet = truncateText(stripHtml(redactText(responseText, secrets)), 300);
          throw new GeminiError('BAD_RESPONSE', `Gemini Platform API returned a non-JSON response (HTTP ${response.status})${snippet ? `: ${snippet}` : ''}`, {
            hint: 'Retry; if the response is an HTML page from a proxy, check network or proxy settings.',
          });
        }
        const parsed = parseGenerateContentResponse(json, model);
        const result = { ok: true, ...parsed };
        if (attempt.location) result.location = attempt.location;
        result.elapsedMs = Math.max(0, Math.round(now() - startedAt));
        return result;
      }

      throw primaryRetryableError ?? lastError ?? new GeminiError('UNKNOWN', 'Gemini request failed.');
    } catch (error) {
      if (signal?.aborted) return abortedResult();
      if (timedOut) return timeoutResult(settings.timeoutMs);
      return errorResult(error, { secrets });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  return { generate, resolveTarget, settings };
}
