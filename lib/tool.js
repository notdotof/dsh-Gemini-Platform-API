/**
 * DSH raw ToolDefinition for gemini_generate.
 *
 * The definition follows the Host tool contract: name, description, parameters
 * (JSON Schema), output { schema, render }, execute, timeoutMs, and
 * isConcurrencySafe. execute always resolves to the canonical JSON result;
 * normal API/auth/network failures never throw to the tool runtime.
 */

import { createClient, LIMITS, validateGenerationInput } from './client.js';
import { normalizeConfig } from './config.js';
import { abortedResult, errorResult } from './errors.js';

export const TOOL_NAME = 'gemini_generate';

const TOOL_TIMEOUT_MARGIN_MS = 60000;
const TOOL_TIMEOUT_MIN_MS = 30000;
const TOOL_TIMEOUT_MAX_MS = 600000;

/** The tool argument validator is shared with scripts/smoke.mjs. */
export const validateToolArgs = validateGenerationInput;

/**
 * Canonical output schema. It stays inside the DSH-enforced JSON Schema subset
 * (type/properties/required/additionalProperties/description) so both success
 * and error results validate.
 */
export const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'True when text generation succeeded; false when error is present.' },
    model: { type: 'string', description: 'Model reported by the API (modelVersion), or the requested model when absent.' },
    requestedModel: { type: 'string', description: 'Model id used in the request (argument or configured default).' },
    location: { type: 'string', description: 'Gemini Platform location that served the request (omitted for projectless express API keys).' },
    text: { type: 'string', description: 'Visible generated text; reasoning/thought parts are excluded.' },
    finishReason: { type: 'string', description: 'API finish reason, for example STOP or MAX_TOKENS.' },
    usage: {
      type: 'object',
      additionalProperties: true,
      properties: {
        inputTokens: { type: 'integer', description: 'Prompt token count.' },
        outputTokens: { type: 'integer', description: 'Visible candidate token count.' },
        reasoningTokens: { type: 'integer', description: 'Thought/reasoning token count when reported.' },
        totalTokens: { type: 'integer', description: 'Total token count reported or summed.' },
      },
    },
    elapsedMs: { type: 'integer', description: 'Wall-clock duration of the call in milliseconds.' },
    hint: { type: 'string', description: 'Actionable next step, for example when text is empty or blocked.' },
    error: {
      type: 'object',
      additionalProperties: true,
      properties: {
        code: { type: 'string', description: 'Stable error code such as RESOURCE_EXHAUSTED, AUTH_FAILED, or ABORTED.' },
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

function buildDescription(settings) {
  return [
    'Generate text with a Google Cloud Gemini Platform model (formerly Vertex AI) using Application Default Credentials (ADC) or a configured API key (authMode auto prefers a key when present; express keys are projectless, standard keys require an explicit project). For ADC the GCP project is auto-detected (plugin config, GOOGLE_CLOUD_PROJECT/GCLOUD_PROJECT, ADC quota_project_id/project_id, gcloud config project); the default location is global.',
    'One stateless single-turn call; returns JSON.',
    `Use gemini_models to list available model ids. Reliable models: gemini-3.8-flash, gemini-3.5-flash, gemini-3.5-flash-lite. Default model: ${settings.defaultModel}.`,
    'If auth is missing or expired, call gemini_auth with action "status", "login", or "refresh". API keys are read from apiKeyEnv, GOOGLE_API_KEY, GOOGLE_CLOUD_API_KEY, or GEMINI_API_KEY.',
    'Gemini 4 models (gemini-4-hydrogen, gemini-4-neon) are frequently throttled with HTTP 429 RESOURCE_EXHAUSTED; use them only when the user explicitly asks for a Gemini 4 model.',
    'By default (autoFailover: true), transient errors (HTTP 408/429/5xx or network resets) retry across global/us/eu in a cycle up to 10 times with >=1 s exponential backoff (10 s cap); set an explicit location or autoFailover: false to retry in place.',
    'Success: {ok:true, model, requestedModel, location?, text, finishReason, usage:{inputTokens, outputTokens, reasoningTokens?, totalTokens?}, elapsedMs}.',
    'Failure: {ok:false, error:{code, status?, message, hint?}}.',
    'Empty text with finishReason MAX_TOKENS means the output budget was spent on reasoning; retry with a larger maxOutputTokens.',
  ].join(' ');
}

function buildParameters(settings) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['prompt'],
    properties: {
      prompt: {
        type: 'string',
        minLength: 1,
        maxLength: LIMITS.promptMaxChars,
        description: 'Prompt text to send (1-100000 characters). Required.',
      },
      model: {
        type: 'string',
        pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$',
        description: `Optional model id without a "models/" prefix, for example gemini-3.8-flash; any id returned by gemini_models is accepted. Defaults to ${settings.defaultModel}.`,
      },
      system: {
        type: 'string',
        maxLength: LIMITS.systemMaxChars,
        description: 'Optional system instruction, sent as systemInstruction (up to 100000 characters). Omit for none.',
      },
      temperature: {
        type: 'number',
        minimum: LIMITS.temperatureMin,
        maximum: LIMITS.temperatureMax,
        description: 'Optional sampling temperature from 0 to 2. Omit to use the API default.',
      },
      maxOutputTokens: {
        type: 'integer',
        minimum: LIMITS.maxOutputTokensMin,
        maximum: LIMITS.maxOutputTokensMax,
        description: `Maximum output tokens, 1-65536. Defaults to ${settings.defaultMaxOutputTokens}. Increase this when finishReason is MAX_TOKENS or the model returns empty text after reasoning.`,
      },
    },
  };
}

/**
 * Build the gemini_generate ToolDefinition.
 *
 * Dependencies are injectable for tests and for scripts/smoke.mjs; production
 * uses process.env, global fetch, the default ADC file, and the gcloud CLI.
 */
export function createGeminiTool({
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
  const client = createClient({
    config: settings,
    env,
    fetchImpl,
    readFile,
    runGcloud,
    resolveCredential,
    now,
    platform,
  });
  const timeoutMs = Math.min(
    Math.max(settings.timeoutMs + TOOL_TIMEOUT_MARGIN_MS, TOOL_TIMEOUT_MIN_MS),
    TOOL_TIMEOUT_MAX_MS,
  );
  return {
    name: TOOL_NAME,
    description: buildDescription(settings),
    parameters: buildParameters(settings),
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(args, exec = {}) {
      const signal = exec?.signal;
      if (signal?.aborted) return abortedResult();
      try {
        const validated = validateGenerationInput(args);
        if (!validated.ok) return validated;
        return await client.generate(validated.value, { signal });
      } catch (error) {
        return errorResult(error, { signal });
      }
    },
  };
}
