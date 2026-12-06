'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { Readable } = require('node:stream');
const { createRequestPolicy } = require('../app/server/request-policy');
const { startServer, root } = require('./helpers.cjs');
const images = require('./fixtures/images.cjs');

test('anonymous callers can open management, settings, Cookie status, shortcut and media without an application session', async t => {
  const { base, dir } = await startServer(t);
  fs.writeFileSync(path.join(dir, 'videos/test.mp4'), 'saved-video');
  for (const endpoint of ['/', '/add', '/api/setup', '/api/settings', '/api/cookie', '/api/tasks', '/api/files', '/api/shortcut', '/files/test.mp4']) {
    const response = await fetch(base + endpoint);
    assert.equal(response.status, 200, endpoint);
    assert.equal(response.headers.get('set-cookie'), null, endpoint);
  }
  assert.equal((await (await fetch(base + '/files/test.mp4')).text()), 'saved-video');
  assert.equal(fs.existsSync(path.join(dir, 'var/access-key.txt')), false);
});

test('anonymous POST/DELETE performs download submission, settings, Cookie management, file and group deletion', async t => {
  const { base, dir } = await startServer(t, { mediaUrl: 'http://127.0.0.1:1/no-file' });
  for (const [endpoint, body] of [
    ['/api/settings', { saveDir: path.join(dir,'videos') }],
    ['/api/download', { url: 'http://127.0.0.1:1/no-file', title: 'anonymous direct URL' }],
    ['/api/share?json=1', { text: '7123456789012345678' }],
    ['/api/cookie', { cookie: 'sessionid=fake-anonymous-cookie' }],
    ['/api/tasks/clear', {}],
  ]) {
    const response = await fetch(base + endpoint, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) });
    assert.equal(response.status, 200, endpoint);
    assert.equal(response.headers.get('set-cookie'), null);
  }
  assert.equal((await (await fetch(base+'/api/cookie')).json()).configured, true);
  assert.equal((await fetch(base+'/api/cookie',{method:'DELETE'})).status,200);
  fs.writeFileSync(path.join(dir,'videos/deletable.mp4'),'video');
  assert.equal((await fetch(base+'/files/deletable.mp4',{method:'DELETE'})).status,200);
  assert.equal(fs.existsSync(path.join(dir,'videos/deletable.mp4')),false);
  const group=path.join(dir,'videos/图集_delete');fs.mkdirSync(group);fs.writeFileSync(path.join(group,'001.png'),images.png);
  assert.equal((await fetch(base+'/api/albums/'+encodeURIComponent('图集_delete'),{method:'DELETE'})).status,200);
  assert.equal(fs.existsSync(group),false);
});

test('old login/session/logout and login script are removed; legacy access file/environment do not gate startup or requests', async t => {
  const { base, dir } = await startServer(t,{legacyKey:'x'});
  for (const [method,endpoint] of [['POST','/api/auth/login'],['GET','/api/auth/session'],['POST','/api/auth/logout'],['GET','/static/access-client.js']]) {
    const response=await fetch(base+endpoint,{method});assert.equal(response.status,404);assert.equal(response.headers.get('set-cookie'),null);
  }
  const response=await fetch(base+'/api/tasks',{headers:{Cookie:'douyindl_session=expired',Authorization:'Bearer obsolete','X-Dydl-Csrf':'wrong'}});
  assert.equal(response.status,200);
  assert.equal(fs.readFileSync(path.join(dir,'var/access-key.txt'),'utf8'),'x','upgrade leaves the unused old file untouched');
});

test('same-origin changes need no CSRF key; cross-site write rejection and GET non-mutation remain', async t => {
  const {base}=await startServer(t);
  const post=origin=>fetch(base+'/api/tasks/clear',{method:'POST',headers:origin?{Origin:origin}:{}});
  assert.equal((await post()).status,200);assert.equal((await post(base)).status,200);
  const bad=await post('https://unrelated.example');assert.equal(bad.status,403);assert.equal((await bad.json()).code,'CROSS_SITE');
  assert.equal((await fetch(base+'/api/share?text=7123456789012345678')).status,405);
  assert.deepEqual((await(await fetch(base+'/api/tasks')).json()).tasks,[]);
});

test('Cookie transport metadata retains HTTPS validation without sessions or an application access key',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dydl-policy-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const policy=createRequestPolicy(dir);assert.equal(fs.existsSync(path.join(dir,'access-key.txt')),false);
  const bridge=fs.readFileSync(path.join(dir,'cgi-bridge.key')).toString('hex');
  const req={headers:{host:'nas.example','x-dydl-bridge':bridge,'x-dydl-secure':'1'},socket:{remoteAddress:'127.0.0.1'}};
  assert.equal(policy.cookieTransport(req),true);
  req.headers['x-dydl-secure']='0';assert.equal(policy.cookieTransport(req),false);
  req.headers.host='localhost';assert.equal(policy.cookieTransport(req),false,'CGI loopback is not a development HTTPS exception');
  req.headers['x-dydl-bridge']='forged';req.headers.host='nas.example';req.headers['x-dydl-secure']='1';assert.equal(policy.cookieTransport(req),false);
  req.headers.host='localhost';delete req.headers['x-dydl-bridge'];assert.equal(policy.cookieTransport(req),true);
});

test('plain LAN HTTP can use ordinary APIs but Cookie import still requires HTTPS, without a login requirement',async t=>{
  const {base}=await startServer(t);
  const request=(method,route)=>new Promise((resolve,reject)=>{
    const req=require('node:http').request(base+route,{method,headers:{Host:'nas.example:8866','X-Dydl-Secure':'1'}},res=>{let body='';res.on('data',b=>body+=b);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(body)}));});
    req.on('error',reject);req.end(method==='POST'?JSON.stringify({cookie:'sessionid=fake'}):undefined);
  });
  assert.equal((await request('GET','/api/tasks')).status,200);
  const status=await request('GET','/api/cookie');assert.equal(status.status,200);assert.equal(status.body.canManage,false);
  const denied=await request('POST','/api/cookie');assert.equal(denied.status,403);assert.equal(denied.body.code,'HTTPS_REQUIRED');
});

test('CGI forwards trusted HTTPS metadata but no NAS cookies, old application sessions, Authorization or CSRF headers',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dydl-cgi-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));fs.writeFileSync(path.join(dir,'cgi-bridge.key'),Buffer.alloc(32,1));
  let options,output='';let finish;const done=new Promise(r=>finish=r);
  const stdout={write:b=>output+=b,end:b=>output+=b||'',on(){},once(){},emit(){},removeListener(){}};
  const http={request(opts,callback){options=opts;return{on(){},end(){const res=Readable.from(['ok']);res.statusCode=200;res.statusMessage='OK';res.headers={'content-type':'application/json','set-cookie':['douyindl_session=unexpected']};res.pipe=out=>{out.write('ok');finish();};callback(res);}};}};
  vm.runInNewContext('(function(){'+fs.readFileSync(path.join(root,'app/ui/index.cgi'),'utf8').replace(/^#!.*\n/,'')+'\n})();',{
    require:name=>name==='http'?http:require(name),process:{env:{TRIM_PKGVAR:dir,REQUEST_URI:'/cgi/ThirdParty/DouyinDL/index.cgi/api/tasks',REQUEST_METHOD:'GET',HTTP_HOST:'nas.example',HTTPS:'on',HTTP_COOKIE:'NAS_SECRET=private; douyindl_session=expired',HTTP_AUTHORIZATION:'Bearer obsolete',HTTP_X_DYDL_CSRF:'unused',HTTP_X_DYDL_BRIDGE:'forged',HTTP_X_TRIM_USERID:'0',HTTP_ORIGIN:'https://nas.example'},stdout},Buffer,
  });
  await done;
  assert.equal(options.headers['X-Dydl-Bridge'],Buffer.alloc(32,1).toString('hex'));assert.equal(options.headers['X-Dydl-Secure'],'1');
  for(const key of ['Cookie','Authorization','X-Dydl-Csrf','X-Trim-Userid'])assert.equal(options.headers[key],undefined);
  assert.equal(JSON.stringify(options).includes('NAS_SECRET'),false);assert.equal(output.includes('Set-Cookie'),false);
});
