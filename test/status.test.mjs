import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { collectAuthStatus, inspectAdc } from '../lib/status.js';
import { createTargetResolver } from '../lib/target.js';
import { adcJson, providerRecord } from './helpers.mjs';

const ADC_PATH = 'C:/adc.json';
const DEFAULT_ADC_PATH = path.resolve('C:/appdata/gcloud/application_default_credentials.json');
const samePath = (a, b) => path.resolve(a) === path.resolve(b);
const ENV = {
  GOOGLE_CLOUD_PROJECT: 'test-project',
  GOOGLE_CLOUD_LOCATION: 'global',
  GOOGLE_APPLICATION_CREDENTIALS: ADC_PATH,
  APPDATA: 'C:/appdata',
};

async function statusWith({ config = {}, record, env = ENV, readFile }) {
  const resolver = createTargetResolver({ config, env, platform: 'win32', readFile });
  return collectAuthStatus({
    config,
    env,
    platform: 'win32',
    readFile,
    resolveTarget: resolver.resolveTarget,
    resolveApiKey: resolver.resolveApiKey,
    resolveExplicitProject: resolver.resolveExplicitProject,
    getCredentials: () => ({ readRecord: async () => record }),
    probeGcloud: false,
  });
}

test('status reports the tool location separately from the selector record location when autoFailover is true', async () => {
  const readFile = async (p) => {
    if (samePath(p, ADC_PATH)) return adcJson();
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  // Same project and ADC path as desired, only the location differs: this is
  // the auto-failover drift case when autoFailover: true.
  const status = await statusWith({ config: { autoFailover: true }, record: providerRecord('eu', 'test-project', path.resolve(ADC_PATH)), readFile });
  assert.equal(status.location, 'global');
  assert.equal(status.selectorLocation, 'eu');
  assert.equal(status.providerRecord.ready, false);
  assert.equal(status.providerRecord.reason, 'stale');
  assert.equal(status.ready, true);
  assert.match(status.nextStep, /failover location/);
});

test('status reports a plain stale record when autoFailover is false even if only location differs', async () => {
  const readFile = async (p) => {
    if (samePath(p, ADC_PATH)) return adcJson();
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  const status = await statusWith({
    config: { autoFailover: false },
    record: providerRecord('eu', 'test-project', path.resolve(ADC_PATH)),
    readFile,
  });
  assert.equal(status.location, 'global');
  assert.equal(status.selectorLocation, 'eu');
  assert.equal(status.providerRecord.ready, false);
  assert.equal(status.providerRecord.reason, 'stale');
  assert.match(status.nextStep, /refresh/);
  assert.doesNotMatch(status.nextStep, /failover location/);
});

test('status reports a plain stale record when more than the location differs', async () => {
  const readFile = async (p) => {
    if (samePath(p, ADC_PATH)) return adcJson();
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  const status = await statusWith({ record: providerRecord('eu', 'other-project', path.resolve(ADC_PATH)), readFile });
  assert.equal(status.selectorLocation, 'eu');
  assert.equal(status.providerRecord.ready, false);
  assert.equal(status.providerRecord.reason, 'stale');
  assert.match(status.nextStep, /refresh/);
  assert.doesNotMatch(status.nextStep, /failover location/);
});

test('status marks the record ready when its location matches the desired env', async () => {
  const readFile = async (p) => {
    if (samePath(p, ADC_PATH)) return adcJson();
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  const status = await statusWith({ record: providerRecord('global', 'test-project', path.resolve(ADC_PATH)), readFile });
  assert.equal(status.location, 'global');
  assert.equal(status.selectorLocation, 'global');
  assert.equal(status.providerRecord.ready, true);
  assert.equal(status.providerRecord.reason, '');
});

test('inspectAdc skips an invalid override and returns the first valid candidate', async () => {
  const readFile = async (p) => {
    if (samePath(p, 'C:/bad.json')) return '{not json';
    if (samePath(p, DEFAULT_ADC_PATH)) return adcJson();
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  const adc = await inspectAdc({
    overrideAdcPath: 'C:/bad.json',
    env: { ...ENV, GOOGLE_APPLICATION_CREDENTIALS: 'C:/bad.json' },
    platform: 'win32',
    readFile,
  });
  assert.equal(adc.found, true);
  assert.equal(adc.valid, true);
  assert.equal(samePath(adc.path, DEFAULT_ADC_PATH), true);
});

test('inspectAdc still reports the first readable invalid candidate when none is valid', async () => {
  const readFile = async (p) => {
    if (samePath(p, 'C:/bad.json')) return '{not json';
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  const adc = await inspectAdc({
    overrideAdcPath: 'C:/bad.json',
    env: { ...ENV, GOOGLE_APPLICATION_CREDENTIALS: 'C:/bad.json' },
    platform: 'win32',
    readFile,
  });
  assert.equal(adc.found, true);
  assert.equal(adc.valid, false);
  assert.equal(samePath(adc.path, 'C:/bad.json'), true);
});

test('inspectAdc reports not found when every candidate is missing', async () => {
  const readFile = async () => {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  const adc = await inspectAdc({ env: ENV, platform: 'win32', readFile });
  assert.equal(adc.found, false);
  assert.equal(adc.valid, false);
  assert.equal(adc.path, null);
});
