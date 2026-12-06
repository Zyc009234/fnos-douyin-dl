'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { fetch, startServer } = require('./helpers.cjs');
const images = require('./fixtures/images.cjs');
const id = '7123456789012345678';

async function cdn(t, handle) {
  const requests = []; let active = 0, maxActive = 0;
  const server = http.createServer((req, res) => {
    requests.push(req.url); active++; maxActive = Math.max(active, maxActive);
    res.once('finish', () => active--);
    handle(req, res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  return { base: `http://127.0.0.1:${server.address().port}`, requests, get maxActive() { return maxActive; } };
}
function detail(urls) { return { aweme_id: id, aweme_type: 68, desc: '图集标题', author: { nickname: '测试作者' }, images: urls.map(u => ({ url_list: Array.isArray(u) ? u : [u] })) }; }
async function submit(base) {
  const res = await fetch(base + '/api/share?json=1', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'https://www.douyin.com/note/' + id }) });
  return { res, body: await res.json() };
}
async function task(base, predicate = t => ['done', 'error'].includes(t.status)) {
  for (let i = 0; i < 150; i++) {
    const { tasks } = await (await fetch(base + '/api/tasks')).json();
    if (tasks[0] && predicate(tasks[0])) return tasks[0];
    await delay(20);
  }
  throw new Error('Task state timed out');
}
const listed = async base => (await (await fetch(base + '/api/files')).json()).files;
const media = (base, file) => base + '/files/' + encodeURIComponent(file);

// Real tiny images and local HTTP; only the external Douyin response is mocked.
test('album downloads sequentially, keeps every picture and serves actual formats with video-compatible paths', async t => {
  const formats = ['png', 'jpg', 'webp'];
  const source = await cdn(t, (req, res) => {
    const i = Number(req.url.slice(1)), ext = formats[i - 1];
    res.writeHead(200, { 'Content-Type': i === 2 ? 'application/octet-stream' : 'image/' + ext, 'Content-Length': images[ext].length });
    setTimeout(() => res.end(images[ext]), i === 1 ? 30 : 0);
  });
  const { base, dir } = await startServer(t, { detail: detail(formats.map((_, i) => source.base + '/' + (i + 1))) });
  const { res, body } = await submit(base); assert.equal(res.status, 200); assert.equal(body.task.type, 'album');
  assert.equal('images' in body.task, false); assert.equal('videoUrl' in body.task, false);
  const done = await task(base); assert.equal(done.status, 'done', done.error); assert.equal(done.itemCount, 3); assert.equal(done.completed, 3);
  assert.deepEqual(source.requests, ['/1', '/2', '/3']); assert.equal(source.maxActive, 1);
  assert.deepEqual(done.files.map(f => path.basename(f)), ['001.png', '002.jpg', '003.webp']);
  assert.equal(done.received, Object.values(images).reduce((n, b) => n + b.length, 0));
  assert.equal(done.total, done.received); assert.equal(done.file, '');
  for (let i = 0; i < formats.length; i++) {
    const bytes = images[formats[i]], saved = path.join(dir, 'videos', done.files[i]);
    assert.deepEqual(fs.readFileSync(saved), bytes);
    const r = await fetch(media(base, done.files[i])); assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), formats[i] === 'jpg' ? 'image/jpeg' : 'image/' + formats[i]);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes);
  }
  const entries = await listed(base); assert.equal(entries.length, 1); assert.equal(entries[0].type, 'album'); assert.equal(entries[0].count, 3);
  assert.deepEqual(entries[0].files.map(f => f.name), done.files);
  const range = await fetch(media(base, done.files[0]), { headers: { Range: 'bytes=0-3' } });
  assert.equal(range.status, 206); assert.deepEqual(Buffer.from(await range.arrayBuffer()), images.png.subarray(0, 4));
  assert.equal((await submit(base)).body.duplicate, true);
});

test('active album reports picture progress but exposes no partially saved group or signed CDN addresses', async t => {
  let release;
  const source = await cdn(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    if (req.url === '/2') release = () => res.end(images.png); else res.end(images.png);
  });
  const { base } = await startServer(t, { detail: detail([source.base + '/1', source.base + '/2']) });
  await submit(base);
  const progress = await task(base, t => t.completed === 1 && typeof release === 'function');
  assert.equal(progress.status, 'downloading'); assert.deepEqual(progress.files, []);
  assert.equal('images' in progress, false); assert.equal('outputDir' in progress, false);
  assert.deepEqual(await listed(base), []); assert.equal((await submit(base)).body.duplicate, true);
  assert.equal(typeof release, 'function'); release(); assert.equal((await task(base)).status, 'done');
});

test('HTTP and truncated-image fallback preserves image order and resets failed-attempt bytes', async t => {
  const source = await cdn(t, (req, res) => {
    if (req.url === '/gone') { res.writeHead(403); res.end('expired'); }
    else { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(req.url === '/truncated' ? images.png.subarray(0, 38) : images.png); }
  });
  const { base } = await startServer(t, { detail: detail([[source.base + '/gone', source.base + '/truncated', source.base + '/valid']]) });
  await submit(base); const done = await task(base);
  assert.equal(done.status, 'done', done.error); assert.equal(done.received, images.png.length);
  assert.deepEqual(source.requests, ['/gone', '/truncated', '/valid']);
});

test('failed middle image removes the entire temporary group and never requests a later image', async t => {
  const source = await cdn(t, (req, res) => { res.writeHead(req.url === '/2' ? 404 : 200, { 'Content-Type': 'image/png' }); res.end(images.png); });
  const { base, dir } = await startServer(t, { detail: detail([1, 2, 3].map(i => source.base + '/' + i)) });
  await submit(base); const failed = await task(base);
  assert.equal(failed.status, 'error'); assert.match(failed.error, /第 2\/3 张/); assert.match(failed.error, /未保留不完整/);
  assert.deepEqual(failed.files, []); assert.equal(failed.completed, 0);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'videos')), []); assert.deepEqual(await listed(base), []);
  assert.deepEqual(source.requests, ['/1', '/2']);
});

test('HTML disguised as an image is refused and a failed album can be resubmitted', async t => {
  let valid = false;
  const source = await cdn(t, (req, res) => { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(valid ? images.png : '<html>login</html>'); });
  const { base } = await startServer(t, { detail: detail([source.base + '/1']) });
  await submit(base); assert.equal((await task(base)).status, 'error'); assert.deepEqual(await listed(base), []);
  valid = true; assert.equal((await submit(base)).body.duplicate, false); assert.equal((await task(base)).status, 'done');
});

test('malformed GIF cannot be silently replaced by a static poster from another URL', async t => {
  const source = await cdn(t, (req, res) => { res.writeHead(200, { 'Content-Type': req.url === '/gif' ? 'image/gif' : 'image/png' }); res.end(req.url === '/gif' ? 'GIF89a' : images.png); });
  const { base, dir } = await startServer(t, { detail: detail([[source.base + '/gif', source.base + '/poster']]) });
  await submit(base); const failed = await task(base);
  assert.equal(failed.status, 'error'); assert.match(failed.error, /GIF/);
  assert.deepEqual(source.requests, ['/gif', '/poster']); assert.deepEqual(fs.readdirSync(path.join(dir, 'videos')), []);
});

test('preexisting directory is not overwritten; delete album keeps unrelated files and allows redownload', async t => {
  const source = await cdn(t, (req, res) => { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(images.png); });
  const { base, dir } = await startServer(t, { detail: detail([source.base + '/1']) });
  const old = path.join(dir, 'videos', '图集_测试作者_图集标题_' + id);
  fs.mkdirSync(old); fs.writeFileSync(path.join(old, 'keep.txt'), 'existing data');
  await submit(base); const done = await task(base); assert.match(done.albumDir, /\(2\)$/);
  assert.equal(fs.readFileSync(path.join(old, 'keep.txt'), 'utf8'), 'existing data');
  const album = path.join(dir, 'videos', done.albumDir); fs.writeFileSync(path.join(album, 'my-notes.txt'), 'do not delete');
  const del = await fetch(base + '/api/albums/' + encodeURIComponent(done.albumDir), { method: 'DELETE' });
  assert.equal(del.status, 200); assert.match((await del.json()).message, /保留/);
  assert.deepEqual(fs.readdirSync(album).filter(n=>!n.startsWith('.')), ['my-notes.txt']);
  assert.equal((await submit(base)).body.duplicate, false); assert.equal((await task(base)).status, 'done');
});

test('individual image deletion leaves other pictures intact and permits a fresh complete download', async t => {
  const source = await cdn(t, (req, res) => { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(images.png); });
  const { base } = await startServer(t, { detail: detail([source.base + '/1', source.base + '/2']) });
  await submit(base); const done = await task(base);
  assert.equal((await fetch(media(base, done.files[0]), { method: 'DELETE' })).status, 200);
  assert.equal((await fetch(media(base, done.files[1]))).status, 200);
  assert.equal((await listed(base))[0].count, 1);
  assert.equal((await submit(base)).body.duplicate, false); assert.equal((await task(base)).files.length, 2);
});

test('new image routes reject traversal and file/directory symlinks without touching outside data', async t => {
  const { base, dir } = await startServer(t);
  const root = path.join(dir, 'videos'), outside = path.join(dir, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'private.png'), images.png);
  fs.symlinkSync(path.join(outside, 'private.png'), path.join(root, 'leak.jpg'));
  fs.symlinkSync(outside, path.join(root, '图集_link'));
  fs.mkdirSync(path.join(root, '图集_valid'));
  fs.symlinkSync(path.join(outside, 'private.png'), path.join(root, '图集_valid', '001.png'));
  for (const name of ['../outside/private.png', '图集_link/private.png', '图集_valid/001.png', 'leak.jpg', '图集_valid/../../outside/private.png', '图集_valid\\001.png', 'fake.svg']) {
    assert.equal((await fetch(media(base, name))).status, 400, name);
  }
  for (const name of ['图集_link', '../outside']) assert.equal((await fetch(base + '/api/albums/' + encodeURIComponent(name), { method: 'DELETE' })).status, 400);
  assert.deepEqual(await listed(base), []); assert.deepEqual(fs.readFileSync(path.join(outside, 'private.png')), images.png);
});

test('changing save directory during a group keeps the group together in the captured original location', async t => {
  let release;
  const source = await cdn(t, (req, res) => { res.writeHead(200, { 'Content-Type': 'image/png' }); if (req.url === '/2') release = () => res.end(images.png); else res.end(images.png); });
  const { base, dir } = await startServer(t, { detail: detail([source.base + '/1', source.base + '/2']) });
  await submit(base); await task(base, t => t.completed === 1 && typeof release === 'function');
  const next = path.join(dir, 'new-output');
  const setting = await fetch(base + '/api/settings', { method: 'POST', body: JSON.stringify({ saveDir: next }) }); assert.equal(setting.status, 200);
  release(); const done = await task(base); assert.equal(done.status, 'done');
  for (const name of done.files) assert.equal(fs.existsSync(path.join(dir, 'videos', name)), true);
  assert.deepEqual(fs.readdirSync(next), []);
});

test('older MP4 history and files remain readable and use the video response MIME and Range behavior', async t => {
  const old = { tid: 'old', awemeId: id, title: '旧视频', status: 'done', file: 'old.mp4', createdAt: 1 };
  const { base, dir } = await startServer(t, { history: [old] });
  fs.writeFileSync(path.join(dir, 'videos', 'old.mp4'), 'old-video');
  const files = await listed(base); assert.equal(files[0].type, 'video'); assert.equal(files[0].name, 'old.mp4');
  const response = await fetch(media(base, 'old.mp4'), { headers: { Range: 'bytes=0-2' } });
  assert.equal(response.status, 206); assert.equal(response.headers.get('content-type'), 'video/mp4'); assert.equal(await response.text(), 'old');
  assert.equal((await submit(base)).body.duplicate, true);
});
