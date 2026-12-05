'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { fetch, startServer, root } = require('./helpers.cjs');

test('environment check reports usable executable, platform and CPU architecture', async (t) => {
  const { base, bin } = await startServer(t);
  const data = await (await fetch(base + '/api/setup')).json();
  assert.equal(data.browser.ready, true);
  assert.equal(data.browser.path, bin);
  assert.match(data.browser.version, /^Chromium 147/);
  assert.equal(data.browser.arch, process.arch);
  assert.equal(data.browser.platform, process.platform);
});

test('missing Chromium is explicit and does not disable the management page or existing bookmark', async (t) => {
  const { base } = await startServer(t, { browser: 'missing', mocked: false });
  const data = await (await fetch(base + '/api/setup')).json();
  assert.equal(data.browser.ready, false);
  assert.equal(data.browser.code, 'missing');
  assert.match(data.browser.message, /书签/);
  assert.equal((await fetch(base + '/')).status, 200);
  assert.equal((await fetch(base + '/static/bookmarklet.js')).status, 200);
  const res = await fetch(base + '/api/share?json=1', { method: 'POST', body: JSON.stringify({ text: 'https://www.douyin.com/video/7123456789012345678' }) });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /运行环境未就绪/);
});

test('an executable with missing system libraries is not advertised as ready', async (t) => {
  const { base } = await startServer(t, { browser: 'broken' });
  const data = await (await fetch(base + '/api/setup')).json();
  assert.equal(data.browser.code, 'unusable');
  assert.equal(data.browser.ready, false);
  assert.match(data.browser.message, /系统动态库/);
});

test('environment recheck detects an administrator fixing the runtime without restarting', async (t) => {
  const { base, bin } = await startServer(t, { browser: 'missing' });
  assert.equal((await (await fetch(base + '/api/setup')).json()).browser.ready, false);
  fs.writeFileSync(bin, '#!/bin/sh\necho "Chromium 148.0.0.0"\n'); fs.chmodSync(bin, 0o755);
  assert.equal((await (await fetch(base + '/api/setup')).json()).browser.ready, true);
});

test('bundled browser discovery works without a hard-coded system package or CPU architecture', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyindl-bundle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'browser'));
  const bin = path.join(dir, 'browser', 'chrome-headless-shell');
  fs.writeFileSync(bin, '#!/bin/sh\necho "Chrome HeadlessShell 147.0.0.0"\n'); fs.chmodSync(bin, 0o755);
  const r = spawnSync(process.execPath, ['-e', 'require("./app/server/browser").inspectChromium().then(s => process.stdout.write(JSON.stringify(s)))'], { cwd: root, env: { ...process.env, CHROMIUM: '', TRIM_APPDEST: dir }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const status = JSON.parse(r.stdout);
  assert.equal(status.path, bin); assert.equal(status.ready, true);
});

test('non-executable configured browser is not silently replaced by a different runtime', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyindl-noexec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'chrome'); fs.writeFileSync(bin, '#!/bin/sh\n'); fs.chmodSync(bin, 0o644);
  const r = spawnSync(process.execPath, ['-e', 'require("./app/server/browser").inspectChromium().then(s => process.stdout.write(JSON.stringify(s)))'], { cwd: root, env: { ...process.env, CHROMIUM: bin }, encoding: 'utf8' });
  const status = JSON.parse(r.stdout);
  assert.equal(status.code, 'missing'); assert.equal(status.ready, false);
});
