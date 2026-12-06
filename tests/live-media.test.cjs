'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),crypto=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const {parseAwemeDetail}=require('../app/server/media');
const {inspectImage,inspectMp4}=require('../app/server/image-inspect');
const {gifUrl,fetchGif}=require('../app/server/gif');
const {startServer,fetch}=require('./helpers.cjs');
const still=require('./fixtures/images.cjs'),motion=require('./fixtures/animated.cjs');
const id='7123456789012345678',photo=url=>({url_list:[url]}),video=url=>({play_addr:{width:1,height:1,url_list:[url]}});
async function cdn(t,handler){
 const requests=[];const server=http.createServer((req,res)=>{requests.push({url:req.url,headers:req.headers});handler(req,res);});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 return {base:'http://127.0.0.1:'+server.address().port,requests};
}
const submit=async(base,text=id)=>{const r=await fetch(base+'/api/share?json=1',{method:'POST',body:JSON.stringify({text})});return{status:r.status,body:await r.json()};};
async function settled(base,predicate=t=>['done','error'].includes(t.status)){
 for(let n=0;n<200;n++){const {tasks}=await(await fetch(base+'/api/tasks')).json();if(tasks[0]&&predicate(tasks[0]))return tasks[0];await delay(20);}throw new Error('Task timed out');
}
const listing=async base=>(await(await fetch(base+'/api/files')).json()).files;
const resource=(base,name)=>base+'/files/'+encodeURIComponent(name);
function respond(res,bytes,mime='application/octet-stream'){res.writeHead(200,{'Content-Type':mime,'Content-Length':bytes.length});res.end(bytes);}

test('parser independently models live pairs and dynamic covers; empty or static cover metadata never creates a live pair',()=>{
 const detail={images:[photo('https://p.test/still'),{...photo('https://p.test/live'),video:video('https://v.test/motion')}],video:{animated_cover:photo('https://p.test/cover')}};
 const parsed=parseAwemeDetail(detail,id);assert.equal(parsed.type,'live_album');assert.deepEqual(parsed.assets.map(a=>a.role),['image','live_image','live_video','dynamic_cover']);
 assert.equal(parsed.assets[1].pair,parsed.assets[2].pair);assert.equal(parsed.assets[3].pair,undefined);
 assert.throws(()=>parseAwemeDetail({images:[{...photo('https://p.test/photo'),live_photo_type:1}]},id),/配对短视频/);
 assert.throws(()=>parseAwemeDetail({images:[{...photo('https://p.test/photo'),video:{duration:10}}]},id),/配对短视频/);
 assert.equal(parseAwemeDetail({images:[{...photo('https://p.test/photo'),video:{}}]},id).type,'album');
 const coverOnly={video:{animated_cover:photo('https://p.test/cover')}};assert.throws(()=>parseAwemeDetail(coverOnly,id),/没有找到/);
 assert.equal(parseAwemeDetail({image_post_info:{images:[photo('https://p.test/a')]}},id).images.length,1);
});

test('container detection recognizes valid multi-frame GIF, APNG and WebP; tiny MP4 fixture is pinned',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dydl-frames-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 for(const format of ['gif','apng','webp']){const file=path.join(dir,'misleading.jpg');fs.writeFileSync(file,motion[format]);const info=inspectImage(file);assert.equal(info.animated,true);assert.equal(info.frames,2);assert.equal(info.format,format);}
 assert.equal(crypto.createHash('sha256').update(motion.mp4).digest('hex'),'f2923f95cb1653b6bb1b63a91b50940809d94708d68a2f2065bcad320aed0ff5');
 const file=path.join(dir,'clip');fs.writeFileSync(file,motion.mp4);assert.equal(inspectMp4(file).ext,'.mp4');
 for(const b of [Buffer.from('GIF89a'),motion.gif.subarray(0,-1),motion.apng.subarray(0,-10),motion.webp.subarray(0,-1)]){fs.writeFileSync(file,b);assert.throws(()=>inspectImage(file));}
 const noVideo=Buffer.from(motion.mp4); noVideo.write('soun',noVideo.lastIndexOf(Buffer.from('vide')));
 for(const b of [Buffer.from('<html>expired</html>'),motion.mp4.subarray(0,30),noVideo]){fs.writeFileSync(file,b);assert.throws(()=>inspectMp4(file));}
});

test('mixed live album saves same-number pairs in order, retains all bytes and preview roles, supports direct MP4 Range',async t=>{
 const bodies={'/1':still.png,'/2':still.jpg,'/motion':motion.mp4,'/3':still.webp};
 const source=await cdn(t,(req,res)=>respond(res,bodies[req.url]));
 const detail={images:[photo(source.base+'/1'),{...photo(source.base+'/2'),video:video(source.base+'/motion')},photo(source.base+'/3')]};
 const {base,dir}=await startServer(t,{detail});assert.equal((await submit(base)).status,200);
 const done=await settled(base);assert.equal(done.status,'done',done.error);assert.equal(done.type,'live_album');assert.equal(done.itemCount,4);assert.equal(done.completed,4);assert.deepEqual(done.mediaKinds,['live_photo']);
 assert.deepEqual(done.files.map(n=>path.basename(n)),['001.png','002.jpg','002.mp4','003.webp']);assert.deepEqual(source.requests.map(r=>r.url),['/1','/2','/motion','/3']);
 assert.deepEqual(done.mediaItems.map(f=>f.role),['image','live_image','live_video','image']);
 for(const [i,key]of Object.keys(bodies).entries())assert.deepEqual(fs.readFileSync(path.join(dir,'videos',done.files[i])),bodies[key]);
 const entries=await listing(base);assert.equal(entries[0].mediaType,'live_album');assert.equal(entries[0].files[1].pair,entries[0].files[2].pair);
 const response=await fetch(resource(base,done.files[2]),{headers:{Range:'bytes=0-11'}});assert.equal(response.status,206);assert.equal(response.headers.get('content-type'),'video/mp4');assert.deepEqual(Buffer.from(await response.arrayBuffer()),motion.mp4.subarray(0,12));
 assert.equal((await global.fetch(resource(base,done.files[2]))).status,200);
 assert.equal((await submit(base)).body.duplicate,true);
});

test('failed paired motion cleans the whole group; invalid MP4 never silently becomes a successful still photo',async t=>{
 const source=await cdn(t,(req,res)=>respond(res,req.url==='/photo'?still.png:Buffer.from('not-mp4'),req.url==='/photo'?'image/png':'video/mp4'));
 const {base,dir}=await startServer(t,{detail:{images:[{...photo(source.base+'/photo'),video:video(source.base+'/bad')}]}});
 await submit(base);const failed=await settled(base);assert.equal(failed.status,'error');assert.deepEqual(failed.files,[]);assert.equal(failed.completed,0);assert.deepEqual(fs.readdirSync(path.join(dir,'videos')),[]);assert.deepEqual(await listing(base),[]);
});

test('live video validates alternate streams before publishing instead of accepting HTML with MP4 MIME',async t=>{
 const source=await cdn(t,(req,res)=>respond(res,req.url==='/photo'?still.png:req.url==='/bad'?Buffer.from('html pretending to be MP4'):motion.mp4));
 const v=video(source.base+'/bad');v.play_addr.url_list.push(source.base+'/good');
 const {base}=await startServer(t,{detail:{images:[{...photo(source.base+'/photo'),video:v}]}});
 await submit(base);const done=await settled(base);assert.equal(done.status,'done',done.error);assert.deepEqual(source.requests.map(r=>r.url),['/photo','/bad','/good']);
});

test('dynamic GIF cover remains a cover, not a GIF expression or a live photo; video and cover publish together',async t=>{
 const source=await cdn(t,(req,res)=>respond(res,req.url==='/video'?motion.mp4:motion.gif));
 const {base,dir}=await startServer(t,{detail:{video:{...video(source.base+'/video'),dynamic_cover:photo(source.base+'/cover.webp')}}});
 await submit(base);const done=await settled(base);assert.equal(done.status,'done',done.error);assert.equal(done.type,'video');assert.equal(done.group,true);assert.deepEqual(done.files.map(n=>path.basename(n)),['001.mp4','cover.gif']);assert.deepEqual(done.mediaKinds,['dynamic_cover']);
 assert.deepEqual(done.mediaItems.map(f=>f.role),['video','dynamic_cover']);assert.deepEqual(fs.readFileSync(path.join(dir,'videos',done.files[1])),motion.gif);
 const item=(await listing(base))[0];assert.equal(item.mediaType,'video');assert.equal(item.files[1].role,'dynamic_cover');
});

test('WebP and APNG covers retain every original byte and MIME; static cover candidate is rejected before animated alternative',async t=>{
 for(const format of ['webp','apng']){
  const source=await cdn(t,(req,res)=>respond(res,req.url==='/video'?motion.mp4:req.url==='/static'?still.png:motion[format]));
  const {base,dir}=await startServer(t,{detail:{video:{...video(source.base+'/video'),animated_cover:{url_list:[source.base+'/static',source.base+'/animated']}}}});
  await submit(base);const done=await settled(base);assert.equal(done.status,'done',done.error);
  const name=done.files[1], ext=format==='apng'?'.png':'.webp';assert.equal(path.extname(name),ext);assert.deepEqual(fs.readFileSync(path.join(dir,'videos',name)),motion[format]);
  const r=await fetch(resource(base,name));assert.equal(r.headers.get('content-type'),format==='apng'?'image/png':'image/webp');assert.deepEqual(Buffer.from(await r.arrayBuffer()),motion[format]);
  assert.deepEqual(source.requests.map(r=>r.url),['/video','/static','/animated']);
 }
});

test('static-only dynamic cover is skipped with a warning while the valid main video is published',async t=>{
 const source=await cdn(t,(req,res)=>respond(res,req.url==='/video'?motion.mp4:still.png));
 const {base,dir}=await startServer(t,{detail:{video:{...video(source.base+'/video'),animated_cover:photo(source.base+'/static')}}});
 await submit(base);const done=await settled(base);assert.equal(done.status,'done',done.error);assert.equal(done.coverSkipped,true);assert.match(done.mediaNotice,/视频已保存.*动态封面.*跳过/);assert.deepEqual(done.files.map(n=>path.basename(n)),['001.mp4']);assert.equal(done.itemCount,1);assert.deepEqual(fs.readFileSync(path.join(dir,'videos',done.files[0])),motion.mp4);
});

test('GIF in an album is independently identified by bytes, while animated WebP is generic animation',async t=>{
 const source=await cdn(t,(req,res)=>respond(res,req.url==='/gif'?motion.gif:motion.webp));
 const {base,dir}=await startServer(t,{detail:{images:[photo(source.base+'/gif'),photo(source.base+'/webp')]}});
 await submit(base);const done=await settled(base);assert.equal(done.status,'done',done.error);assert.deepEqual(done.mediaItems.map(f=>f.role),['gif','animation']);assert.deepEqual(done.mediaKinds,['gif','animation']);
 assert.deepEqual(done.files.map(n=>path.basename(n)),['001.gif','002.webp']);assert.deepEqual(fs.readFileSync(path.join(dir,'videos',done.files[0])),motion.gif);
});

test('standalone GIF endpoint works without login and accepts only the raw GIF, without exposing source URL',async t=>{
 const source=await cdn(t,(req,res)=>respond(res,motion.gif,'image/gif'));
 const {base,dir}=await startServer(t,{gifOrigin:source.base});const url='https://p3.douyinpic.com/emoticon-sign/token?signature=private-gif-url';
 assert.equal((await global.fetch(base+'/api/gif',{method:'POST',body:JSON.stringify({url})})).status,200);
 assert.equal((await global.fetch(base+'/api/gif',{method:'POST',headers:{Cookie:'douyindl_session=old-unused-session'},body:JSON.stringify({url})})).status,200);
 const request=()=>fetch(base+'/api/gif',{method:'POST',body:JSON.stringify({url})});
 assert.equal((await request()).status,200);const done=await settled(base);assert.equal(done.status,'done',done.error);assert.equal(done.type,'gif');assert.deepEqual(done.mediaKinds,['gif']);assert.equal(JSON.stringify(done).includes('private-gif-url'),false);assert.equal(JSON.stringify(done).includes('https://p3'),false);
 assert.deepEqual(fs.readFileSync(path.join(dir,'videos',done.files[0])),motion.gif);assert.equal((await(await request()).json()).duplicate,true);
 const r=await fetch(resource(base,done.files[0]));assert.equal(r.headers.get('content-type'),'image/gif');assert.deepEqual(Buffer.from(await r.arrayBuffer()),motion.gif);
 await delay(650);assert.equal(fs.readFileSync(path.join(dir,'var/history.json'),'utf8').includes('private-gif-url'),false);
});

test('GIF endpoint refuses a static PNG or an animated WebP rather than merely renaming it .gif',async t=>{
 for(const bytes of [still.png,motion.webp]){
  const source=await cdn(t,(req,res)=>respond(res,bytes));const {base,dir}=await startServer(t,{gifOrigin:source.base});
  await fetch(base+'/api/gif',{method:'POST',body:JSON.stringify({url:'https://p3.douyinpic.com/emotion'})});
  const failed=await settled(base);assert.equal(failed.status,'error');assert.match(failed.error,/GIF/);assert.deepEqual(fs.readdirSync(path.join(dir,'videos')),[]);
 }
});

test('GIF URL guards reject credentials, unrelated hosts, unsafe protocols and private-network redirects',async()=>{
 for(const url of ['http://p3.douyinpic.com/x','https://p3.douyinpic.com.evil.test/x','https://127.0.0.1/x','https://p3.douyinpic.com:8866/x','https://u:secret@p3.douyinpic.com/x','https://p3.douyinpic.com/x?cookie=private'])assert.throws(()=>gifUrl(url));
 const original=global.fetch;let calls=0;
 try{global.fetch=async()=>{calls++;return new Response('',{status:302,headers:{Location:'http://127.0.0.1/admin'}});};await assert.rejects(fetchGif('https://p3.douyinpic.com/source',{}),/HTTPS/);assert.equal(calls,1);}
 finally{global.fetch=original;}
});

test('deleting one paired resource marks incomplete and allows redownload; group delete preserves unrelated files',async t=>{
 const source=await cdn(t,(req,res)=>respond(res,req.url==='/photo'?still.png:motion.mp4));
 const {base,dir}=await startServer(t,{detail:{images:[{...photo(source.base+'/photo'),video:video(source.base+'/motion')}]}});
 await submit(base);const first=await settled(base);await fetch(resource(base,first.files[1]),{method:'DELETE'});
 assert.equal((await listing(base))[0].incomplete,true);assert.equal((await submit(base)).body.duplicate,false);
 const done=await settled(base);assert.equal(done.status,'done');assert.equal(done.files.length,2);
 const album=path.join(dir,'videos',done.albumDir);fs.writeFileSync(path.join(album,'my-own.png'),still.png);fs.writeFileSync(path.join(album,'notes.txt'),'keep');
 const result=await fetch(base+'/api/albums/'+encodeURIComponent(done.albumDir),{method:'DELETE'});assert.equal(result.status,200);assert.match((await result.json()).message,/保留/);assert.deepEqual(fs.readdirSync(album).filter(n=>!n.startsWith('.')).sort(),['my-own.png','notes.txt']);
 await fetch(base+'/api/albums/'+encodeURIComponent(done.albumDir),{method:'DELETE'});assert.deepEqual(fs.readFileSync(path.join(album,'my-own.png')),still.png);
});

test('media-group sidecars preserve pair roles across reload and reject traversal, symlinks, tampering and hidden-file access',async t=>{
 const source=await cdn(t,(req,res)=>respond(res,req.url==='/photo'?still.png:motion.mp4));
 const {base,dir}=await startServer(t,{detail:{images:[{...photo(source.base+'/photo'),video:video(source.base+'/motion')}]}});
 await submit(base);const done=await settled(base);const directory=path.join(dir,'videos',done.albumDir),meta=path.join(directory,'.media.json');
 const contents=fs.readFileSync(meta,'utf8');assert.equal(contents.includes(source.base),false);assert.equal(fs.statSync(meta).mode&0o777,0o600);
 const {listSavedMedia,safeSavedFile}=require('../app/server/albums');const restored=listSavedMedia(path.join(dir,'videos'))[0];assert.deepEqual(restored.files.map(f=>f.role),['live_image','live_video']);
 assert.equal((await fetch(resource(base,done.albumDir+'/.media.json'))).status,400);
 const outside=path.join(dir,'outside.mp4');fs.writeFileSync(outside,motion.mp4);fs.symlinkSync(outside,path.join(directory,'leak.mp4'));
 assert.equal(safeSavedFile(path.join(dir,'videos'),done.albumDir+'/leak.mp4'),null);
 const data=JSON.parse(contents);data.files[0].name='../outside.mp4';fs.writeFileSync(meta,JSON.stringify(data));assert.deepEqual(await listing(base),[]);
 assert.equal((await fetch(base+'/api/albums/'+encodeURIComponent(done.albumDir),{method:'DELETE'})).status,400);assert.deepEqual(fs.readFileSync(outside),motion.mp4);
});

test('expired paired URLs refresh the entire group once, preserve Cookie isolation and keep no half group',async t=>{
 const source=await cdn(t,(req,res)=>{if(req.url==='/expired'){res.writeHead(410);res.end('gone');}else respond(res,req.url==='/photo'?still.png:motion.mp4);});
 const d=motionPath=>({images:[{...photo(source.base+'/photo'),video:video(source.base+motionPath)}]});
 const {base,dir}=await startServer(t,{detailSequence:[d('/expired'),d('/motion')]});await fetch(base+'/api/cookie',{method:'POST',body:JSON.stringify({cookie:'sessionid=fake-only-live-cookie'})});
 await submit(base);const done=await settled(base);assert.equal(done.status,'done',done.error);assert.equal(done.refreshed,true);assert.equal(done.received,still.png.length+motion.mp4.length);assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'var/resolve-test.json'))).calls,2);
 assert.deepEqual(source.requests.map(r=>r.url),['/photo','/expired','/photo','/motion']);assert.ok(source.requests.every(r=>!r.headers.cookie&&!r.headers.authorization));assert.equal(fs.readdirSync(path.join(dir,'videos')).length,1);
});

test('expired optional cover preserves the downloaded high tier without refreshing or replacing the video',async t=>{
 const source=await cdn(t,(req,res)=>{if(req.url==='/expired-cover'){res.writeHead(410);res.end('expired');}else respond(res,req.url.includes('video')?motion.mp4:motion.webp);});
 const d=(size,cover)=>({video:{play_addr:{width:size,height:size,url_list:[source.base+'/video-'+size]},dynamic_cover:photo(source.base+cover)}});
 const {base,dir}=await startServer(t,{detailSequence:[d(1080,'/expired-cover'),d(720,'/cover')]});await submit(base);const done=await settled(base);
 assert.equal(done.status,'done',done.error);assert.equal(done.refreshed,undefined);assert.equal(done.requestedQuality.width,1080);assert.equal(done.selectedQuality.width,1080);assert.equal(done.downgraded,false);assert.equal(done.coverSkipped,true);assert.match(done.mediaNotice,/动态封面.*跳过/);assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'var/resolve-test.json'))).calls,1);
});

test('fresh server recovers completed live group and deduplication from persisted history and media index',async t=>{
 const source=await cdn(t,(req,res)=>respond(res,req.url==='/photo'?still.png:motion.mp4));const detail={images:[{...photo(source.base+'/photo'),video:video(source.base+'/motion')}]};
 const first=await startServer(t,{detail});await submit(first.base);assert.equal((await settled(first.base)).status,'done');await delay(650);
 const history=JSON.parse(fs.readFileSync(path.join(first.dir,'var/history.json')));assert.equal('assets' in history[0],false);
 const second=await startServer(t,{history,detail});await fetch(second.base+'/api/settings',{method:'POST',body:JSON.stringify({saveDir:path.join(first.dir,'videos')})});
 const entry=(await listing(second.base))[0];assert.deepEqual(entry.files.map(f=>f.role),['live_image','live_video']);assert.equal((await submit(second.base)).body.duplicate,true);
});

test('active mixed group exposes counts only, no partial media or signed resource addresses',async t=>{
 let release;const source=await cdn(t,(req,res)=>{if(req.url==='/motion'){release=()=>respond(res,motion.mp4);}else respond(res,still.png);});
 const {base,dir}=await startServer(t,{detail:{images:[{...photo(source.base+'/photo'),video:video(source.base+'/motion')}]}});
 await submit(base);const progress=await settled(base,t=>t.completed===1&&typeof release==='function');
 assert.deepEqual(progress.files,[]);assert.equal('assets' in progress,false);assert.equal(JSON.stringify(progress).includes(source.base),false);assert.deepEqual(await listing(base),[]);
 await delay(600);assert.equal(fs.readFileSync(path.join(dir,'var/history.json'),'utf8').includes(source.base),false);release();assert.equal((await settled(base)).status,'done');
});

test('a static media group keeps its ownership index after deletion so extra user images never become a legacy album',async t=>{
 const source=await cdn(t,(req,res)=>respond(res,still.png));const {base,dir}=await startServer(t,{detail:{images:[photo(source.base+'/photo')]}});
 await submit(base);const done=await settled(base);const directory=path.join(dir,'videos',done.albumDir);fs.writeFileSync(path.join(directory,'user-photo.png'),still.png);
 const url=base+'/api/albums/'+encodeURIComponent(done.albumDir);
 assert.equal((await fetch(url,{method:'DELETE'})).status,200);assert.deepEqual(await listing(base),[]);
 assert.equal((await fetch(url,{method:'DELETE'})).status,200);assert.deepEqual(fs.readFileSync(path.join(directory,'user-photo.png')),still.png);
});
