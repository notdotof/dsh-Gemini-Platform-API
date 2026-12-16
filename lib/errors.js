/**
 * Error normalization for gemini_generate.
 *
 * Every failure becomes {ok:false, error:{code, status?, message, hint?}}.
 * Messages are bounded, HTML is stripped, and this package never places
 * credential material into an error message.
 */

export class GeminiError extends Error {
  constructor(code, message, { status, hint, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'GeminiError';
    this.code = code;
    if (Number.isInteger(status)) this.status = status;
    if (typeof hint === 'string' && hint.length > 0) this.hint = hint;
  }
}

const MAX_MESSAGE_CHARS = 1200;
const MAX_HINT_CHARS = 900;
const MAX_API_MESSAGE_CHARS = 800;
const MAX_BODY_SNIPPET_CHARS = 400;

/** Collapse whitespace and cut a value to a bounded single-line string. */
export function truncateText(value, max = MAX_BODY_SNIPPET_CHARS) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  const limit = Number.isFinite(max) && max > 0 ? Math.trunc(max) : MAX_BODY_SNIPPET_CHARS;
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 3))}...`;
}

/** Remove markup and common entities from an HTML error page or proxy response. */
export function stripHtml(value) {
  return String(value ?? '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Pull the API error message out of a JSON, text, or HTML response body.
 *
 * Secret values are redacted from the FULL body before any truncation, so a
 * long echoed access token can never leak its prefix through a length limit.
 * @param {string} bodyText
 * @param {string[]} [secrets] credential material to scrub before truncating
 * @returns {{ message: string, apiStatus?: string }}
 */
export function extractHttpErrorDetails(bodyText, secrets = []) {
  const raw = typeof bodyText === 'string' ? bodyText : '';
  if (!raw.trim()) return { message: '' };
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const apiError = parsed.error;
      if (typeof apiError === 'string' && apiError.trim()) {
        return { message: truncateText(redactText(apiError, secrets), MAX_API_MESSAGE_CHARS) };
      }
      if (apiError && typeof apiError === 'object' && !Array.isArray(apiError)) {
        const message = typeof apiError.message === 'string'
          ? truncateText(redactText(apiError.message, secrets), MAX_API_MESSAGE_CHARS)
          : '';
        const apiStatus = typeof apiError.status === 'string' && apiError.status.trim()
          ? truncateText(redactText(apiError.status, secrets), 60)
          : undefined;
        if (message || apiStatus) return { message: message || apiStatus, apiStatus };
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        return { message: truncateText(redactText(parsed.message, secrets), MAX_API_MESSAGE_CHARS) };
      }
    }
  } catch {
    // Not JSON; fall through to text/HTML handling.
  }
  // Raw/HTML branch: redact the complete body before stripping or truncating.
  const redactedRaw = redactText(raw, secrets);
  if (/<[a-z!/][^>]*>/i.test(redactedRaw)) {
    const text = stripHtml(redactedRaw);
    return { message: text ? truncateText(text, MAX_BODY_SNIPPET_CHARS) : '' };
  }
  return { message: truncateText(redactedRaw, MAX_BODY_SNIPPET_CHARS) };
}

/**
 * Stable error code for a Gemini Platform HTTP status, aligned with the
 * official GCP Agent Platform API error table. A 400/500 response body that
 * names its canonical RPC status (FAILED_PRECONDITION or UNKNOWN) keeps that
 * code; every other status uses its canonical mapping.
 */
export function httpStatusToCode(status, apiStatus) {
  const rpc = typeof apiStatus === 'string' ? apiStatus.trim().toUpperCase() : '';
  if (status === 400) return rpc === 'FAILED_PRECONDITION' ? 'FAILED_PRECONDITION' : 'INVALID_ARGUMENT';
  if (status === 401) return 'UNAUTHENTICATED';
  if (status === 403) return 'PERMISSION_DENIED';
  if (status === 404) return 'NOT_FOUND';
  if (status === 408) return 'TIMEOUT';
  if (status === 409) return 'CONFLICT';
  if (status === 429) return 'RESOURCE_EXHAUSTED';
  if (status === 499) return 'CANCELLED';
  if (status === 500) return rpc === 'UNKNOWN' ? 'UNKNOWN' : 'INTERNAL';
  if (status === 503) return 'UNAVAILABLE';
  if (status === 504) return 'DEADLINE_EXCEEDED';
  if (status >= 500) return 'UPSTREAM_ERROR';
  return 'HTTP_ERROR';
}

/** Actionable hint for the HTTP statuses that have a known recovery path. */
export function httpErrorHint(status) {
  switch (status) {
    case 400:
      return 'The API rejected the request (INVALID_ARGUMENT or FAILED_PRECONDITION). Check the request fields and model input: model id, token and parameter limits (for example maxOutputTokens), and any model allowlisting, organization policy, or access restrictions; read the API message, adjust the request, and retry.';
    case 401:
      return 'Authentication failed (UNAUTHENTICATED): the OAuth token or API key is missing, invalid, or expired. For ADC, call gemini_auth with action "status", "login", or "refresh" (or run "gcloud auth application-default login" / "gcloud auth print-access-token") and check GOOGLE_APPLICATION_CREDENTIALS; for an API key, check GOOGLE_API_KEY, GOOGLE_CLOUD_API_KEY, GEMINI_API_KEY, or the configured apiKeyEnv reference, or set authMode to "adc".';
    case 403:
      return 'The request was authenticated but forbidden (PERMISSION_DENIED). Check that the Agent Platform API (aiplatform.googleapis.com) is enabled, the account has the required permissions (for example roles/aiplatform.user), and service accounts or P4SA have access to referenced resources; also check billing, the quota project (X-Goog-User-Project), and any API key restrictions (allowed APIs, IPs, or apps).';
    case 404:
      return 'The requested resource was not found (NOT_FOUND): check the URL, model id, project, and location. Official Gemini Platform hosts route by location (global -> https://aiplatform.googleapis.com, us/eu -> https://aiplatform.{us|eu}.rep.googleapis.com, single-region -> https://{location}-aiplatform.googleapis.com), and preview/customtools/robotics models are global-only; list models with gemini_models, try a current model such as gemini-3.8-flash, and note that express API keys may have a limited catalog.';
    case 429:
      return 'RESOURCE_EXHAUSTED (429): the failure may be an API quota limit, shared server capacity overload, or the logprobs daily limit — not only shared capacity. Check project and model quotas, wait and retry with exponential backoff (at most 2 retries, at least 1 second delay), or try a reliable model such as gemini-3.8-flash; consider Provisioned Throughput (PT) for guaranteed capacity, and contact Agent Platform support if the problem persists for hours.';
    case 499:
      return 'CANCELLED (499): the client cancelled the request before the API returned a response. Local tool cancellation is reported as ABORTED; otherwise check the caller deadline and cancellation settings, then retry.';
    case 500:
      return 'UNKNOWN/INTERNAL (500): the Agent Platform server hit an internal, dependency, or overload failure. Wait a few seconds and retry with exponential backoff; if the failure persists, contact Agent Platform support.';
    case 503:
      return 'UNAVAILABLE (503): the Agent Platform service is temporarily unavailable. Wait a few seconds and retry with exponential backoff; if it persists, contact Agent Platform support.';
    case 504:
      return 'DEADLINE_EXCEEDED (504): the request exceeded the deadline. Remove the deadline or set a longer one (for example raise timeoutMs in the gemini-platform plugin config; the tool timeout keeps a 60 s margin), or the server took too long; retry with backoff and try a shorter prompt or a reliable model such as gemini-3.8-flash.';
    default:
      if (status >= 500) return 'The Gemini Platform API is temporarily unavailable or overloaded. Retry with backoff; if it persists, try another reliable model such as gemini-3.8-flash.';
      return undefined;
  }
}

function ensurePeriod(text) {
  return /[.!?)]$/.test(text) ? text : `${text}.`;
}

/**
 * Build a bounded GeminiError from a non-2xx generateContent response.
 * @param {number} status
 * @param {string} statusText
 * @param {string} bodyText
 * @param {{ secrets?: string[] }} [options] credential material to scrub before truncation
 */
export function createHttpError(status, statusText, bodyText, { secrets = [] } = {}) {
  const details = extractHttpErrorDetails(bodyText, secrets);
  const fallback = typeof statusText === 'string' && statusText.trim()
    ? redactText(statusText.trim(), secrets)
    : `HTTP ${status}`;
  const apiStatus = details.apiStatus ? ` (${details.apiStatus})` : '';
  const detail = details.message || fallback;
  // Redact the complete sentence before the final length bound as well.
  const sentence = redactText(`Gemini Platform API returned HTTP ${status}${apiStatus}: ${detail}`, secrets);
  return new GeminiError(httpStatusToCode(status, details.apiStatus), ensurePeriod(truncateText(sentence, MAX_MESSAGE_CHARS)), {
    status,
    hint: httpErrorHint(status),
  });
}

/**
 * Replace any accidental occurrence of credential material in a message.
 * Covers the raw secret plus its URL-encoded and JSON-escaped forms, longest
 * first, so a full token/JWT is replaced before any shorter fragment matches.
 */
export function redactText(text, secrets = []) {
  let output = typeof text === 'string' ? text : String(text ?? '');
  const variants = new Set();
  for (const secret of Array.isArray(secrets) ? secrets : []) {
    if (typeof secret !== 'string' || secret.length < 6) continue;
    variants.add(secret);
    try {
      variants.add(encodeURIComponent(secret));
      variants.add(JSON.stringify(secret).slice(1, -1));
    } catch {
      // Encoding failures do not prevent redacting the raw secret.
    }
  }
  const ordered = [...variants].filter(variant => variant.length >= 6).sort((a, b) => b.length - a.length);
  for (const variant of ordered) {
    if (output.includes(variant)) output = output.split(variant).join('[redacted]');
  }
  return output;
}

/**
 * Snake-case fields are not exposed; the canonical error payload stays small.
 * Optional secrets are scrubbed from message and hint before truncation.
 */
export function toErrorPayload(error, secrets = []) {
  const payload = { code: String(error.code || 'INTERNAL') };
  if (Number.isInteger(error.status)) payload.status = error.status;
  payload.message = truncateText(redactText(error.message || 'Gemini request failed.', secrets), MAX_MESSAGE_CHARS);
  if (typeof error.hint === 'string' && error.hint.trim()) {
    payload.hint = truncateText(redactText(error.hint, secrets), MAX_HINT_CHARS);
  }
  return payload;
}

/** Cancellation after the tool body started (matches DSH's ABORTED convention). */
export function abortedResult() {
  return { ok: false, error: { code: 'ABORTED', message: 'The Gemini request was cancelled.' } };
}

/** The plugin's own per-call deadline expired. */
export function timeoutResult(timeoutMs) {
  const bounded = Number.isFinite(timeoutMs) ? Math.max(0, Math.round(timeoutMs)) : 0;
  return {
    ok: false,
    error: {
      code: 'TIMEOUT',
      message: `The Gemini request did not finish within ${bounded} ms.`,
      hint: 'Increase timeoutMs in the gemini-platform plugin configuration (the tool call limit keeps a 60 s margin), or retry with a shorter prompt.',
    },
  };
}

/** Normalize any thrown value into the tool's canonical error result. */
export function errorResult(error, { signal, secrets = [] } = {}) {
  if (signal?.aborted) return abortedResult();
  if (error instanceof GeminiError) return { ok: false, error: toErrorPayload(error, secrets) };
  if (error?.name === 'AbortError') return abortedResult();
  const detail = truncateText(redactText(error?.message ?? '', secrets), 300);
  return {
    ok: false,
    error: {
      code: 'INTERNAL',
      message: detail ? `Unexpected Gemini plugin error: ${detail}.` : 'Unexpected Gemini plugin error.',
      hint: 'Retry once; if the failure persists, reinstall the dsh-gemini-platform-api bundle and check the DSH logs.',
    },
  };
}
