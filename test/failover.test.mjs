import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_RETRIES,
  createProviderFailover,
  locationsForModel,
  nextLocation,
  shouldFailoverError,
} from '../lib/failover.js';
import { createMockStore, providerRecord } from './helpers.mjs';

const MODEL = 'gemini-3.8-flash';

function failingStream() {
  return (async function* () {
    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } };
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429 } } };
  }());
}

function succeedingStream() {
  return (async function* () {
    yield { type: 'text-delta', index: 0, text: 'OK' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }());
}

async function drain(iterable) {
  for await (const _chunk of iterable) {
    // Consume to run the wrapper's failure hook.
  }
}

function streamOnce(failover, options, fail = true) {
  return failover.onLlmStream(options, () => (fail ? failingStream() : succeedingStream()));
}

test('concurrent failures at the same location advance the shared record only once', async () => {
  const store = createMockStore(providerRecord('eu'));
  const failover = createProviderFailover({ settings: { autoFailover: true }, getCredentials: () => store });
  const options = { provider: 'google-vertex', model: MODEL };

  await Promise.all([drain(streamOnce(failover, options)), drain(streamOnce(failover, options))]);
  assert.equal(store.record.env.GOOGLE_CLOUD_LOCATION, 'global');

  await Promise.all([drain(streamOnce(failover, options)), drain(streamOnce(failover, options))]);
  assert.equal(store.record.env.GOOGLE_CLOUD_LOCATION, 'us');

  await drain(streamOnce(failover, options));
  assert.equal(store.record.env.GOOGLE_CLOUD_LOCATION, 'eu');
});

test('a stale failure does not pull the record back after another request advanced it', async () => {
  const store = createMockStore(providerRecord('global'));
  const failover = createProviderFailover({ settings: { autoFailover: true }, getCredentials: () => store });
  const options = { provider: 'google-vertex', model: MODEL };

  // Start one stream that will fail at global, but do not let it rotate yet.
  let releaseFailure;
  const gate = new Promise((resolve) => { releaseFailure = resolve; });
  const delayed = failover.onLlmStream(options, () => (async function* () {
    await gate;
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429 } } };
  }()));
  const pending = drain(delayed);
  await new Promise((resolve) => setImmediate(resolve));

  // Another request fails at global and advances global -> us.
  await drain(streamOnce(failover, options));
  assert.equal(store.record.env.GOOGLE_CLOUD_LOCATION, 'us');

  // The first request still believes it used global; its late failure must not
  // move the shared record (which would skip us or duplicate global).
  releaseFailure();
  await pending;
  assert.equal(store.record.env.GOOGLE_CLOUD_LOCATION, 'us');
});

test('a successful stream never rotates the provider record', async () => {
  const store = createMockStore(providerRecord('eu'));
  const failover = createProviderFailover({ settings: { autoFailover: true }, getCredentials: () => store });
  await drain(streamOnce(failover, { provider: 'google-vertex', model: MODEL }, false));
  assert.equal(store.record.env.GOOGLE_CLOUD_LOCATION, 'eu');
});

test('non-failover models or providers are passed through untouched', async () => {
  const store = createMockStore(providerRecord('eu'));
  const failover = createProviderFailover({ settings: { autoFailover: true }, getCredentials: () => store });
  let nextCalls = 0;
  const next = () => {
    nextCalls += 1;
    return failingStream();
  };

  // Another provider: next() is called directly and the record is not rotated.
  await drain(failover.onLlmStream({ provider: 'deepseek-account', model: MODEL }, next));
  assert.equal(nextCalls, 1);
  assert.equal(store.record.env.GOOGLE_CLOUD_LOCATION, 'eu');

  // autoFailover disabled: a failing google-vertex stream does not rotate either.
  const off = createProviderFailover({ settings: { autoFailover: false }, getCredentials: () => store });
  await drain(off.onLlmStream({ provider: 'google-vertex', model: MODEL }, next));
  assert.equal(nextCalls, 2);
  assert.equal(store.record.env.GOOGLE_CLOUD_LOCATION, 'eu');

  // Pinned location: the selector never rotates, whatever the stream reports.
  const pinned = createProviderFailover({ settings: { autoFailover: true, location: 'eu' }, getCredentials: () => store });
  await drain(pinned.onLlmStream({ provider: 'google-vertex', model: MODEL }, next));
  assert.equal(nextCalls, 3);
  assert.equal(store.record.env.GOOGLE_CLOUD_LOCATION, 'eu');
});

test('global-only models are restored to global before the stream starts', async () => {
  const store = createMockStore(providerRecord('us'));
  const failover = createProviderFailover({ settings: { autoFailover: true }, getCredentials: () => store });
  let seenLocation;
  const iterator = failover.onLlmStream({ provider: 'google-vertex', model: 'gemini-3.1-pro-preview' }, () => {
    seenLocation = store.record.env.GOOGLE_CLOUD_LOCATION;
    return succeedingStream();
  });
  await drain(iterator);
  assert.equal(seenLocation, 'global');
  assert.equal(store.record.env.GOOGLE_CLOUD_LOCATION, 'global');
});

test('an unreadable credential record degrades to the previous rotation behaviour', async () => {
  const store = createMockStore(providerRecord('eu'));
  const failover = createProviderFailover({
    settings: { autoFailover: true },
    getCredentials: () => ({ ...store, readRecord: async () => { throw new Error('store unavailable'); } }),
  });
  await drain(streamOnce(failover, { provider: 'google-vertex', model: MODEL }));
  assert.equal(store.record.env.GOOGLE_CLOUD_LOCATION, 'global');
});

test('primary location comes from the caller, not a hard-coded global', async () => {
  const store = createMockStore(providerRecord('us-central1'));
  const failover = createProviderFailover({
    settings: { autoFailover: true, fallbackLocations: ['europe-west4'] },
    getCredentials: () => store,
    primaryLocation: 'us-central1',
  });
  await drain(streamOnce(failover, { provider: 'google-vertex', model: MODEL }));
  assert.equal(store.record.env.GOOGLE_CLOUD_LOCATION, 'europe-west4');
});

test('candidate helpers: default autoFailover=true rotates, autoFailover=false stays on global', () => {
  assert.equal(DEFAULT_MAX_RETRIES, 10);
  assert.deepEqual(locationsForModel(MODEL), ['global', 'us', 'eu']);
  assert.deepEqual(locationsForModel(MODEL, { autoFailover: false }), ['global']);
  assert.deepEqual(locationsForModel(MODEL, { autoFailover: true }), ['global', 'us', 'eu']);
  assert.deepEqual(locationsForModel('gemini-3.1-pro-preview', { primaryLocation: 'us', autoFailover: true }), ['us']);
  assert.deepEqual(
    locationsForModel(MODEL, { primaryLocation: 'us-central1', fallbackLocations: ['europe-west4'], autoFailover: true }),
    ['us-central1', 'europe-west4'],
  );
  assert.deepEqual(
    locationsForModel(MODEL, { primaryLocation: 'us-central1', pinned: true, autoFailover: true }),
    ['us-central1'],
  );
  assert.equal(nextLocation('global', ['global', 'us', 'eu']), 'us');
  assert.equal(nextLocation('eu', ['global', 'us', 'eu']), 'global');
  assert.equal(nextLocation('global', ['global']), undefined);
});

test('createProviderFailover rotates by default and does not rotate when autoFailover is false', async () => {
  const defaultStore = createMockStore(providerRecord('global'));
  const defaultFailover = createProviderFailover({
    settings: {},
    getCredentials: () => defaultStore,
    primaryLocation: 'global',
  });
  await drain(streamOnce(defaultFailover, { provider: 'google-vertex', model: MODEL }));
  assert.equal(defaultStore.record.env.GOOGLE_CLOUD_LOCATION, 'us');

  const disabledStore = createMockStore(providerRecord('global'));
  const disabledFailover = createProviderFailover({
    settings: { autoFailover: false },
    getCredentials: () => disabledStore,
    primaryLocation: 'global',
  });
  await drain(streamOnce(disabledFailover, { provider: 'google-vertex', model: MODEL }));
  assert.equal(disabledStore.record.env.GOOGLE_CLOUD_LOCATION, 'global');
});

test('shouldFailoverError distinguishes retryable statuses from auth/request errors', () => {
  assert.equal(shouldFailoverError({ code: 'RATE_LIMIT', status: 429 }), true);
  assert.equal(shouldFailoverError({ code: 'SERVER', status: 503 }), true);
  assert.equal(shouldFailoverError({ code: 'NETWORK_ERROR', message: 'fetch failed' }), true);
  assert.equal(shouldFailoverError({ code: 'PERMISSION_DENIED', status: 403 }), false);
  assert.equal(shouldFailoverError({ code: 'QUOTA', status: 429 }), true);
});
