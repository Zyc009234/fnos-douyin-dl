'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
function preview(){
 const nodes=new Map();
 const element=()=>({hidden:false,textContent:'',src:'',paused:true,plays:0,handlers:{},pause(){this.paused=true;},play(){this.paused=false;this.plays++;return Promise.resolve();},load(){},removeAttribute(name){delete this[name];},addEventListener(name,fn){this.handlers[name]=fn;},showModal(){this.open=true;}});
 const $=name=>{if(!nodes.has(name))nodes.set(name,element());return nodes.get(name);};
 const source=fs.readFileSync(path.join(__dirname,'../app/www/index.html'),'utf8');
 const code=source.slice(source.indexOf('const ROLE_LABELS'),source.indexOf("$('#files').addEventListener"));
 const c=vm.createContext({$,mediaHref:name=>'files/'+encodeURIComponent(name)});vm.runInContext(code,c);
 return {$,open:entry=>vm.runInContext(`openGallery(${JSON.stringify(entry)})`,c),move:n=>vm.runInContext(`moveImage(${n})`,c)};
}
test('live image preview opens its paired video with one action, then pauses it on image switch and releases it on close',async()=>{
 const p=preview();p.open({name:'live',type:'album',files:[{name:'live/001.jpg',role:'live_image',pair:'001'},{name:'live/001.mp4',role:'live_video',pair:'001'},{name:'live/002.gif',role:'gif',pair:'002'}]});
 assert.equal(p.$('#gallery').open,true);assert.match(p.$('#galleryRole').textContent,/实况图片/);assert.equal(p.$('#galleryPair').hidden,false);
 p.$('#galleryPair').onclick();await new Promise(setImmediate);assert.equal(p.$('#galleryVideo').plays,1);assert.equal(p.$('#galleryImage').hidden,true);assert.equal(p.$('#galleryVideo').hidden,false);assert.match(p.$('#galleryRole').textContent,/配对短视频/);
 assert.match(p.$('#downloadImage').href,/001.mp4/);p.move(1);assert.equal(p.$('#galleryVideo').paused,true);assert.equal(p.$('#galleryVideo').hidden,true);assert.equal(p.$('#galleryPair').hidden,true);assert.match(p.$('#galleryRole').textContent,/GIF 表情/);
 p.$('#gallery').handlers.close();assert.equal(p.$('#galleryImage').src,undefined);assert.equal(p.$('#galleryVideo').src,undefined);
});
test('GIF dynamic cover keeps its separate role; missing live counterpart warns rather than playing an unrelated clip',()=>{
 const p=preview();p.open({name:'cover',type:'album',files:[{name:'cover/cover.gif',role:'dynamic_cover'},{name:'cover/001.jpg',role:'live_image',pair:'001'},{name:'cover/002.mp4',role:'live_video',pair:'002'}]});
 assert.match(p.$('#galleryRole').textContent,/动态封面/);assert.equal(p.$('#galleryPair').hidden,true);assert.equal(p.$('#galleryImage').hidden,false);
 p.move(1);assert.match(p.$('#galleryRole').textContent,/配对资源缺失/);assert.equal(p.$('#galleryPair').hidden,true);
});
