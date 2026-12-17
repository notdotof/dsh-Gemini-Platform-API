import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT, readText } from './helpers.mjs';

test('package.json exposes test, smoke, and setup scripts with zero dependencies', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'dsh-gemini-platform-api');
  assert.equal(pkg.dependencies, undefined);
  assert.match(pkg.scripts.test, /^node --test/);
  assert.match(pkg.scripts.smoke, /^node scripts\/smoke\.mjs/);
  assert.match(pkg.scripts.setup, /^node scripts\/setup\.mjs/);
  assert.ok(pkg.files.includes('test'));
});

test('bundled cordis.patch.yml retries QUOTA with bounded backoff', () => {
  const text = readText('cordis.patch.yml');
  assert.match(text, /provider: google-vertex/);
  assert.match(text, /maxRetries: 10/);
  const retryBlock = text.slice(text.indexOf('retryPolicy:'), text.indexOf('backoff:'));
  for (const code of ['EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'QUOTA']) {
    assert.ok(retryBlock.includes(`- ${code}`), `retryableCodes should include ${code}`);
  }
  assert.match(text, /initialDelayMs: 1000/);
  assert.match(text, /maxDelayMs: 10000/);
  assert.match(text, /jitterRatio: 0\.2/);
});

test('bundle exports the host entry and registers the three tools', async () => {
  const bundle = await import('../index.js');
  assert.equal(bundle.name, 'gemini-platform');
  assert.deepEqual(bundle.inject, ['tools']);
  assert.equal(typeof bundle.apply, 'function');
  const source = readText('index.js');
  for (const tool of ['createGeminiTool', 'createGeminiAuthTool', 'createGeminiModelsTool']) {
    assert.ok(source.includes(tool), `${tool} should be registered`);
  }
  assert.ok(source.includes('createProviderFailover'));
});

test('apply registers llm/stream listener by default and skips it when autoFailover is false or location is pinned', async () => {
  const { apply } = await import('../index.js');

  function makeCtx() {
    const events = [];
    return {
      events,
      tools: { register: () => () => {} },
      effect: (fn) => fn(),
      get: () => undefined,
      inject: (services, cb) => {
        if (services.includes('llm')) {
          cb({ on: (name) => events.push(name) });
        }
      },
    };
  }

  const defaultCtx = makeCtx();
  await apply(defaultCtx, {});
  assert.deepEqual(defaultCtx.events, ['llm/stream']);

  const disabledCtx = makeCtx();
  await apply(disabledCtx, { autoFailover: false });
  assert.deepEqual(disabledCtx.events, []);

  const pinnedCtx = makeCtx();
  await apply(pinnedCtx, { location: 'us' });
  assert.deepEqual(pinnedCtx.events, []);
});

test('package.json exports local icon.svg and icon.svg is valid, <=256 KiB, 36x36, and self-contained', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./icon'], './icon.svg');
  assert.ok(pkg.files.includes('icon.svg'));
  assert.ok(!pkg.files.includes('icon.png'));

  const iconPath = path.join(ROOT, 'icon.svg');
  const buf = readFileSync(iconPath);
  assert.ok(buf.byteLength > 0 && buf.byteLength <= 256 * 1024, `icon.svg size ${buf.byteLength} out of range`);

  const svg = buf.toString('utf8');
  assert.match(svg, /<svg\b[^>]*\bwidth="36"[^>]*\bheight="36"[^>]*\bviewBox="0 0 36 36"/);
  for (const forbidden of [/<script\b/i, /<style\b/i, /<image\b/i, /<foreignObject\b/i, /<text\b/i, /\son[a-z]+\s*=/i]) {
    assert.doesNotMatch(svg, forbidden, `icon.svg must not contain ${forbidden}`);
  }
});
