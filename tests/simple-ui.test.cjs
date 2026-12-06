'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { root } = require('./helpers.cjs');
const inline = name => fs.readFileSync(path.join(root, 'app/www', name), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
const client = fs.readFileSync(path.join(root, 'app/www/request-client.js'), 'utf8');
const tick = () => new Promise(setImmediate);

async function page(overrides = {}, pathname = '/cgi/ThirdParty/DouyinDL/index.cgi/') {
  const nodes = new Map(), calls = [], redirects = [], storage = new Map();
  const get = selector => {
    if (!nodes.has(selector)) nodes.set(selector, {
      value: '', checked: selector === '#useCookie', hidden: false, dataset: {}, style: {}, handlers: {},
      addEventListener(name, fn) { this.handlers[name] = fn; }, querySelector() { return {}; },
      focus() { this.focused = true; }, select() {}, scrollIntoView() { this.scrolled = true; }, removeAttribute(name) { delete this[name]; },
    });
    return nodes.get(selector);
  };
  const defaults = {
    'api/setup': { browser: { ready: true, message: '已就绪', platform: 'linux', arch: 'x64' }, shortcutAvailable: true },
    'api/settings': { saveDir: '/videos', defaultDir: '/videos' }, 'api/tasks': { tasks: [], saveDir: '/videos' },
    'api/request-token': { token: '1'.repeat(64) }, 'api/files': { files: [] }, 'api/cookie': { state: 'none', canManage: true },
  };
  const context = vm.createContext({
    URL, URLSearchParams, Headers, location: { href: 'http://nas:5666' + pathname, pathname, search: '', origin: 'http://nas:5666', assign: url => redirects.push(url) },
    document: { querySelector: get, querySelectorAll: () => [] },
    sessionStorage: { setItem: (k, v) => storage.set(k, v) },
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (overrides[url]) return overrides[url](options);
      if (url === 'static/bookmarklet.js') return new Response('function douyinToNas() {}');
      assert.ok(url in defaults, 'Unexpected request: ' + url);
      return json(defaults[url]);
    },
    setTimeout() {}, setInterval() {}, confirm: () => true,
  });
  vm.runInContext(client, context);
  vm.runInContext(inline('index.html'), context);
  await tick();
  return { get, calls, redirects, context, overrides };
}

for (const [name, response, expected] of [
  ['403 error-only JSON', () => json({ error: '不接受跨站修改请求', code: 'CROSS_SITE' }, 403), /不接受跨站修改请求/],
  ['HTML returned by CGI with HTTP 200', () => new Response('<html>fnOS login page</html>'), /接口未返回有效数据.*HTTP 200/],
  ['non-JSON proxy failure', () => new Response('bad gateway', { status: 502 }), /接口未返回有效数据.*HTTP 502/],
  ['network disconnect', () => { throw new Error('Load failed'); }, /Load failed/],
]) {
  test('paste download visibly reports ' + name + ' and restores the button', async () => {
    const p = await page({ 'api/share?json=1': response });
    p.get('#shareText').value = '抖音作品链接';
    await p.get('#shareBtn').onclick();
    assert.match(p.get('#shareMsg').textContent, expected);
    assert.equal(p.get('#shareMsg').className, 'msg-err');
    assert.equal(p.get('#shareBtn').disabled, false);
    assert.equal(p.get('#shareBtn').textContent, '下载');
    assert.equal(p.get('#shareText').value, '抖音作品链接');
    assert.doesNotMatch(p.get('#shareMsg').textContent, /<html>|fnOS login page/);
  });
}

test('empty input has a visible instruction without making a POST', async () => {
  const p = await page(); await p.get('#shareBtn').onclick();
  assert.match(p.get('#shareMsg').textContent, /请先粘贴/);
  assert.equal(p.get('#shareText').focused, true);
  assert.ok(p.calls.every(c => c.options?.method !== 'POST'));
});

test('CGI paste submission keeps a relative endpoint, Cookie choice and busy feedback without application login', async () => {
  let finish;
  const p = await page({ 'api/share?json=1': () => new Promise(resolve => { finish = resolve; }) });
  p.get('#shareText').value = '  分享作品  '; p.get('#useCookie').checked = false;
  const pending = p.get('#shareBtn').onclick();
  await tick();
  assert.equal(p.get('#shareBtn').disabled, true); assert.equal(p.get('#shareBtn').textContent, '解析中…');
  const c = p.calls.find(c => c.url === 'api/share?json=1');
  assert.deepEqual(JSON.parse(c.options.body), { text: '分享作品', useCookie: false });
  assert.equal(c.options.headers.get('Content-Type'), 'application/json');
  assert.equal(c.options.headers.get('X-Dydl-Request-Token'), '1'.repeat(64));
  assert.equal(new URL(c.url, 'http://nas:5666/cgi/ThirdParty/DouyinDL/index.cgi/').pathname, '/cgi/ThirdParty/DouyinDL/index.cgi/api/share');
  finish(json({ ok: true, task: { title: '作品' } })); await pending;
  assert.match(p.get('#shareMsg').textContent, /已加入下载队列/); assert.equal(p.get('#shareText').value, '');
  assert.equal(p.get('#shareBtn').disabled, false);
  assert.equal(p.get('#shortcutAddress').value, 'http://nas:5666/cgi/ThirdParty/DouyinDL/index.cgi/add?text=');
});

test('failed data loaders display errors instead of silently leaving empty lists or enabled Cookie management', async () => {
  const fail = () => json({ error: '服务暂不可用' }, 503);
  const p = await page(Object.fromEntries(['api/tasks', 'api/files', 'api/settings', 'api/cookie', 'api/setup'].map(url => [url, fail])));
  assert.match(p.get('#taskMsg').textContent, /服务暂不可用/); assert.equal(p.get('#taskMsg').hidden, false);
  assert.match(p.get('#files').innerHTML, /读取文件失败.*服务暂不可用/);
  assert.match(p.get('#saveDirMsg').textContent, /服务暂不可用/);
  assert.match(p.get('#cookieState').textContent, /服务暂不可用/);
  assert.equal(p.get('#importCookie').disabled, true); assert.equal(p.get('#deleteCookie').disabled, true);
  assert.equal(p.get('#browserNotice').hidden, false); assert.match(p.get('#browserMessage').textContent, /服务暂不可用/);
});

test('collapsed folder entry can be opened from the download card; CGI permission redirects still work', async () => {
  const p = await page();
  p.get('#changeDir').onclick(); assert.equal(p.get('#settings').open, true); assert.equal(p.get('#settings').scrolled, true);
  p.overrides['api/settings'] = () => json({ error: '没有权限', code: 'no_permission' }, 403);
  p.get('#saveDirInput').value = '/vol1/example'; await p.get('#saveDirBtn').onclick();
  const redirect = new URL(p.redirects[0]);
  assert.equal(redirect.pathname, '/app-auth/authorize-shared-file'); assert.equal(redirect.searchParams.get('path'), '/vol1/example');
  assert.equal(redirect.searchParams.get('redirectUri'), 'http://nas:5666/cgi/ThirdParty/DouyinDL/index.cgi/');
});

test('Cookie and GIF controls still submit through their existing APIs and show errors', async () => {
  const p = await page({ 'api/gif': () => json({ error: '不是 GIF' }, 400) });
  p.get('#gifUrl').value = 'https://p.douyinpic.com/emoji'; await p.get('#gifDownload').onclick();
  assert.match(p.get('#gifMsg').textContent, /不是 GIF/); assert.equal(p.get('#gifDownload').disabled, false);
  p.overrides['api/cookie'] = () => json({ error: '请通过 HTTPS 导入' }, 403);
  p.get('#cookieInput').value = 'test-only-cookie'; await p.get('#importCookie').onclick();
  assert.equal(p.get('#cookieInput').value, ''); assert.match(p.get('#cookieState').textContent, /HTTPS/);
  const c = p.calls.find(c => c.options?.body?.includes('test-only-cookie'));
  assert.equal(c.url, 'api/cookie'); assert.deepEqual(JSON.parse(c.options.body), { cookie: 'test-only-cookie' });
  await p.get('#deleteCookie').onclick(); assert.match(p.get('#cookieState').textContent, /删除失败/);
});

for (const [name, response, expected] of [
  ['error-only JSON', () => json({ error: '跨站修改被拒绝' }, 403), /跨站修改被拒绝/],
  ['CGI HTML', () => new Response('<html>NAS login</html>'), /接口未返回有效数据/],
]) {
  test('iPhone receiving page shows ' + name + ' without closing the failed page', async () => {
    const nodes = new Map(); const get = id => { if (!nodes.has(id)) nodes.set(id, {}); return nodes.get(id); };
    await vm.runInNewContext(client + '\n' + inline('add.html'), {
      URLSearchParams, Headers, location: { search: '?text=example', pathname: '/add' }, history: { replaceState() {} },
      document: { getElementById: get }, window: { opener: {}, close() { assert.fail('must not close'); } },
      fetch: async url => url === 'api/request-token' ? json({ token: '1'.repeat(64) }) : response(), setTimeout() { assert.fail('must not schedule close'); },
    });
    assert.match(get('status').textContent, expected); assert.equal(get('status').className, 'status err');
  });
}


test('media validation failures remain visible in the nearby task list with escaped error text', async () => {
  const p = await page({ 'api/tasks': () => json({ saveDir: '/videos', tasks: [{ title: '作品', status: 'error', error: '动态封面返回了静态图，拒绝用静态图代替；未保留不完整媒体组 <test>', createdAt: Date.now() }] }) });
  assert.match(p.get('#tasks').innerHTML, /class="msg-err task-error"/);
  assert.match(p.get('#tasks').innerHTML, /动态封面返回了静态图/);
  assert.match(p.get('#tasks').innerHTML, /&lt;test&gt;/);
  assert.doesNotMatch(p.get('#tasks').innerHTML, /<test>/);
});
