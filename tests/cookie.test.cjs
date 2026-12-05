'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { parseCookies, createCookieStore } = require('../app/server/cookie-store');
const { configureBrowser, detailResult } = require('../app/server/resolve');
const { fetch, startServer } = require('./helpers.cjs');
const secret = 'fake-cookie-sentinel-DO-NOT-EXPOSE';
function temp(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dydl-cookie-')); t.after(() => fs.rmSync(dir, { force: true, recursive: true })); return dir; }
const cookieBody = value => JSON.stringify({ cookie: 'sessionid=' + value });

test('Cookie parser accepts header and Chrome JSON, confines cookies to Douyin and never echoes rejected content', () => {
  const cookies = parseCookies('Cookie: sessionid=' + secret + '; ttwid=abc=xyz');
  assert.equal(cookies.length, 2); assert.equal(cookies[0].secure, true); assert.equal(cookies[0].domain, '.douyin.com');
  assert.equal(parseCookies(JSON.stringify([{ name: 'sessionid', value: secret, domain: 'www.douyin.com', expirationDate: Date.now() / 1000 + 3600 }])).length, 1);
  for (const raw of [secret, 'sessionid=', 'sessionid=a\r\nx=1', 'sessionid=' + 'a'.repeat(33000), JSON.stringify([{ name: 'sessionid', value: secret, domain: 'douyin.com.evil.test' }]), JSON.stringify([{ name: 'sessionid', value: secret, domain: '..douyin.com' }]), JSON.stringify([{ name: 'sessionid', value: secret, domain: 'douyin.com', path: '/\n' }])]) {
    assert.throws(() => parseCookies(raw), e => !e.message.includes(secret));
  }
});

test('expiry, encrypted persistence, restart, restrictive permissions, replacement and clear', t => {
  const dir = temp(t), store = createCookieStore(dir);
  store.import('sessionid=' + secret);
  assert.equal(store.status().state, 'unverified'); assert.equal(store.status().hasLoginCookie, true);
  assert.equal(JSON.stringify(store.status()).includes(secret), false);
  for (const name of fs.readdirSync(dir)) { assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600); assert.equal(fs.readFileSync(path.join(dir, name)).includes(Buffer.from(secret)), false); }
  const restored = createCookieStore(dir); assert.equal(restored.snapshot().cookies[0].value, secret);
  assert.throws(() => restored.import(JSON.stringify([{ name: 'sessionid', value: 'expired', expirationDate: 1 }])), { code: 'COOKIE_EXPIRED' });
  assert.equal(restored.snapshot().cookies[0].value, secret, 'bad replacement preserves current login');
  const old = restored.snapshot(); restored.import('sessionid=replaced'); restored.record(old.revision, 'needs_login');
  assert.equal(restored.status().state, 'unverified', 'stale browser cannot invalidate new Cookie');
  const current = restored.snapshot(); restored.record(current.revision, 'needs_login');
  assert.throws(() => restored.snapshot(), { code: 'COOKIE_EXPIRED' });
  assert.equal(createCookieStore(dir).status().state, 'needs_login');
  restored.clear(); assert.equal(restored.status().configured, false); assert.equal(fs.existsSync(path.join(dir, 'cookies.enc.json')), false);
});

test('Cookie becomes expired during runtime and corruption fails closed without exposing stored content', t => {
  const dir = temp(t), store = createCookieStore(dir), now = Date.now;
  const expiry = now() + 2000;
  store.import(JSON.stringify([{ name: 'sessionid', value: secret, expires: expiry / 1000 }]));
  try { Date.now = () => expiry + 1; assert.equal(store.status().state, 'expired'); assert.throws(() => store.snapshot(), { code: 'COOKIE_EXPIRED' }); }
  finally { Date.now = now; }
  fs.writeFileSync(path.join(dir, 'cookies.enc.json'), secret);
  const bad = createCookieStore(dir); assert.equal(bad.status().state, 'unreadable'); assert.throws(() => bad.snapshot(), { code: 'COOKIE_EXPIRED' });
});

test('browser receives validated cookies before navigation, never in navigation URL or UA arguments', async () => {
  const calls = [];
  await configureBrowser(async (method, params) => { calls.push({ method, params }); }, parseCookies('sessionid=' + secret), 'test-UA', {}, '7123456789012345678');
  const injection = calls.findIndex(c => c.method === 'Network.setCookies'), navigation = calls.findIndex(c => c.method === 'Page.navigate');
  assert.ok(injection > 0 && injection < navigation); assert.equal(calls[injection].params.cookies[0].value, secret);
  assert.equal(JSON.stringify(calls.filter((c,i) => i !== injection)).includes(secret), false);
  await assert.rejects(configureBrowser(async () => {}, [{ name: 'sessionid', value: secret, domain: 'evil.test' }], '', {}, '1'), { code: 'COOKIE_DOMAIN' });
  await assert.rejects(configureBrowser(async method => { if (method === 'Network.setCookies') throw new Error('simulated CDP failure'); }, parseCookies('sessionid=x'), '', {}, '1'));
});

test('login failures and risk-control failures have distinct safe errors; never echo remote messages', () => {
  for (const j of [{ filter_detail: { detail_msg: '请登录 ' + secret } }, { status_msg: 'login required ' + secret }]) assert.throws(() => detailResult(j, '1'), e => e.code === 'LOGIN_REQUIRED' && !e.message.includes(secret));
  assert.throws(() => detailResult({}, '1', 401), { code: 'LOGIN_REQUIRED' });
  assert.throws(() => detailResult({ status_msg: '验证码 ' + secret }, '1', 403), e => e.code === 'DOUYIN_BLOCKED' && !e.message.includes(secret));
  assert.throws(() => detailResult({ status_msg: secret }, '1'), e => e.code === 'DETAIL_UNAVAILABLE' && !e.message.includes(secret));
});

test('Cookie API returns metadata only; resolver receives cookies; clear removes persisted data; tasks/history/logs exclude secrets', async t => {
  const { base, dir, child } = await startServer(t, { mediaUrl: 'http://127.0.0.1:1/no-file' });
  let logs = ''; child.stdout.on('data', b => { logs += b; }); child.stderr.on('data', b => { logs += b; });
  const imported = await fetch(base + '/api/cookie', { method: 'POST', body: cookieBody(secret) });
  assert.equal(imported.status, 200); assert.equal((await imported.text()).includes(secret), false);
  const res = await fetch(base + '/api/share?json=1', { method: 'POST', body: JSON.stringify({ text: '7123456789012345678' }) }); assert.equal(res.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'var/resolve-test.json'))).cookieCount, 1);
  await delay(750);
  for (const endpoint of ['/api/cookie', '/api/tasks']) assert.equal((await (await fetch(base + endpoint)).text()).includes(secret), false);
  assert.equal(fs.readFileSync(path.join(dir, 'var/history.json'), 'utf8').includes(secret), false); assert.equal(logs.includes(secret), false);
  assert.equal((await (await fetch(base + '/api/cookie')).json()).state, 'used_unverified');
  assert.equal((await fetch(base + '/api/cookie?cookie=' + secret, { method: 'POST' })).status, 400);
  assert.equal((await fetch(base + '/api/cookie', { method: 'DELETE' })).status, 200);
  assert.equal(fs.existsSync(path.join(dir, 'var/cookies.enc.json')), false);
});

test('explicit login-required response blocks further Cookie use until reimport; anonymous option remains possible', async t => {
  const { base, dir } = await startServer(t, { resolveError: 'LOGIN_REQUIRED' });
  await fetch(base + '/api/cookie', { method: 'POST', body: cookieBody(secret) });
  const submit = (id, useCookie) => fetch(base + '/api/share?json=1', { method: 'POST', body: JSON.stringify({ text: id, useCookie }) });
  assert.equal((await submit('7123456789012345678', true)).status, 400);
  assert.equal((await (await fetch(base + '/api/cookie')).json()).state, 'needs_login');
  assert.match((await (await submit('7123456789012345679', true)).json()).error, /重新登录/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'var/resolve-test.json'))).calls, 1, 'does not retry with expired saved login');
  await submit('7123456789012345680', false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'var/resolve-test.json'))).cookieCount, 0);
  assert.equal((await (await fetch(base + '/api/cookie')).json()).state, 'needs_login');
  await fetch(base + '/api/cookie', { method: 'POST', body: cookieBody('new-login') });
  assert.equal((await (await fetch(base + '/api/cookie')).json()).state, 'unverified');
});

test('Douyin blocking does not falsely mark saved Cookie expired', async t => {
  const { base } = await startServer(t, { resolveError: 'DOUYIN_BLOCKED' });
  await fetch(base + '/api/cookie', { method: 'POST', body: cookieBody(secret) });
  await fetch(base + '/api/share?json=1', { method: 'POST', body: JSON.stringify({ text: '7123456789012345678' }) });
  assert.equal((await (await fetch(base + '/api/cookie')).json()).state, 'unverified');
});
