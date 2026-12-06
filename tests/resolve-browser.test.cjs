'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm');
const {EventEmitter}=require('node:events'),{createRequire}=require('node:module');
const {root}=require('./helpers.cjs');
function resolver(t,{cdpError=false,status=200}={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dydl-cdp-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const messages=[],flags=[],processes=[];
  const child={execFileSync:()=> 'Chromium 147.0.0.0',spawn(bin,args){
    flags.push(...args);const profile=args.find(a=>a.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
    fs.writeFileSync(path.join(profile,'DevToolsActivePort'),'12345\n');
    const proc=new EventEmitter();proc.exitCode=null;proc.kill=()=>{proc.exitCode=-9;proc.emit('exit');};processes.push(proc);return proc;
  }};
  class FakeSocket {
    constructor(){setImmediate(()=>this.onopen());}
    close(){}
    send(message){
      const msg=JSON.parse(message);messages.push(msg);
      queueMicrotask(()=>{
        if(msg.method==='Network.setCookies'&&cdpError)return this.onmessage({data:JSON.stringify({id:msg.id,error:{message:'bad cookie sessionid=fake-cookie-CDP-sentinel'}})});
        const result=msg.method==='Network.getResponseBody'?{body:JSON.stringify({aweme_detail:{desc:'fixture',video:{play_addr:{width:1920,height:1080,url_list:['https://cdn.test/video']}}}})}:{};
        this.onmessage({data:JSON.stringify({id:msg.id,result})});
        if(msg.method==='Page.navigate') {
          this.onmessage({data:JSON.stringify({method:'Network.responseReceived',params:{requestId:'detail',response:{url:'https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=1',status}}})});
          this.onmessage({data:JSON.stringify({method:'Network.loadingFinished',params:{requestId:'detail'}})});
        }
      });
    }
  }
  const file=path.join(root,'app/server/resolve.js'),native=createRequire(file),mod={exports:{}};
  vm.runInNewContext(fs.readFileSync(file,'utf8'),{module:mod,require:name=>name==='child_process'?child:name==='./browser'?{findChromium:()=>'/mock-chromium'}:native(name),
    process:{env:{TRIM_PKGTMP:dir}},Buffer,WebSocket:FakeSocket,fetch:async()=>({json:async()=>[{type:'page',webSocketDebuggerUrl:'ws://127.0.0.1:12345/mock'}]}),setTimeout,clearTimeout,
  },{filename:file});
  return {...mod.exports,messages,flags,processes,dir};
}
test('full browser/CDP flow injects Cookie, captures multi-tier metadata and destroys its private temporary profile',async t=>{
  const r=resolver(t);const cookie={name:'sessionid',value:'fake-cookie-CDP-sentinel',domain:'.douyin.com'};
  const info=await r.resolveAweme('7123456789012345678',{cookies:[cookie]});
  assert.equal(info.candidates[0].quality.width,1920);assert.match(info.downloadUA,/Chrome\/147/);
  assert.equal(r.messages.find(m=>m.method==='Network.setCookies').params.cookies[0].value,cookie.value);
  assert.equal(r.flags.join(' ').includes(cookie.value),false);assert.ok(r.processes.every(p=>p.exitCode===-9));
  // fs.rm is asynchronous, but the profile must disappear after process exit.
  for(let i=0;i<30&&fs.readdirSync(r.dir).length;i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(fs.readdirSync(r.dir),[]);
});
test('CDP Cookie-injection error never leaks echoed secret and prevents navigation',async t=>{
  const r=resolver(t,{cdpError:true});
  await assert.rejects(r.resolveAweme('7123456789012345678',{cookies:[{name:'sessionid',value:'fake-cookie-CDP-sentinel'}]}),e=>!e.message.includes('sentinel')&&/Chromium 操作失败/.test(e.message));
  assert.equal(r.messages.some(m=>m.method==='Page.navigate'),false);assert.ok(r.processes.every(p=>p.exitCode===-9));
});
test('actual response events distinguish 401 re-login from 403 verification',async t=>{
  for(const [status,code]of [[401,'LOGIN_REQUIRED'],[403,'DOUYIN_BLOCKED']]){
    const r=resolver(t,{status});await assert.rejects(r.resolveAweme('7123456789012345678'),e=>e.code===code);
  }
});
