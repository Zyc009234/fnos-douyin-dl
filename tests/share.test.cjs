'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { fetch, startServer } = require('./helpers.cjs');
const id = '7123456789012345678';

async function mediaServer(t) {
  const content = Buffer.from('test-media-stream');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': content.length }); res.end(content);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  return { url: `http://127.0.0.1:${server.address().port}/video.mp4`, content };
}
async function waitForDone(base) {
  for (let i = 0; i < 100; i++) {
    const { tasks } = await (await fetch(base + '/api/tasks')).json();
    if (tasks[0]?.status === 'error') throw new Error(tasks[0].error);
    if (tasks[0]?.status === 'done') return tasks[0];
    await delay(25);
  }
  throw new Error('Download did not finish');
}

test('paste-first share API parses real ID and passes through queue to the saved file; duplicates stay one task', async (t) => {
  const media = await mediaServer(t);
  const { base, dir } = await startServer(t, { mediaUrl: media.url });
  const text = `分享文案 & 标题\nhttps://www.douyin.com/video/${id}?foo=1&bar=2`;
  const submit = () => fetch(base + '/api/share?json=1', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  const res = await submit(); assert.equal(res.status, 200);
  const body = await res.json(); assert.equal(body.ok, true); assert.equal(body.task.awemeId, id);
  const done = await waitForDone(base);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'videos', done.file)), media.content);
  assert.equal((await (await submit()).json()).duplicate, true);
  assert.equal((await (await fetch(base + '/api/tasks')).json()).tasks.length, 1);
  assert.equal(fs.readdirSync(path.join(dir, 'videos')).length, 1);
});

test('legacy bookmark direct-download and legacy shortcut plain-text POST remain usable', async (t) => {
  const media = await mediaServer(t);
  const { base } = await startServer(t, { mediaUrl: media.url });
  const legacy = await fetch(base + '/api/download', { method: 'POST', body: JSON.stringify({ id, url: media.url, title: '旧书签' }) });
  assert.equal(legacy.status, 200);
  await waitForDone(base);
  const res = await fetch(base + '/api/share', { method: 'POST', body: `https://www.douyin.com/video/${id}` });
  assert.equal(res.status, 200); assert.match(await res.text(), /已经在下载列表/);
});

test('invalid or empty pasted content gives a readable error without creating download tasks', async (t) => {
  const { base } = await startServer(t);
  for (const text of ['', '没有链接', 'https://example.com/not-douyin']) {
    const res = await fetch(base + '/api/share?json=1', { method: 'POST', body: JSON.stringify({ text }) });
    assert.equal(res.status, 400); assert.match((await res.json()).message, /下载失败/);
  }
  assert.equal((await (await fetch(base + '/api/tasks')).json()).tasks.length, 0);
});
