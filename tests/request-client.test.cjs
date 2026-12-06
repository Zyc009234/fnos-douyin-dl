'use strict';
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { root } = require('./helpers.cjs');
const source = fs.readFileSync(path.join(root, 'app/www/request-client.js'), 'utf8');
const value = 'a'.repeat(64), fresh = 'b'.repeat(64);
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
function client(handler) {
  const calls = [];
  const context = vm.createContext({ Headers, fetch: async (url, options) => { calls.push({ url, options }); return handler(url, options); } });
  vm.runInContext(source, context);
  return { send: vm.runInContext('dydlRequestJSON', context), calls };
}

test('all POST/DELETE requests automatically get one cached token; read requests stay anonymous and URLs and bodies stay unchanged', async () => {
  const c = client(url => json(url === 'api/request-token' ? { token: value } : { ok: true }));
  await c.send('api/tasks');
  for (const [method, url, body] of [['POST', 'api/share?json=1', '{"text":"作品"}'], ['POST', 'api/settings', '{}'], ['POST', 'api/cookie', '{}'], ['DELETE', 'api/cookie'], ['POST', 'api/gif', '{}'], ['DELETE', 'files/test.mp4'], ['DELETE', 'api/albums/test'], ['POST', 'api/tasks/clear']]) {
    await c.send(url, { method, headers: { 'Content-Type': 'application/json' }, body });
    const call = c.calls.at(-1);
    assert.equal(call.url, url); assert.equal(call.options.body, body); assert.equal(call.options.mode, 'same-origin');
    assert.equal(call.options.headers.get('X-Dydl-Request-Token'), value); assert.equal(call.options.headers.get('Authorization'), null);
  }
  assert.equal(c.calls.filter(c => c.url === 'api/request-token').length, 1);
  assert.equal(c.calls[0].options.headers, undefined); assert.equal(c.calls[1].options.cache, 'no-store');
  assert.ok(c.calls.every(c => !c.url.includes(value) && !(c.options.body || '').includes(value)));
});

test('a server restart rejection refreshes the token and retries exactly once with the same body', async () => {
  let fetched = 0, writes = 0;
  const c = client(url => url === 'api/request-token' ? json({ token: fetched++ ? fresh : value }) : ++writes === 1 ? json({ code: 'CGI_TOKEN_INVALID', error: 'retry' }, 403) : json({ ok: true }));
  await c.send('api/share?json=1', { method: 'POST', body: '{"text":"作品"}' });
  assert.deepEqual(c.calls.map(c => c.url), ['api/request-token', 'api/share?json=1', 'api/request-token', 'api/share?json=1']);
  assert.equal(c.calls[1].options.headers.get('X-Dydl-Request-Token'), value); assert.equal(c.calls[3].options.headers.get('X-Dydl-Request-Token'), fresh);
  assert.equal(c.calls[1].options.body, c.calls[3].options.body);
});

test('concurrent writes coalesce initial token retrieval and stale-token refresh', async () => {
  let fetched = 0;
  const c = client((url, options) => {
    if (url === 'api/request-token') return json({ token: fetched++ ? fresh : value });
    return options.headers.get('X-Dydl-Request-Token') === value ? json({ code: 'CGI_TOKEN_INVALID' }, 403) : json({ ok: true });
  });
  await Promise.all([c.send('api/tasks/clear', { method: 'POST' }), c.send('api/settings', { method: 'POST' })]);
  assert.equal(fetched, 2); assert.equal(c.calls.filter(c => c.url !== 'api/request-token').length, 4);
});

for (const [name, fail, expected] of [
  ['cross-site rejection', () => json({ code: 'CROSS_SITE', error: '不接受跨站修改请求' }, 403), /跨站/],
  ['business failure', () => json({ error: '保存失败' }, 500), /保存失败/],
  ['network failure', () => { throw new Error('Load failed'); }, /Load failed/],
  ['CGI HTML', () => new Response('<html>NAS session page</html>'), /接口未返回有效数据/],
]) {
  test(name + ' is visible and never replays a potentially executed mutation', async () => {
    const c = client(url => url === 'api/request-token' ? json({ token: value }) : fail());
    await assert.rejects(c.send('api/share?json=1', { method: 'POST' }), expected);
    assert.equal(c.calls.length, 2);
  });
}

test('repeated token rejection stops after one refresh', async () => {
  const c = client(url => json(url === 'api/request-token' ? { token: value } : { code: 'CGI_TOKEN_INVALID', error: '校验失败' }, url === 'api/request-token' ? 200 : 403));
  await assert.rejects(c.send('api/tasks/clear', { method: 'POST' }), /校验失败/); assert.equal(c.calls.length, 4);
});

for (const data of [null, {}, { token: 'invalid' }]) {
  test('invalid token payload ' + JSON.stringify(data) + ' causes no mutation and does not poison later retries', async () => {
    let first = true;
    const c = client(url => { if (url !== 'api/request-token') return json({ ok: true }); const body = first ? data : { token: value }; first = false; return json(body); });
    await assert.rejects(c.send('api/tasks/clear', { method: 'POST' }), /数据格式|校验信息/);
    assert.equal(c.calls.length, 1);
    await c.send('api/tasks/clear', { method: 'POST' }); assert.equal(c.calls.length, 3);
  });
}

test('iPhone and legacy bookmark receiving page gets the token after removing the URL, with no login or re-signed shortcut', async () => {
  const nodes = new Map(), calls = [], get = id => { if (!nodes.has(id)) nodes.set(id, {}); return nodes.get(id); };
  const info = { url: 'https://v.douyinvod.com/public-video', id: '7123456789012345678' };
  const html = fs.readFileSync(path.join(root, 'app/www/add.html'), 'utf8');
  const inline = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  await vm.runInNewContext(source + '\n' + inline, {
    Headers, URLSearchParams, location: { pathname: '/cgi/ThirdParty/DouyinDL/index.cgi/add', search: '?' + new URLSearchParams(info) },
    history: { replaceState() { calls.push({ url: 'clear-url' }); } }, document: { getElementById: get }, window: { opener: null },
    fetch: async (url, options) => { calls.push({ url, options }); return json(url === 'api/request-token' ? { token: value } : { task: { title: '作品' } }); },
  });
  assert.deepEqual(calls.map(c => c.url), ['clear-url', 'api/request-token', 'api/download']);
  assert.equal(JSON.parse(calls[2].options.body).url, info.url); assert.equal(calls[2].options.headers.get('X-Dydl-Request-Token'), value);
  assert.equal(get('status').textContent, '已加入下载队列 ✓');
});
