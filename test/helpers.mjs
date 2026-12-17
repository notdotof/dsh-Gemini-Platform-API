import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function readText(relativePath) {
  return readFileSync(path.join(ROOT, relativePath), 'utf8');
}

export function adcJson(overrides = {}) {
  return JSON.stringify({
    type: 'authorized_user',
    client_id: 'client-id',
    client_secret: 'client-secret',
    refresh_token: 'refresh-token',
    quota_project_id: 'test-project',
    ...overrides,
  });
}

export function jsonResponse(body, status = 200, statusText = 'OK') {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, statusText, headers: { 'content-type': 'application/json' } });
}

/**
 * In-memory credentials store with the same serialized modifyRecord semantics
 * as the DSH credentials service: mutations run one at a time against the
 * latest record.
 */
export function createMockStore(initialRecord) {
  let record = initialRecord === undefined ? undefined : structuredClone(initialRecord);
  let queue = Promise.resolve();
  return {
    get record() {
      return record;
    },
    readRecord: async (key) => (key === 'llm-pi-ai/google-vertex' ? structuredClone(record) : undefined),
    modifyRecord: (key, mutate) => {
      const run = queue.then(async () => {
        if (key !== 'llm-pi-ai/google-vertex') return undefined;
        const next = await mutate(structuredClone(record));
        if (next !== undefined) record = next;
        return structuredClone(record);
      });
      queue = run.catch(() => {});
      return run;
    },
  };
}

export function providerRecord(location, project = 'test-project', adcPath = 'C:/adc.json') {
  return {
    kind: 'api-key',
    env: {
      GOOGLE_CLOUD_PROJECT: project,
      GOOGLE_CLOUD_LOCATION: location,
      GOOGLE_APPLICATION_CREDENTIALS: adcPath,
    },
  };
}
