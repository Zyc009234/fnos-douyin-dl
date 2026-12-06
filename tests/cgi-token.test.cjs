'use strict';
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http'), vm = require('node:vm');
const { setTimeout: delay } = require('node:timers/promises');
const { startServer, root } = require('./helpers.cjs');
const { startCgiBridge } = require('./cgi-bridge.cjs');
const { createRequestPolicy } = require('../app/server/request-policy');
const motion = require('./fixtures/animated.cjs');
const origin = 'http://192.168.0.183:5666';
async function token(base) { const r = await fetch(base + 'api/request-token'); assert.equal(r.status, 200); return (await r.json()).token; }
const post = (base, value, body = {}, route = 'api/share?json=1', extra = {}) => fetch(base + route, {
  method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...(value ? { 'X-Dydl-Request-Token': value } : {}), ...extra }, body: JSON.stringify(body),
});
async function media(t) {
  const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'video/mp4' }); res.end(motion.mp4); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port + '/video';
}
async function settled(base) {
  for (let i = 0; i < 150; i++) { const tasks = (await (await fetch(base + 'api/tasks')).json()).tasks; if (['done', 'error'].includes(tasks[0]?.status)) return tasks[0]; await delay(20); }
  throw new Error('Task timed out');
}

test('observed localhost CGI Host with external Origin downloads successfully only after the page token is forwarded', async t => {
  const backend = await startServer(t, { mediaUrl: await media(t) }); const cgi = await startCgiBridge(t, backend);
  const r = await fetch(cgi.base + 'api/request-token'); const value = (await r.json()).token;
  assert.match(value, /^[a-f0-9]{64}$/); assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('set-cookie'), null); assert.equal(r.headers.get('access-control-allow-origin'), null);
  const denied = await post(cgi.base, null, { text: '7123456789012345678' });
  assert.equal(denied.status, 403); assert.equal((await denied.json()).code, 'CGI_TOKEN_INVALID');
  assert.deepEqual((await (await fetch(backend.base + '/api/tasks')).json()).tasks, []);
  const accepted = await post(cgi.base, value, { text: '7123456789012345678' }); assert.equal(accepted.status, 200);
  const done = await settled(cgi.base); assert.equal(done.status, 'done', done.error);
  assert.deepEqual(fs.readFileSync(path.join(backend.dir, 'videos', done.file)), motion.mp4);
  const forwarded = cgi.forwarded.find(c => c.method === 'POST' && c.tokenPresent);
  assert.equal(forwarded.host, 'localhost'); assert.equal(forwarded.origin, origin);
  await delay(600);
  for (const output of [JSON.stringify(done), fs.readFileSync(path.join(backend.dir, 'var/history.json'), 'utf8')]) assert.equal(output.includes(value), false);
});

test('CGI missing, forged, obsolete, URL-only and body-only tokens never authorize a write, even with a matching Host or null Origin', async t => {
  const backend = await startServer(t); const cgi = await startCgiBridge(t, backend); const value = await token(cgi.base);
  for (const options of [
    { headers: { Origin: origin } }, { headers: { Origin: 'http://localhost' } }, { headers: { Origin: 'null' } },
    { headers: { Origin: origin, 'X-Dydl-Request-Token': '0'.repeat(64) } },
    { headers: { Origin: origin, 'X-Dydl-Csrf': value } },
    { headers: { Origin: origin }, query: '?token=' + value }, { headers: { Origin: origin }, body: { token: value } },
  ]) {
    const r = await fetch(cgi.base + 'api/tasks/clear' + (options.query || ''), { method: 'POST', headers: { 'Content-Type': 'application/json', ...options.headers }, body: JSON.stringify(options.body || {}) });
    assert.equal(r.status, 403); const data = await r.json(); assert.equal(data.code, 'CGI_TOKEN_INVALID'); assert.equal(JSON.stringify(data).includes(value), false);
  }
});

test('direct 8866 retains Origin checks; a valid page token or forged bridge cannot bypass them', async t => {
  const backend = await startServer(t); const value = await token(backend.base + '/');
  for (const extra of [{}, { 'X-Dydl-Bridge': 'forged' }, { 'X-Dydl-Secure': '1' }]) {
    const r = await post(backend.base + '/', value, {}, 'api/tasks/clear', extra);
    assert.equal(r.status, 403); assert.equal((await r.json()).code, 'CROSS_SITE');
  }
  assert.equal((await post(backend.base + '/', value, {}, 'api/tasks/clear', { Origin: 'null' })).status, 403);
  assert.equal((await post(backend.base + '/', null, {}, 'api/tasks/clear', { Origin: backend.base })).status, 200);
  assert.equal((await fetch(backend.base + '/api/tasks/clear', { method: 'POST' })).status, 200, 'legacy no-Origin direct clients stay anonymous');
});

test('only loopback plus the genuine CGI proof can use token authorization; restart rotates tokens', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dydl-token-policy-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = createRequestPolicy(dir), next = createRequestPolicy(dir);
  const proof = fs.readFileSync(path.join(dir, 'cgi-bridge.key')).toString('hex');
  const req = { headers: { host: 'localhost', origin, 'x-dydl-bridge': proof, 'x-dydl-request-token': first.requestToken }, socket: { remoteAddress: '127.0.0.1' } };
  assert.equal(first.writeAllowed(req), true); assert.notEqual(first.requestToken, next.requestToken); assert.equal(next.writeAllowed(req), false);
  req.socket.remoteAddress = '192.168.0.20'; assert.equal(first.writeAllowed(req), false);
  assert.equal(fs.readdirSync(dir).some(name => /token|access-key/.test(name)), false);
});

test('CGI Cookie import and deletion still require HTTPS, while NAS cookies and Authorization are never forwarded', async t => {
  const backend = await startServer(t), plain = await startCgiBridge(t, backend), secure = await startCgiBridge(t, backend, { secure: true });
  const value = await token(plain.base), cookie = 'sessionid=fake-private-cookie';
  const denied = await post(plain.base, value, { cookie }, 'api/cookie', { Cookie: 'nas-session=fake-secret', Authorization: 'Bearer unused' });
  assert.equal(denied.status, 403); assert.equal((await denied.json()).code, 'HTTPS_REQUIRED');
  const accepted = await post(secure.base, value, { cookie }, 'api/cookie'); assert.equal(accepted.status, 200);
  const status = await (await fetch(secure.base + 'api/cookie')).json(); assert.equal(status.configured, true); assert.equal(JSON.stringify(status).includes(cookie), false);
  const del = base => fetch(base + 'api/cookie', { method: 'DELETE', headers: { Origin: origin, 'X-Dydl-Request-Token': value } });
  assert.equal((await del(plain.base)).status, 403); assert.equal((await del(secure.base)).status, 200);
  assert.ok(plain.forwarded.every(c => !c.cookiePresent && !c.authorizationPresent));
});

test('cross-origin preflight is denied and token JSON is not exposed through CORS or GET mutation', async t => {
  const backend = await startServer(t), cgi = await startCgiBridge(t, backend);
  const preflight = await fetch(cgi.base + 'api/tasks/clear', { method: 'OPTIONS', headers: { Origin: 'https://unrelated.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-dydl-request-token' } });
  assert.equal(preflight.status, 403); assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  const crossGet = await fetch(cgi.base + 'api/request-token', { headers: { Origin: 'https://unrelated.example' } });
  assert.equal(crossGet.headers.get('access-control-allow-origin'), null); assert.equal(crossGet.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(cgi.base + 'api/request-token?token=not-accepted')).status, 400);
  assert.equal((await fetch(cgi.base + 'api/share?text=7123456789012345678')).status, 405);
  assert.deepEqual((await (await fetch(backend.base + '/api/tasks')).json()).tasks, []);
});


test('the real shared page client obtains its own token and writes through localhost CGI even with an opaque Origin', async t => {
  const backend = await startServer(t, { mediaUrl: await media(t) }); const cgi = await startCgiBridge(t, backend);
  const context = vm.createContext({ Headers, fetch: (url, options) => {
    const headers = new Headers(options?.headers); headers.set('Origin', 'null');
    return fetch(new URL(url, cgi.base), { ...options, headers });
  } });
  vm.runInContext(fs.readFileSync(path.join(root, 'app/www/request-client.js'), 'utf8'), context);
  await vm.runInContext(`dydlRequestJSON('api/share?json=1', {method:'POST',headers:{'Content-Type':'application/json'},body:'{"text":"7123456789012345678"}'})`, context);
  const done = await settled(cgi.base); assert.equal(done.status, 'done', done.error);
  const write = cgi.forwarded.find(c => c.method === 'POST'); assert.equal(write.host, 'localhost'); assert.equal(write.origin, 'null'); assert.equal(write.tokenPresent, true);
});
