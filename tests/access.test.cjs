'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { Readable } = require('node:stream');
const { createAccess } = require('../app/server/access');
const { startServer, root, fetch: authenticatedFetch } = require('./helpers.cjs');

test('all management, Cookie, download and media routes reject unauthenticated callers including spoofed NAS headers', async t => {
  const { base, dir } = await startServer(t);
  fs.writeFileSync(path.join(dir, 'videos/test.mp4'), 'saved-video');
  for (const [method, endpoint] of [['GET','/api/cookie'],['POST','/api/cookie'],['DELETE','/api/cookie'],['POST','/api/share?json=1'],['GET','/api/share'],['POST','/api/download'],['GET','/api/tasks'],['POST','/api/tasks/clear'],['GET','/api/files'],['GET','/api/settings'],['POST','/api/settings'],['GET','/api/setup'],['GET','/api/shortcut'],['GET','/files/test.mp4'],['DELETE','/files/test.mp4'],['DELETE','/api/albums/test']]) {
    const response = await fetch(base + endpoint, { method, headers: { 'X-Trim-Userid': '0', 'X-Trim-Isadmin': '1', 'X-Forwarded-For': '127.0.0.1', 'X-Dydl-Bridge': 'forged', 'X-Dydl-Secure': '1' } });
    assert.equal(response.status, 401, method + endpoint);
  }
  assert.equal((await fetch(base + '/')).status, 200); assert.equal((await fetch(base + '/static/access-client.js')).status, 200);
});

test('session, CSRF, hostile Origin, logout, bearer and GET mutation rejection', async t => {
  const { base, cookie, csrf, key } = await startServer(t);
  assert.equal((await fetch(base + '/api/tasks?key=' + key)).status, 401);
  assert.equal((await fetch(base + '/api/auth/login?key=' + key, { method: 'POST', body: JSON.stringify({ key }) })).status, 403);
  assert.equal((await fetch(base + '/api/auth/login', { method: 'POST', headers: { Origin: 'https://evil.test' }, body: JSON.stringify({ key }) })).status, 403);
  assert.equal((await fetch(base + '/api/tasks/clear', { method: 'POST', headers: { Cookie: cookie } })).status, 403);
  assert.equal((await fetch(base + '/api/tasks/clear', { method: 'POST', headers: { Cookie: cookie, 'X-Dydl-Csrf': csrf, Origin: 'https://evil.test' } })).status, 403);
  assert.equal((await fetch(base + '/api/tasks/clear', { method: 'POST', headers: { Authorization: 'Bearer ' + key } })).status, 200);
  assert.equal((await authenticatedFetch(base + '/api/share?text=7123456789012345678')).status, 405);
  assert.equal((await authenticatedFetch(base + '/api/auth/logout', { method: 'POST' })).status, 200);
  assert.equal((await fetch(base + '/api/tasks', { headers: { Cookie: cookie } })).status, 401);
});

test('wrong keys are rate limited without logging or echoing the key', async t => {
  const { base } = await startServer(t);
  for (let n = 0; n < 6; n++) {
    const response = await fetch(base + '/api/auth/login', { method: 'POST', body: JSON.stringify({ key: 'wrong-private-key' }) });
    assert.equal(response.status, n < 5 ? 401 : 429); assert.equal((await response.text()).includes('wrong-private-key'), false);
  }
});

test('sessions expire, use secure HttpOnly cookies, require proven HTTPS for Cookie changes, and persist private access key', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dydl-access-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const access = createAccess(dir), key = fs.readFileSync(path.join(dir, 'access-key.txt'), 'utf8').trim();
  assert.equal(fs.statSync(path.join(dir, 'access-key.txt')).mode & 0o777, 0o600);
  assert.ok(key.length >= 24);
  const bridge = fs.readFileSync(path.join(dir, 'cgi-bridge.key')).toString('hex');
  const req = { headers: { host: 'nas.example', 'x-dydl-bridge': bridge, 'x-dydl-secure': '1' }, socket: { remoteAddress: '127.0.0.1' } };
  const login = access.login(req, key); assert.match(login.cookie, /HttpOnly; SameSite=Strict/); assert.match(login.cookie, /; Secure$/); assert.match(login.cookie, /Path=\/cgi\/ThirdParty\/DouyinDL\/index.cgi\//);
  req.headers.cookie = login.cookie.split(';')[0]; assert.ok(access.identity(req)); assert.equal(access.cookieTransport(req), true);
  req.headers['x-dydl-secure'] = '0'; assert.equal(access.cookieTransport(req), false);
  req.headers.host = 'localhost'; assert.equal(access.cookieTransport(req), false, 'CGI loopback cannot bypass HTTPS requirement');
  req.headers['x-dydl-bridge'] = 'fake'; req.headers.host = 'nas.example'; req.headers['x-dydl-secure'] = '1'; assert.equal(access.cookieTransport(req), false);
  const oldNow = Date.now; try { Date.now = () => oldNow() + 9 * 3600000; assert.equal(access.identity(req), null); } finally { Date.now = oldNow; }
  assert.ok(createAccess(dir).login(req, key).csrf, 'access key survives service restart');
});

test('Cookie mutation over plain LAN HTTP is rejected even with application authentication', async t => {
  const { base, key } = await startServer(t);
  const response = await new Promise((resolve, reject) => {
    const req = require('node:http').request(base + '/api/cookie', { method: 'POST', headers: { Host: 'nas.example:8866', Authorization: 'Bearer ' + key, 'X-Dydl-Secure': '1' } }, res => {
      let body = ''; res.on('data', b => body += b); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    }); req.on('error', reject); req.end(JSON.stringify({ cookie: 'sessionid=fake' }));
  });
  assert.equal(response.status, 403); assert.equal(response.body.code, 'HTTPS_REQUIRED');
});

test('CGI forwards app session and transport attestation only, never NAS Cookie/user headers; preserves Set-Cookie', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dydl-cgi-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'cgi-bridge.key'), Buffer.alloc(32, 1));
  let options, output = '';
  const stdout = { write: b => { output += b; }, end: b => { output += b || ''; }, on() {}, once() {}, emit() {}, removeListener() {} };
  let finish; const done = new Promise(r => finish = r);
  const fakeHttp = { request(opts, callback) {
    options = opts;
    return { on() {}, end() {
      const res = Readable.from(['ok']); res.statusCode = 200; res.statusMessage = 'OK'; res.headers = { 'content-type': 'application/json', 'set-cookie': ['douyindl_session=new; HttpOnly; Secure'] };
      res.pipe = target => { target.write('ok'); finish(); }; callback(res);
    } };
  } };
  vm.runInNewContext('(function(){' + fs.readFileSync(path.join(root, 'app/ui/index.cgi'), 'utf8').replace(/^#!.*\n/, '') + '\n})();', {
    require: name => name === 'http' ? fakeHttp : require(name),
    process: { env: { TRIM_PKGVAR: dir, REQUEST_URI: '/cgi/ThirdParty/DouyinDL/index.cgi/api/tasks', REQUEST_METHOD: 'GET', HTTP_HOST: 'nas.example', HTTPS: 'on', HTTP_COOKIE: 'NAS_SECRET=private; douyindl_session=validToken', HTTP_X_DYDL_CSRF: 'csrf', HTTP_X_TRIM_USERID: '0', HTTP_X_DYDL_BRIDGE: 'forged', HTTP_ORIGIN: 'https://nas.example', REMOTE_ADDR: '192.0.2.1' }, stdout }, Buffer,
  });
  await done;
  assert.equal(options.headers.Cookie, 'douyindl_session=validToken'); assert.equal(options.headers['X-Dydl-Bridge'], Buffer.alloc(32,1).toString('hex'));
  assert.equal(options.headers['X-Dydl-Secure'], '1'); assert.equal(options.headers['X-Dydl-Csrf'], 'csrf'); assert.equal(JSON.stringify(options).includes('NAS_SECRET'), false);
  assert.match(output, /Set-Cookie: douyindl_session=new; HttpOnly; Secure/);
});
