'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const vm = require('node:vm');
const { setTimeout: delay } = require('node:timers/promises');
const { startServer, root } = require('./helpers.cjs');
const { downloadAlbum, listSavedMedia } = require('../app/server/albums');
const { parseAwemeDetail } = require('../app/server/media');
const still = require('./fixtures/images.cjs'), motion = require('./fixtures/animated.cjs');
const id = '7123456789012345678';
const photo = url => ({ url_list: [url] });
const video = url => ({ play_addr: { width: 1920, height: 1080, url_list: [url] } });
const submit = async base => (await fetch(base + '/api/share?json=1', { method: 'POST', body: JSON.stringify({ text: id }) })).json();
async function settled(base) {
  for (let n = 0; n < 200; n++) {
    const { tasks } = await (await fetch(base + '/api/tasks')).json();
    if (['done', 'error'].includes(tasks[0]?.status)) return tasks[0];
    await delay(20);
  }
  throw new Error('Task timed out');
}
function respond(res, bytes, type = 'application/octet-stream') {
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': bytes.length }); res.end(bytes);
}
async function cdn(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => { requests.push(req.url); handler(req, res); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { base: 'http://127.0.0.1:' + server.address().port, requests };
}
const listing = async base => (await (await fetch(base + '/api/files')).json()).files;

for (const [name, serve] of [
  ['static PNG', res => respond(res, still.png, 'image/png')],
  ['invalid animation', res => respond(res, Buffer.from('GIF89a'), 'image/gif')],
  ['HTML', res => respond(res, Buffer.from('<html>unavailable</html>'), 'text/html')],
  ['empty body', res => respond(res, Buffer.alloc(0))],
  ['HTTP 403', res => { res.writeHead(403); res.end('blocked'); }],
  ['HTTP 410', res => { res.writeHead(410); res.end('expired'); }],
  ['interrupted transfer', res => { res.writeHead(200, { 'Content-Type': 'image/webp', 'Content-Length': 9999 }); res.write('partial'); setTimeout(() => res.destroy(), 10); }],
]) {
  test('optional cover ' + name + ' preserves a playable video, accurate counts, warning and deduplication', async t => {
    const source = await cdn(t, (req, res) => req.url === '/video' ? respond(res, motion.mp4, 'video/mp4') : serve(res));
    const { base, dir } = await startServer(t, { detail: { video: { ...video(source.base + '/video'), animated_cover: photo(source.base + '/cover?signature=private-test-signature') } } });
    await submit(base); const done = await settled(base);
    assert.equal(done.status, 'done', done.error); assert.equal(done.error, '');
    assert.equal(done.coverSkipped, true); assert.match(done.mediaNotice, /视频已保存.*动态封面.*跳过/);
    assert.equal(done.itemCount, 1); assert.equal(done.completed, 1); assert.equal(done.files.length, 1);
    assert.deepEqual(done.mediaItems.map(f => f.role), ['video']); assert.deepEqual(done.mediaKinds, []);
    assert.equal(done.received, motion.mp4.length); assert.equal(done.total, motion.mp4.length);
    assert.equal(done.selectedQuality.width, 1920); assert.equal(done.selectedQuality.height, 1080);
    const saved = path.join(dir, 'videos', done.files[0]); assert.deepEqual(fs.readFileSync(saved), motion.mp4);
    const r = await fetch(base + '/files/' + encodeURIComponent(done.files[0]), { headers: { Range: 'bytes=0-11' } });
    assert.equal(r.status, 206); assert.deepEqual(Buffer.from(await r.arrayBuffer()), motion.mp4.subarray(0, 12));
    const entries = await listing(base); assert.equal(entries[0].incomplete, false); assert.equal(entries[0].count, 1);
    assert.equal(entries[0].mediaNotice, done.mediaNotice);
    assert.deepEqual(fs.readdirSync(path.dirname(saved)).sort(), ['.media.json', '001.mp4']);
    assert.equal((await submit(base)).duplicate, true); assert.equal(source.requests.filter(p => p === '/video').length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'var/resolve-test.json'))).calls, 1);
    for (const text of [JSON.stringify(done), fs.readFileSync(path.join(path.dirname(saved), '.media.json'), 'utf8')]) {
      assert.equal(text.includes('private-test-signature'), false); assert.equal(text.includes(source.base), false);
    }
  });
}

test('completed fallback and its warning survive history reload, task clearing and media index recovery', async t => {
  const source = await cdn(t, (req, res) => respond(res, req.url === '/video' ? motion.mp4 : still.png));
  const detail = { video: { ...video(source.base + '/video'), dynamic_cover: photo(source.base + '/static') } };
  const first = await startServer(t, { detail }); await submit(first.base); const done = await settled(first.base); await delay(650);
  const history = JSON.parse(fs.readFileSync(path.join(first.dir, 'var/history.json')));
  assert.equal(history[0].coverSkipped, true); assert.equal(history[0].mediaNotice, done.mediaNotice); assert.equal(history[0].itemCount, 1);
  const second = await startServer(t, { history, detail });
  await fetch(second.base + '/api/settings', { method: 'POST', body: JSON.stringify({ saveDir: path.join(first.dir, 'videos') }) });
  assert.equal((await submit(second.base)).duplicate, true);
  assert.equal((await listing(second.base))[0].mediaNotice, done.mediaNotice);
  await fetch(second.base + '/api/tasks/clear', { method: 'POST' });
  assert.equal((await listing(second.base))[0].mediaNotice, done.mediaNotice, 'warning is retained by the saved media, not just task history');
  await fetch(first.base + '/files/' + encodeURIComponent(done.files[0]), { method: 'DELETE' });
  assert.deepEqual(await listing(first.base), []); assert.equal((await submit(first.base)).duplicate, false);
  assert.equal((await settled(first.base)).status, 'done');
});

test('optional cover failure never permits a broken required live-photo pair or required album image', async t => {
  for (const broken of ['photo', 'motion']) {
    const source = await cdn(t, (req, res) => {
      if (req.url === '/' + broken) return respond(res, Buffer.from('invalid media'));
      respond(res, req.url === '/motion' ? motion.mp4 : still.png);
    });
    const detail = { images: [{ ...photo(source.base + '/photo'), video: video(source.base + '/motion') }], video: { dynamic_cover: photo(source.base + '/static') } };
    const { base, dir } = await startServer(t, { detail }); await submit(base); const failed = await settled(base);
    assert.equal(failed.status, 'error'); assert.deepEqual(failed.files, []); assert.equal(failed.completed, 0);
    assert.equal(failed.selectedQuality, undefined); assert.equal(failed.mediaNotice, undefined);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'videos')), []); assert.deepEqual(await listing(base), []);
  }
});

test('complete live pair survives a failed optional cover without claiming a missing motion track is acceptable', async t => {
  const source = await cdn(t, (req, res) => respond(res, req.url === '/motion' ? motion.mp4 : still.png));
  const { base, dir } = await startServer(t, { detail: { images: [{ ...photo(source.base + '/photo'), video: video(source.base + '/motion') }], video: { dynamic_cover: photo(source.base + '/static') } } });
  await submit(base); const done = await settled(base);
  assert.equal(done.status, 'done', done.error); assert.equal(done.itemCount, 2); assert.equal(done.completed, 2);
  assert.deepEqual(done.mediaItems.map(f => f.role), ['live_image', 'live_video']); assert.deepEqual(done.mediaKinds, ['live_photo']);
  assert.match(done.mediaNotice, /配对短视频已完整保存.*封面.*跳过/);
  const entry = (await listing(base))[0]; assert.equal(entry.incomplete, false); assert.equal(entry.files[0].pair, entry.files[1].pair);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'videos', done.files[1])), motion.mp4);
  await fetch(base + '/files/' + encodeURIComponent(done.files[1]), { method: 'DELETE' });
  const incomplete = (await listing(base))[0]; assert.equal(incomplete.incomplete, true); assert.doesNotMatch(incomplete.mediaNotice, /完整保存/);
  assert.equal((await submit(base)).duplicate, false);
});

test('finalization failure removes staged video and clears selected quality, paths and success notices', async t => {
  const source = await cdn(t, (req, res) => respond(res, req.url === '/video' ? motion.mp4 : still.png));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dydl-cover-rollback-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const info = parseAwemeDetail({ video: { ...video(source.base + '/video'), dynamic_cover: photo(source.base + '/static') } }, id);
  const task = { tid: 'rollback', type: info.type, assets: info.assets, received: 0, completed: 0, files: [] };
  let observedQuality;
  await assert.rejects(downloadAlbum(task, dir, 'rollback', () => {
    observedQuality = task.selectedQuality;
    const stage = fs.readdirSync(dir).find(n => n.startsWith('.douyindl-album-'));
    // Force a real exclusive-create failure at the publication index, after
    // the video has downloaded and its selected tier was recorded.
    fs.mkdirSync(path.join(dir, stage, '.media.json'));
  }), /EEXIST/);
  assert.equal(observedQuality.width, 1920); assert.deepEqual(fs.readdirSync(dir), []);
  for (const key of ['selectedQuality', 'qualityNotice', 'downgraded', 'albumDir', 'mediaNotice', 'coverSkipped']) assert.equal(task[key], undefined, key);
  assert.equal(task.file, ''); assert.equal(task.completed, 0); assert.deepEqual(task.files, []); assert.deepEqual(task.mediaItems, []);
  assert.deepEqual(listSavedMedia(dir), []);
});

test('recovered failed or interrupted history clears obsolete saved-quality and output metadata', async t => {
  const quality = { label: '1920x1080', width: 1920, height: 1080, bitRate: 350000 };
  const history = ['error', 'downloading'].map((status, i) => ({ tid: String(i), status, selectedQuality: quality, downgraded: true, qualityNotice: '已保存', mediaNotice: '已保存', file: 'gone.mp4', files: ['gone.mp4'], completed: 1, albumDir: 'gone', error: '旧失败' }));
  const { base } = await startServer(t, { history });
  const tasks = (await (await fetch(base + '/api/tasks')).json()).tasks;
  for (const task of tasks) {
    assert.equal(task.status, 'error'); assert.equal(task.selectedQuality, undefined); assert.equal(task.qualityNotice, undefined); assert.equal(task.mediaNotice, undefined);
    assert.equal(task.downgraded, undefined); assert.equal(task.albumDir, undefined); assert.equal(task.file, ''); assert.equal(task.completed, 0); assert.deepEqual(task.files, []);
  }
});

test('task and file UI show the optional-cover warning and never show saved tiers on failed or active tasks', async () => {
  const nodes = new Map(), get = selector => { if (!nodes.has(selector)) nodes.set(selector, {}); return nodes.get(selector); };
  const quality = { label: '1920x1080', bitRate: 350000 };
  const notice = '视频已保存，动态封面不可用，已跳过。 <test>';
  const tasks = ['done', 'error', 'downloading'].map(status => ({ status, type: 'video', group: true, mediaKinds: [], title: '作品', selectedQuality: quality, mediaNotice: notice, files: ['视频_test/001.mp4'], createdAt: 0 }));
  const entry = { type: 'album', mediaType: 'video', mediaKinds: [], name: '视频_test', files: [{ type: 'video', name: '视频_test/001.mp4' }], count: 1, mediaNotice: notice };
  const html = fs.readFileSync(path.join(root, 'app/www/index.html'), 'utf8');
  const context = vm.createContext({
    $: get, document: { querySelectorAll: () => [] }, esc: s => String(s || '').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    fmtTime: () => '', fmtSize: () => '', fetch: async url => new Response(JSON.stringify(url === 'api/tasks' ? { tasks } : { files: [entry] })),
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'app/www/request-client.js'), 'utf8'), context);
  vm.runInContext(html.slice(html.indexOf('async function requestJSON'), html.indexOf('// 生成书签：')), context);
  vm.runInContext(html.slice(html.indexOf('const STATUS'), html.indexOf('let galleryFiles')), context);
  await vm.runInContext('loadTasks()', context); await delay(0);
  const rendered = get('#tasks').innerHTML;
  assert.equal((rendered.match(/已保存档位/g) || []).length, 1);
  assert.equal((rendered.match(/视频已保存/g) || []).length, 1);
  assert.match(rendered, /\[视频\]/); assert.doesNotMatch(rendered, /\[视频与动态封面\]/);
  assert.match(get('#files').innerHTML, /动态封面不可用/); assert.match(get('#files').innerHTML, /&lt;test&gt;/); assert.doesNotMatch(get('#files').innerHTML, /<test>/);
});

test('invalid required main video still fails even when a valid animated cover is available', async t => {
  const source = await cdn(t, (req, res) => respond(res, req.url === '/video' ? Buffer.from('not MP4') : motion.webp));
  const { base, dir } = await startServer(t, { detail: { video: { ...video(source.base + '/video'), dynamic_cover: photo(source.base + '/cover') } } });
  await submit(base); const failed = await settled(base);
  assert.equal(failed.status, 'error'); assert.equal(failed.selectedQuality, undefined); assert.equal(failed.mediaNotice, undefined);
  assert.deepEqual(failed.files, []); assert.deepEqual(fs.readdirSync(path.join(dir, 'videos')), []);
  assert.deepEqual(source.requests, ['/video'], 'a cover cannot substitute for the required video');
});
