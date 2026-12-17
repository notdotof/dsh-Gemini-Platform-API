import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createGeminiAuthTool, validateAuthArgs } from '../lib/auth-tool.js';
import { adcJson, createMockStore, providerRecord } from './helpers.mjs';

test('validateAuthArgs defaults to status and rejects invalid inputs', () => {
  assert.deepEqual(validateAuthArgs(undefined), { ok: true, value: { action: 'status' } });
  assert.deepEqual(validateAuthArgs({ action: 'refresh' }), { ok: true, value: { action: 'refresh' } });
  assert.equal(validateAuthArgs('status').error.code, 'INVALID_ARGUMENT');
  assert.equal(validateAuthArgs({ extra: true }).error.code, 'INVALID_ARGUMENT');
  assert.equal(validateAuthArgs({ action: 'invalid' }).error.code, 'INVALID_ARGUMENT');
});

test('createGeminiAuthTool supports status, refresh provisioning, and login with quota project', async () => {
  const adcPath = path.resolve('C:/adc.json');
  const store = createMockStore(undefined);
  const gcloudCalls = [];
  const tool = createGeminiAuthTool({
    config: { authMode: 'adc', project: 'demo-proj', location: 'global' },
    env: { GOOGLE_APPLICATION_CREDENTIALS: adcPath, APPDATA: 'C:/appdata' },
    platform: 'win32',
    readFile: async (targetPath) => {
      if (path.resolve(targetPath) === adcPath) return adcJson({ quota_project_id: 'demo-proj' });
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    runGcloud: async (args) => {
      gcloudCalls.push(args);
      if (args[0] === '--version') return 'Google Cloud SDK 500.0.0';
      return '';
    },
    credentials: store,
  });

  const statusRes = await tool.execute({ action: 'status' });
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.status.ready, true);
  assert.equal(statusRes.status.providerRecord.ready, false);

  const refreshRes = await tool.execute({ action: 'refresh' });
  assert.equal(refreshRes.ok, true);
  assert.equal(refreshRes.provision.changed, true);
  assert.deepEqual(store.record, providerRecord('global', 'demo-proj', adcPath));

  const loginRes = await tool.execute({ action: 'login' });
  assert.equal(loginRes.ok, true);
  assert.equal(loginRes.login.ok, true);
  assert.equal(loginRes.quotaProject.applied, true);
  assert.ok(gcloudCalls.some(args => args.includes('login')));
  assert.ok(gcloudCalls.some(args => args.includes('set-quota-project')));
});