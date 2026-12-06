'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { videoCandidates } = require('../app/server/media');
const { startServer, fetch } = require('./helpers.cjs');
const id = '7123456789012345678';
const addr = (width, height, ...url_list) => ({ width, height, url_list });
async function mediaServer(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => { requests.push({ path: req.url, headers: req.headers }); handler(req,res); });
  await new Promise(r => server.listen(0,'127.0.0.1',r));
  t.after(() => new Promise(r => server.close(r)));
  return { base: 'http://127.0.0.1:' + server.address().port, requests };
}
const video = (tiers, play_addr) => ({ aweme_id: id, desc: '高清视频回归', video: { bit_rate: tiers, play_addr } });
const tier = (bit_rate, play_addr) => ({ bit_rate, play_addr });
const submit = base => fetch(base + '/api/share?json=1', { method: 'POST', body: JSON.stringify({ text: id }) });
async function completed(base) {
  for (let i=0;i<150;i++) { const {tasks} = await (await fetch(base + '/api/tasks')).json(); if (['error','done'].includes(tasks[0]?.status)) return tasks[0]; await delay(20); }
  throw new Error('Download did not settle');
}

test('ranks area then bitrate, keeps backup URLs and default candidate; invalid and duplicate URLs are removed', () => {
  const candidates = videoCandidates({ width: 640, height: 360, play_addr: addr(0,0,'https://cdn.test/default'), bit_rate: [
    tier(9000000,addr(720,1280,'https://cdn.test/720')), tier(3000000,addr(1920,1080,'https://cdn.test/1080-low')),
    tier(5000000,addr(1080,1920,'https://cdn.test/1080-high','https://cdn.test/backup')), tier(0,addr(0,0,'javascript:bad','https://cdn.test/1080-high')),
  ] });
  assert.deepEqual(candidates.map(c=>c.urls[0]), ['https://cdn.test/1080-high','https://cdn.test/1080-low','https://cdn.test/720','https://cdn.test/default']);
  assert.equal(candidates[0].urls.length,2); assert.equal(candidates[3].quality.width,640);
  assert.equal(videoCandidates({ play_addr: {url_list:['https://cdn.test/unknown']} })[0].quality.label,'默认清晰度（尺寸未知）');
});

test('best tier is downloaded without Cookie on CDN or redirect; public tasks/history omit temporary signed addresses', async t => {
  const media = await mediaServer(t, (req,res) => {
    if(req.url === '/high?signature=private-signed-token') { res.writeHead(302, {Location:'/actual'}); return res.end(); }
    res.writeHead(200, {'Content-Type':'video/mp4'}); res.end('highest-quality-bytes');
  });
  const detail = video([tier(4000000,addr(1920,1080,media.base+'/high?signature=private-signed-token')),tier(9000000,addr(1280,720,media.base+'/low'))], addr(640,360,media.base+'/default'));
  const {base,dir} = await startServer(t,{detail});
  await fetch(base+'/api/cookie',{method:'POST',body:JSON.stringify({cookie:'sessionid=fake-private-cookie'})});
  assert.equal((await submit(base)).status,200);
  const done=await completed(base); assert.equal(done.status,'done'); assert.equal(done.selectedQuality.width,1920); assert.equal(done.downgraded,false);
  assert.equal(fs.readFileSync(path.join(dir,'videos',done.file),'utf8'),'highest-quality-bytes');
  assert.deepEqual(media.requests.map(r=>r.path),['/high?signature=private-signed-token','/actual']);
  assert.ok(media.requests.every(r=>!r.headers.cookie && !r.headers.authorization));
  await delay(600);
  for (const text of [JSON.stringify(done),fs.readFileSync(path.join(dir,'var/history.json'),'utf8')]) {
    assert.equal(text.includes('private-signed-token'),false); assert.equal(text.includes('fake-private-cookie'),false); assert.equal(text.includes(media.base),false);
  }
});

test('same-tier backup precedes downgrade, and HTML pretending to be a video is not saved', async t => {
  const media = await mediaServer(t,(req,res)=>{
    if(req.url==='/broken') {res.writeHead(200,{'Content-Type':'text/html'});return res.end('login page');}
    res.writeHead(200,{'Content-Type':'video/mp4'});res.end('same-tier-backup');
  });
  const {base,dir}=await startServer(t,{detail:video([tier(4e6,addr(1920,1080,media.base+'/broken',media.base+'/backup'))],addr(640,360,media.base+'/low'))});
  await submit(base);const done=await completed(base);assert.equal(done.status,'done');assert.equal(done.downgraded,false);
  assert.deepEqual(media.requests.map(r=>r.path),['/broken','/backup']);assert.equal(fs.readdirSync(path.join(dir,'videos')).length,1);
});

test('failed higher tiers fall back visibly, preserving requested and selected quality', async t=>{
  const media=await mediaServer(t,(req,res)=>{res.writeHead(req.url==='/high'?403:200,{'Content-Type':'video/mp4'});res.end(req.url==='/high'?'denied':'low-quality');});
  const {base,dir}=await startServer(t,{detail:video([tier(4e6,addr(1920,1080,media.base+'/high'))],addr(1280,720,media.base+'/low'))});
  await submit(base);const done=await completed(base);assert.equal(done.status,'done');assert.equal(done.downgraded,true);assert.match(done.qualityNotice,/降级/);
  assert.equal(done.requestedQuality.width,1920);assert.equal(done.selectedQuality.width,1280);assert.equal(fs.readdirSync(path.join(dir,'videos')).length,1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'var/resolve-test.json'))).calls,1,'available fallback needs no fresh lookup');
});

test('all expired addresses trigger exactly one new lookup and use new signed URLs',async t=>{
  const media=await mediaServer(t,(req,res)=>{res.writeHead(req.url==='/expired'?410:200,{'Content-Type':'video/mp4'});res.end(req.url==='/expired'?'expired':'fresh-video');});
  const {base,dir}=await startServer(t,{detailSequence:[video([],addr(1920,1080,media.base+'/expired')),video([],addr(1280,720,media.base+'/fresh'))]});
  await submit(base);const done=await completed(base);assert.equal(done.status,'done');assert.equal(done.refreshed,true);assert.equal(done.downgraded,true);assert.match(done.qualityNotice,/降级/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'var/resolve-test.json'))).calls,2);assert.deepEqual(media.requests.map(r=>r.path),['/expired','/fresh']);
});

test('repeated CDN 403 stops after one refresh, removes partial files and does not call Cookie expired',async t=>{
  const media=await mediaServer(t,(req,res)=>{res.writeHead(403);res.end('blocked');});
  const {base,dir}=await startServer(t,{detail:video([],addr(1920,1080,media.base+'/blocked'))});
  await fetch(base+'/api/cookie',{method:'POST',body:JSON.stringify({cookie:'sessionid=fake-cookie'})});
  await submit(base);const done=await completed(base);assert.equal(done.status,'error');assert.match(done.error,/不等于 Cookie 一定过期/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'var/resolve-test.json'))).calls,2);assert.equal(media.requests.length,2);assert.deepEqual(fs.readdirSync(path.join(dir,'videos')),[]);
  assert.equal((await(await fetch(base+'/api/cookie')).json()).state,'used_unverified');
});

test('interrupted transfer is cleaned before a backup completes',async t=>{
  const media=await mediaServer(t,(req,res)=>{
    if(req.url==='/partial'){res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':'1000'});res.write('part');return setTimeout(()=>res.destroy(),10);}
    res.writeHead(200,{'Content-Type':'video/mp4'});res.end('complete-backup');
  });
  const {base,dir}=await startServer(t,{detail:video([],addr(1920,1080,media.base+'/partial',media.base+'/backup'))});
  await submit(base);const done=await completed(base);assert.equal(done.status,'done');assert.equal(fs.readFileSync(path.join(dir,'videos',done.file),'utf8'),'complete-backup');assert.deepEqual(fs.readdirSync(path.join(dir,'videos')),[done.file]);
});
