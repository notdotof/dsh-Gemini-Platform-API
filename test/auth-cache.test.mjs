import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuth } from '../lib/auth.js';
import { createClient } from '../lib/client.js';
import { createGeminiModelsTool } from '../lib/models.js';
import { adcJson, jsonResponse } from './helpers.mjs';

const ADC_PATH = 'C:/adc.json';

function tokenResponse(token) {
  return jsonResponse({ access_token: token, expires_in: 3600 });
}

test('token cache is invalidated when the ADC file content changes in place', async () => {
  let raw = adcJson({ refresh_token: 'refresh-v1' });
  let fetches = 0;
  const auth = createAuth({
    env: {},
    platform: 'win32',
    readFile: async () => raw,
    fetchImpl: async () => {
      fetches += 1;
      return tokenResponse(`token-${fetches}`);
    },
    now: () => 1_000_000,
  });
  const first = await auth.getAccessToken({ adcPath: ADC_PATH });
  raw = adcJson({ refresh_token: 'refresh-v2' });
  const second = await auth.getAccessToken({ adcPath: ADC_PATH });
  assert.equal(fetches, 2);
  assert.notEqual(first.accessToken, second.accessToken);
});

test('unchanged ADC content reuses the cached access token', async () => {
  let fetches = 0;
  const auth = createAuth({
    env: {},
    platform: 'win32',
    readFile: async () => adcJson(),
    fetchImpl: async () => {
      fetches += 1;
      return tokenResponse(`token-${fetches}`);
    },
    now: () => 1_000_000,
  });
  await auth.getAccessToken({ adcPath: ADC_PATH });
  await auth.getAccessToken({ adcPath: ADC_PATH });
  assert.equal(fetches, 1);
});

test('a 401 response clears the token cache so the next call refreshes it', async () => {
  let tokenFetches = 0;
  let apiCalls = 0;
  const auth = createAuth({
    env: {},
    platform: 'win32',
    readFile: async () => adcJson(),
    fetchImpl: async () => {
      tokenFetches += 1;
      return tokenResponse(`token-${tokenFetches}`);
    },
    now: () => 1_000_000,
  });
  const client = createClient({
    config: { authMode: 'adc', project: 'test-project', location: 'global', timeoutMs: 5000 },
    env: {},
    platform: 'win32',
    readFile: async () => adcJson(),
    runGcloud: async () => { throw new Error('gcloud should not be used'); },
    fetchImpl: async (url) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        tokenFetches += 1;
        return tokenResponse(`token-${tokenFetches}`);
      }
      apiCalls += 1;
      return jsonResponse({ error: { code: 401, message: 'UNAUTHENTICATED' } }, 401, 'Unauthorized');
    },
    now: () => 1_000_000,
    sleep: async () => true,
  });
  const first = await client.generate({ prompt: 'hello', model: 'gemini-3.8-flash' });
  assert.equal(first.ok, false);
  assert.equal(first.error.code, 'UNAUTHENTICATED');
  assert.equal(apiCalls, 1);
  const second = await client.generate({ prompt: 'hello', model: 'gemini-3.8-flash' });
  assert.equal(second.ok, false);
  assert.equal(tokenFetches, 2, 'second request must acquire a fresh token after the 401');
});

test('gemini_models clears the token cache on a 401 so the next listing refreshes it', async () => {
  let tokenFetches = 0;
  let catalogCalls = 0;
  const tool = createGeminiModelsTool({
    config: { authMode: 'adc', project: 'test-project', location: 'global', timeoutMs: 5000 },
    env: { GOOGLE_CLOUD_PROJECT: 'test-project', GOOGLE_CLOUD_LOCATION: 'global' },
    platform: 'win32',
    readFile: async () => adcJson(),
    runGcloud: async () => { throw new Error('gcloud should not be used'); },
    fetchImpl: async (url) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        tokenFetches += 1;
        return jsonResponse({ access_token: `token-${tokenFetches}`, expires_in: 3600 });
      }
      catalogCalls += 1;
      return jsonResponse({ error: { code: 401, message: 'UNAUTHENTICATED' } }, 401, 'Unauthorized');
    },
    now: () => 1_000_000,
  });
  const first = await tool.execute({ scope: 'chat' });
  assert.equal(first.ok, false);
  assert.equal(first.error.code, 'UNAUTHENTICATED');
  assert.equal(catalogCalls, 2, 'both catalog hosts are tried with the current token');
  const second = await tool.execute({ scope: 'chat' });
  assert.equal(second.ok, false);
  assert.equal(tokenFetches, 2, 'second listing must acquire a fresh token after the 401');
});
