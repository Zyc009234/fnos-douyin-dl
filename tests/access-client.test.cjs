'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {root}=require('./helpers.cjs');
function client(handler) {
  const dialogs=[];
  const context=vm.createContext({Headers,fetch:handler,document:{
    createElement(){
      const input={value:''},button={},error={textContent:''},form={};
      const dialog={input,button,error,form,setAttribute(){},innerHTML:'',addEventListener(){},showModal(){},close(){},remove(){},querySelector(s){return s==='input'?input:s==='button'?button:s==='form'?form:error;}};
      return dialog;
    },body:{append(dialog){dialogs.push(dialog);}}
  }});
  vm.runInContext(fs.readFileSync(path.join(root,'app/www/access-client.js'),'utf8'),context);
  return {context,dialogs,run:code=>vm.runInContext(code,context)};
}
const response=(status,data)=>({status,ok:status===200,json:async()=>data});
test('parallel expired-session responses share one login dialog; mutation retry uses the fresh CSRF token',async()=>{
  let sessionCalls=0,authenticated=false;const pending=[],sent=[];
  const c=client(async(url,options={})=>{
    if(url==='api/auth/session'){sessionCalls++;return response(sessionCalls===1||authenticated?200:401,{csrf:authenticated?'new-csrf':'old-csrf',cookieTransport:true});}
    if(url==='api/auth/login'){authenticated=true;return response(200,{csrf:'new-csrf'});}
    if(!authenticated)return new Promise(resolve=>pending.push(resolve));
    sent.push(options.headers.get('X-Dydl-Csrf'));return response(200,{});
  });
  await c.run('ensureAccess()');
  const first=c.run("apiFetch('api/tasks/clear',{method:'POST'})"),second=c.run("apiFetch('api/tasks/clear',{method:'POST'})");
  await new Promise(setImmediate);assert.equal(pending.length,2);pending.forEach(resolve=>resolve(response(401,{})));
  await new Promise(setImmediate);assert.equal(c.dialogs.length,1);
  const dialog=c.dialogs[0];dialog.input.value='fake-test-access-key';await dialog.form.onsubmit({preventDefault(){}});
  assert.equal(dialog.input.value,'');await Promise.all([first,second]);assert.deepEqual(sent,['new-csrf','new-csrf']);
});
test('failed browser session verification keeps login dialog open and displays a safe recovery message',async()=>{
  let closed=false;const c=client(async url=>response(url==='api/auth/login'?200:401,{csrf:'fake'}));
  const login=c.run('ensureAccess()');await new Promise(setImmediate);
  const dialog=c.dialogs[0];dialog.close=()=>closed=true;dialog.input.value='fake-test-access-key';
  await dialog.form.onsubmit({preventDefault(){}});assert.equal(closed,false);assert.match(dialog.error.textContent,/未保存应用会话/);assert.equal(dialog.input.value,'');
  // Ensure the outstanding promise is intentionally still pending, waiting for
  // user correction, rather than letting protected initialization run.
  let done=false;login.then(()=>done=true);await new Promise(setImmediate);assert.equal(done,false);
});
