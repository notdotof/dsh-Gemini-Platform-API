#!/usr/bin/env node
/**
 * Live smoke test for dsh-gemini-platform-api.
 *
 * Uses the same validation, auth, target-resolution, and Gemini client code as
 * the tool, but runs standalone with plain Node. Auth follows plugin config:
 * authMode auto uses an API key when present (no API key CLI flags; only env
 * GOOGLE_API_KEY/GOOGLE_CLOUD_API_KEY/GEMINI_API_KEY or the configured
 * apiKeyEnv reference), otherwise Application Default Credentials. It never
 * prints API keys, access tokens, refresh tokens, client secrets, or private
 * keys.
 *
 * Nothing is hardcoded: the project is auto-detected (plugin config >
 * GOOGLE_CLOUD_PROJECT/GCLOUD_PROJECT > ADC quota_project_id/project_id >
 * gcloud config project), and the default location is `global`.
 * CLI flags override project, location, model, timeout, prompt, and system.
 *
 * Exit code: 0 when the call succeeds with non-empty visible text, 1 otherwise, 2 on bad flags.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '../lib/client.js';
import { normalizeConfig } from '../lib/config.js';
import { validateToolArgs } from '../lib/tool.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_KEYS = ['defaultModel', 'timeoutMs', 'defaultMaxOutputTokens', 'authMode', 'apiKeyMode', 'apiKeyEnv', 'autoFailover'];

export const USAGE = `Usage: node scripts/smoke.mjs [options]

Sends one live Gemini Platform generateContent request using Application Default Credentials
or a configured API key (authMode auto prefers GOOGLE_API_KEY / GOOGLE_CLOUD_API_KEY /
GEMINI_API_KEY or apiKeyEnv when present). API keys are read from the environment only;
there is no API key command-line flag.

Options:
  --prompt <text>            Prompt text (default: "Reply ONLY with the word PONG.")
  --model <id>               Model id (default: cordis.patch.yml defaultModel, else gemini-3.8-flash)
  --system <text>            Optional system instruction (sent as systemInstruction)
  --temperature <number>     Optional sampling temperature, 0-2
  --max-output-tokens <int>  Maximum output tokens (default: config defaultMaxOutputTokens)
  --project <id>             Override project (default: auto-detected from env, ADC, or gcloud config)
  --location <name>          Override location (default: global)
  --timeout-ms <ms>          Override request timeout (default: cordis.patch.yml timeoutMs)
  -h, --help                 Show this help

Exit code: 0 when the call succeeds with non-empty visible text; 1 otherwise.`;

function readPatchConfig() {
  try {
    const text = readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8');
    const config = {};
    for (const key of CONFIG_KEYS) {
      const match = text.match(new RegExp(`^\\s+${key}:\\s*(\\S+)\\s*$`, 'm'));
      if (!match) continue;
      const raw = match[1].replace(/^['"]|['"]$/g, '');
      if (key === 'timeoutMs' || key === 'defaultMaxOutputTokens') config[key] = Number(raw);
      else if (key === 'autoFailover') config[key] = raw === 'true' ? true : raw === 'false' ? false : raw;
      else config[key] = raw;
    }
    return config;
  } catch {
    return {};
  }
}

export function parseOptions(argv) {
  const options = {
    prompt: 'Reply ONLY with the word PONG.',
    model: undefined,
    system: undefined,
    temperature: undefined,
    maxOutputTokens: undefined,
    project: undefined,
    location: undefined,
    timeoutMs: undefined,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const take = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      index += 1;
      return value;
    };
    const takeNumber = (name) => {
      const value = Number(take());
      if (!Number.isFinite(value)) throw new Error(`${name} must be a number`);
      return value;
    };
    switch (arg) {
      case '--prompt': options.prompt = take(); break;
      case '--model': options.model = take(); break;
      case '--system': options.system = take(); break;
      case '--temperature': options.temperature = takeNumber('--temperature'); break;
      case '--max-output-tokens': options.maxOutputTokens = takeNumber('--max-output-tokens'); break;
      case '--project': options.project = take(); break;
      case '--location': options.location = take(); break;
      case '--timeout-ms': options.timeoutMs = takeNumber('--timeout-ms'); break;
      case '-h':
      case '--help': options.help = true; break;
      default: throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function printFailure(result) {
  const error = result?.error ?? {};
  console.log(`error: ${JSON.stringify(error)}`);
  if (error.hint) console.log(`hint: ${error.hint}`);
}

async function main(argv) {
  let options;
  try {
    options = parseOptions(argv);
  } catch (error) {
    console.error(`smoke: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  const patch = readPatchConfig();
  const config = normalizeConfig({
    ...patch,
    ...(options.project !== undefined ? { project: options.project } : {}),
    ...(options.location !== undefined ? { location: options.location } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  const input = { prompt: options.prompt };
  if (options.model !== undefined) input.model = options.model;
  if (options.system !== undefined) input.system = options.system;
  if (options.temperature !== undefined) input.temperature = options.temperature;
  if (options.maxOutputTokens !== undefined) input.maxOutputTokens = options.maxOutputTokens;

  const client = createClient({ config, env: process.env });
  let target;
  try {
    target = await client.resolveTarget();
  } catch {
    target = { project: undefined, location: undefined };
  }
  console.log(`project: ${target.project ?? '(unresolved)'}`);
  console.log(`location: ${target.location ?? '(unresolved)'}`);

  const validated = validateToolArgs(input);
  if (!validated.ok) {
    printFailure(validated);
    console.log('smoke: FAILED');
    return 1;
  }

  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once('SIGINT', onSigint);
  let result;
  try {
    result = await client.generate(validated.value, { signal: controller.signal });
  } finally {
    process.removeListener('SIGINT', onSigint);
  }

  if (result.ok) {
    const printableText = result.text.includes('\n') ? JSON.stringify(result.text) : result.text;
    console.log(`requestedModel: ${result.requestedModel}`);
    console.log(`model: ${result.model}`);
    if (result.location) console.log(`servedLocation: ${result.location}`);
    console.log(`text: ${printableText}`);
    console.log(`finishReason: ${result.finishReason}`);
    console.log(`usage: ${JSON.stringify(result.usage)}`);
    console.log(`elapsedMs: ${result.elapsedMs}`);
    if (result.hint) console.log(`hint: ${result.hint}`);
    const passed = result.text.trim().length > 0;
    console.log(`smoke: ${passed ? 'OK' : 'FAILED (empty visible text)'}`);
    return passed ? 0 : 1;
  }

  printFailure(result);
  console.log('smoke: FAILED');
  return 1;
}

const invokedDirectly = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`smoke: unexpected failure: ${error?.message ?? error}`);
      process.exitCode = 1;
    });
}
