'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = path.resolve(__dirname, '..');
const sessions = new Map();
async function fetch(url, options = {}) {
  const session = sessions.get(new URL(url).origin);
  const headers = new Headers(options.headers || {});
  if (session) { if (!headers.has('Cookie')) headers.set('Cookie', session.cookie); if (!headers.has('X-Dydl-Csrf')) headers.set('X-Dydl-Csrf', session.csrf); }
  return global.fetch(url, { ...options, headers });
}
async function startServer(t, { mocked = true, browser = 'ready', mediaUrl, detail, history, resolveError, detailSequence, resolveDelay = 0, gifOrigin } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyindl-test-'));
  const bin = path.join(dir, 'chromium');
  if (history) {
    fs.mkdirSync(path.join(dir, 'var'));
    fs.writeFileSync(path.join(dir, 'var/history.json'), JSON.stringify(history));
  }
  if (browser !== 'missing') {
    fs.writeFileSync(bin, browser === 'ready' ? '#!/bin/sh\necho "Chromium 147.0.0.0"\n' : '#!/bin/sh\necho "missing library" >&2\nexit 127\n');
    fs.chmodSync(bin, 0o755);
  }
  const child = spawn(process.execPath, [mocked ? 'tests/fixtures/run-server.cjs' : 'app/server/server.js'], {
    cwd: root, env: { ...process.env, PORT: '0', TRIM_SERVICE_PORT: '', TRIM_PKGVAR: path.join(dir, 'var'), SAVE_DIR: path.join(dir, 'videos'), TRIM_DATA_SHARE_PATHS: '', CHROMIUM: bin, DOUYINDL_ACCESS_KEY: 'test-access-key-not-a-real-secret-123456789', TEST_GIF_ORIGIN: gifOrigin || '', TEST_RESOLVE_DELAY: String(resolveDelay), TEST_RESOLVE_ERROR: resolveError || '', TEST_DETAIL_SEQUENCE: detailSequence ? JSON.stringify(detailSequence) : '', TEST_MEDIA_URL: mediaUrl || '', TEST_AWEME_DETAIL: detail ? JSON.stringify(detail) : '' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await new Promise((r) => child.once('exit', r)); }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = await new Promise((resolve, reject) => {
    let output = '', errors = '';
    const timer = setTimeout(() => reject(new Error('Server startup timed out: ' + errors)), 10000);
    child.stderr.on('data', b => { errors += b; });
    child.stdout.on('data', b => {
      output += b;
      const m = output.match(/listening on :(\d+)/);
      if (m) { clearTimeout(timer); resolve('http://127.0.0.1:' + m[1]); }
    });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error('Server exited ' + code + ': ' + errors)); });
  });
  const login = await global.fetch(base + '/api/auth/login', { method: 'POST', body: JSON.stringify({ key: 'test-access-key-not-a-real-secret-123456789' }) });
  if (!login.ok) throw new Error('Test session login failed');
  const cookie = login.headers.get('set-cookie').split(';')[0], { csrf } = await login.json();
  sessions.set(base, { cookie, csrf }); t.after(() => sessions.delete(base));
  return { base, dir, bin, child, cookie, csrf, key: 'test-access-key-not-a-real-secret-123456789' };
}
module.exports = { startServer, root, fetch };
