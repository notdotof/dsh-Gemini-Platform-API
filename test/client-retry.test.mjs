import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../lib/client.js';

function makeApiKeyClient(fetchImpl, configOverrides = {}) {
  return createClient({
    config: { authMode: 'apiKey', apiKeyMode: 'standard', project: 'test-project', defaultModel: 'gemini-3.8-flash', ...configOverrides },
    env: { GOOGLE_CLOUD_API_KEY: 'test-key' },
    fetchImpl,
    sleep: async () => true,
  });
}

function okResponse(text = 'ok') {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () => JSON.stringify({
      candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    }),
  };
}

function errResponse(status, message = 'err') {
  return {
    ok: false,
    status,
    statusText: String(status),
    text: async () => JSON.stringify({ error: { message } }),
  };
}

test('createClient defaults to autoFailover: true and switches global -> us -> eu on 429', async () => {
  const urls = [];
  const client = makeApiKeyClient(async (url) => {
    urls.push(url);
    if (urls.length < 3) return errResponse(429);
    return okResponse('eu-ok');
  });
  const result = await client.generate({ prompt: 'hi' });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'eu-ok');
  assert.equal(result.location, 'eu');
  assert.equal(urls.length, 3);
  assert.ok(urls[0].startsWith('https://aiplatform.googleapis.com/'));
  assert.ok(urls[1].startsWith('https://aiplatform.us.rep.googleapis.com/'));
  assert.ok(urls[2].startsWith('https://aiplatform.eu.rep.googleapis.com/'));
});

test('createClient cycles across global -> us -> eu up to 11 attempts (10 retries) on 429/408/502/504', async () => {
  for (const status of [429, 408, 502, 504]) {
    const urls = [];
    const client = makeApiKeyClient(async (url) => {
      urls.push(url);
      if (urls.length < 11) return errResponse(status);
      return okResponse('recovered');
    });
    const result = await client.generate({ prompt: 'hi' });
    assert.equal(result.ok, true);
    assert.equal(result.text, 'recovered');
    assert.equal(urls.length, 11);
    assert.ok(urls[0].startsWith('https://aiplatform.googleapis.com/'));
    assert.ok(urls[1].startsWith('https://aiplatform.us.rep.googleapis.com/'));
    assert.ok(urls[2].startsWith('https://aiplatform.eu.rep.googleapis.com/'));
    assert.ok(urls[3].startsWith('https://aiplatform.googleapis.com/'));
    assert.ok(urls[10].startsWith('https://aiplatform.us.rep.googleapis.com/'));
  }
});

test('createClient returns RESOURCE_EXHAUSTED after 11 consecutive 429 attempts', async () => {
  const urls = [];
  const client = makeApiKeyClient(async (url) => {
    urls.push(url);
    return errResponse(429, 'Resource exhausted');
  });
  const result = await client.generate({ prompt: 'hi' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RESOURCE_EXHAUSTED');
  assert.equal(urls.length, 11);
});

test('createClient retries in place on global up to 10 times (11 attempts) when autoFailover is false', async () => {
  const urls = [];
  const client = makeApiKeyClient(
    async (url) => {
      urls.push(url);
      if (urls.length < 11) return errResponse(429);
      return okResponse('recovered-global');
    },
    { autoFailover: false },
  );
  const result = await client.generate({ prompt: 'hi' });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'recovered-global');
  assert.equal(urls.length, 11);
  assert.ok(urls.every(u => u.startsWith('https://aiplatform.googleapis.com/')), `expected global host, got ${urls.join(', ')}`);
});

test('createClient does not retry 400/401/403/404 in place', async () => {
  for (const status of [400, 401, 403, 404]) {
    const urls = [];
    const client = makeApiKeyClient(async (url) => {
      urls.push(url);
      return errResponse(status, `http ${status}`);
    });
    const result = await client.generate({ prompt: 'hi' });
    assert.equal(result.ok, false);
    assert.equal(urls.length, 1);
  }
});
