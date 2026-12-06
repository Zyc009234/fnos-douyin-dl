'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {root}=require('./helpers.cjs');
const client=fs.readFileSync(path.join(root,'app/www/request-client.js'),'utf8');
const inline=name=>fs.readFileSync(path.join(root,'app/www',name),'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];

test('iPhone share receiving page clears the URL and POSTs immediately without loading any login step',async()=>{
  const text='分享作品 https://www.douyin.com/video/7123456789012345678';
  const nodes=new Map(),calls=[];const get=id=>{if(!nodes.has(id))nodes.set(id,{});return nodes.get(id);};
  const context=vm.createContext({URLSearchParams,Headers,location:{search:'?text='+encodeURIComponent(text),pathname:'/add'},document:{getElementById:get,createElement(){throw new Error('No login dialog may be created');}},window:{opener:null},history:{replaceState(){calls.push('clear-url');}},fetch:async(url,options)=>{calls.push({url,options});return{ok:true,json:async()=>url==='api/request-token'?{token:'1'.repeat(64)}:{task:{title:'作品',author:'作者'}}};},setTimeout});
  vm.runInContext(client,context);
  await vm.runInContext(inline('add.html'),context);
  assert.equal(calls[0],'clear-url');assert.equal(calls[1].url,'api/request-token');assert.equal(calls[2].url,'api/share?json=1');assert.deepEqual(JSON.parse(calls[2].options.body),{text});assert.equal(calls[2].options.headers.get('X-Dydl-Request-Token'),'1'.repeat(64));
  assert.equal(calls.length,3);assert.equal(get('status').textContent,'已加入下载队列 ✓');
});

test('management page loads its data immediately with no application session or credential headers',async()=>{
  const calls=[],nodes=new Map();
  const get=selector=>{if(!nodes.has(selector))nodes.set(selector,{value:'',dataset:{},style:{},addEventListener(){},querySelector(){return{};}});return nodes.get(selector);};
  const data={
    'api/setup':{browser:{ready:true,message:'ready',platform:'test',arch:'test'},shortcutAvailable:true},
    'api/settings':{saveDir:'/videos',defaultDir:'/videos'},'api/tasks':{tasks:[],saveDir:'/videos'},'api/files':{files:[]},
    'api/cookie':{configured:false,state:'none',canManage:true},
  };
  const context=vm.createContext({URL,URLSearchParams,location:{href:'http://127.0.0.1:8866/',pathname:'/',search:'',origin:'http://127.0.0.1:8866'},document:{querySelector:get,querySelectorAll:()=>[],createElement(){throw new Error('No login dialog may be created');}},fetch:async(url,options)=>{calls.push({url,options});if(url==='static/bookmarklet.js')return{text:async()=> 'function douyinToNas() {}'};assert.ok(url in data,'Unexpected request '+url);return{ok:true,json:async()=>data[url]};},setInterval(){},setTimeout(){}});
  vm.runInContext(client,context);
  vm.runInContext(inline('index.html'),context);await new Promise(setImmediate);
  for(const endpoint of Object.keys(data))assert.ok(calls.some(c=>c.url===endpoint),endpoint);
  assert.ok(calls.every(c=>!c.url.includes('/auth/')&&!c.options?.headers));assert.equal(get('#importCookie').disabled,false);
});
