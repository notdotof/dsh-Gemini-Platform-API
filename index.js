/**
 * dsh-gemini-platform-api — Host-only DSH bundle.
 *
 * Registers three tools (gemini_generate, gemini_auth, gemini_models) that use
 * Google Cloud Application Default Credentials or an optional API key
 * (authMode auto prefers a key when present), and best-effort provisions the
 * DSH credential record `llm-pi-ai/google-vertex` from ADC with the detected
 * project, location, and ADC file path. API keys are never written into the
 * provider record; an existing `key` field is preserved. The companion provider row
 * (gemini-platform-provider) exposes the explicit provider model list configured in
 * cordis.patch.yml (18 chat models).
 */

import { normalizeConfig } from './lib/config.js';
import { createGeminiTool } from './lib/tool.js';
import { createGeminiAuthTool } from './lib/auth-tool.js';
import { createGeminiModelsTool } from './lib/models.js';
import { createTargetResolver } from './lib/target.js';
import { inspectAdc } from './lib/status.js';
import { provisionProviderRecord } from './lib/provision.js';

export const name = 'gemini-platform';
export const inject = ['tools'];

async function provisionFromHost({ settings, resolveCredential, getCredentials }) {
  const resolver = createTargetResolver({ config: settings, resolveCredential });
  const target = await resolver.resolveTarget();
  const adc = await inspectAdc({ overrideAdcPath: target.adcPath });
  return provisionProviderRecord({
    credentials: getCredentials(),
    project: target.project,
    location: target.location,
    adcPath: adc.path ?? undefined,
    adcFound: adc.found && adc.valid,
  });
}

/**
 * @param {object} ctx Host plugin context.
 * @param {object} [config] Plugin row config (optional authMode, apiKeyMode,
 *   apiKeyEnv, project, location, adcPath, defaultModel, timeoutMs,
 *   defaultMaxOutputTokens).
 */
export async function apply(ctx, config) {
  const settings = normalizeConfig(config);

  const getCredentials = () => {
    try {
      return ctx.get?.('credentials');
    } catch {
      return undefined;
    }
  };

  // Read DSH credential refs on demand; the client falls back to process.env.
  const resolveCredential = async (reference) => {
    try {
      const credentials = getCredentials();
      if (!credentials || typeof credentials.resolve !== 'function') return undefined;
      const hit = await credentials.resolve(reference);
      const value = typeof hit === 'string' ? hit : hit?.value;
      return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
    } catch {
      return undefined;
    }
  };

  const tools = [
    createGeminiTool({ config: settings, resolveCredential }),
    createGeminiAuthTool({ config: settings, resolveCredential, getCredentials }),
    createGeminiModelsTool({ config: settings, resolveCredential }),
  ];
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), `gemini-platform: register ${tool.name} tool`);
  }

  // Auto-provision the ADC provider record best-effort. This never blocks tool
  // registration and never fails plugin activation; missing ADC/project or a
  // missing credentials service simply skips the write. API key material is
  // never persisted here (the provider reads GOOGLE_CLOUD_API_KEY natively).
  try {
    await provisionFromHost({ settings, resolveCredential, getCredentials });
  } catch {
    // Best-effort by contract.
  }
}
