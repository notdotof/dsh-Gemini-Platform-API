import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOptions as parseSmokeOptions } from '../scripts/smoke.mjs';
import { parseOptions as parseSetupOptions } from '../scripts/setup.mjs';

test('scripts/smoke.mjs parseOptions handles valid flags and rejects missing values or unknown flags', () => {
  const parsed = parseSmokeOptions([
    '--prompt', 'ping',
    '--model', 'gemini-3.8-flash',
    '--system', 'be concise',
    '--temperature', '0.2',
    '--max-output-tokens', '512',
    '--project', 'proj-test',
    '--location', 'us',
    '--timeout-ms', '15000',
  ]);
  assert.equal(parsed.prompt, 'ping');
  assert.equal(parsed.model, 'gemini-3.8-flash');
  assert.equal(parsed.temperature, 0.2);
  assert.equal(parsed.maxOutputTokens, 512);
  assert.equal(parsed.project, 'proj-test');
  assert.equal(parsed.location, 'us');
  assert.equal(parsed.timeoutMs, 15000);

  assert.throws(() => parseSmokeOptions(['--prompt']));
  assert.throws(() => parseSmokeOptions(['--temperature', 'nan']));
  assert.throws(() => parseSmokeOptions(['--bogus']));
});

test('scripts/setup.mjs parseOptions handles login, smoke, project, and location flags', () => {
  const parsed = parseSetupOptions(['--project', 'p-1', '--location', 'global', '--login', '--smoke']);
  assert.equal(parsed.project, 'p-1');
  assert.equal(parsed.location, 'global');
  assert.equal(parsed.login, true);
  assert.equal(parsed.smoke, true);

  assert.throws(() => parseSetupOptions(['--project']));
  assert.throws(() => parseSetupOptions(['--unknown']));
});