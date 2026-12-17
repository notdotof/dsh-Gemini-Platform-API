/**
 * dsh-gemini-platform-api — Host-only DSH bundle.
 *
 * Registers three tools (gemini_generate, gemini_auth, gemini_models) that use
 * Google Cloud Application Default Credentials or an optional API key
 * (authMode auto prefers a key when present), and best-effort provisions the
 * DSH credential record `llm-pi-ai/google-vertex` from ADC with the detected
 * project, location, and ADC file path. API keys are never written into the
 * provider record; an existing `key` field is preserved. The companion provider row
 * (gemini-platform-provider) exposes the built-in pi-ai google-vertex model
 * catalog configured in cordis.patch.yml, with in-place transient retries by
 * default and optional automatic multi-region failover (global / us / eu) via
 * the `llm/stream` waterfall when `autoFailover: true` is configured.
 */

import { normalizeConfig } from './lib/config.js';
import { createGeminiTool } from './lib/tool.js';
import { createGeminiAuthTool } from './lib/auth-tool.js';
import { createGeminiModelsTool } from './lib/models.js';
import { createTargetResolver } from './lib/target.js';
import { inspectAdc } from './lib/status.js';
import { provisionProviderRecord } from './lib/provision.js';
import { createProviderFailover, isLocationPinned } from './lib/failover.js';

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
 *   defaultMaxOutputTokens, autoFailover, fallbackLocations).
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

  const resolver = createTargetResolver({ config: settings, resolveCredential });

  // Optional multi-region failover for the DSH google-vertex provider selector.
  // Uses ctx.inject(['llm'], ...) so the plugin still loads in profiles without
  // the llm service; Cordis disposes listeners automatically when the fiber unloads.
  if (settings.autoFailover) {
    // The selector uses the same primary location as gemini_generate: an
    // explicit plugin config, then DSH credentials/env, then global.
    let primaryLocation;
    try {
      primaryLocation = await resolver.resolveLocation();
    } catch {
      primaryLocation = undefined;
    }
    const pinned = isLocationPinned({
      explicitLocation: settings.location,
      primaryLocation,
      fallbackLocations: settings.fallbackLocations,
    });
    if (!pinned) {
      const failover = createProviderFailover({ settings, getCredentials, primaryLocation });
      if (typeof ctx.inject === 'function') {
        ctx.inject(['llm'], (llmCtx) => {
          llmCtx.on('llm/stream', failover.onLlmStream);
        });
      } else if (typeof ctx.on === 'function') {
        ctx.effect(() => ctx.on('llm/stream', failover.onLlmStream), 'gemini-platform: register llm/stream failover listener');
      }
    }
  }

  // Auto-provision the ADC provider record best-effort. This never blocks tool
  // registration and never fails plugin activation; missing ADC/project or a
  // missing credentials service simply skips the write. API key material is
  // never persisted here (the provider reads GOOGLE_CLOUD_API_KEY natively).
  try {
    const target = await resolver.resolveTarget();
    const adc = await inspectAdc({ overrideAdcPath: target.adcPath });
    await provisionProviderRecord({
      credentials: getCredentials(),
      project: target.project,
      location: target.location,
      adcPath: adc.path ?? undefined,
      adcFound: adc.found && adc.valid,
    });
  } catch {
    // Best-effort by contract.
  }
}
