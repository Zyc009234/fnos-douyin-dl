'use strict';
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { IMAGE_MIME } = require('./media');
const { inspectImage, inspectMp4 } = require('./image-inspect');
const { downloadVideo } = require('./video-download');
const { fetchGif } = require('./gif');
const { readPrivate } = require('./private-files');
const PREFIXES = ['图集_','实况_','视频_','表情_'];
const ROLES = new Set(['image','live_image','live_video','video','dynamic_cover','gif','animation']);
const TYPES = new Set(['album','live_album','video','gif']);
const META = '.media.json';
const isGroup = name => PREFIXES.some(p=>name.startsWith(p));
const isImage = name => Object.hasOwn(IMAGE_MIME, path.extname(name).toLowerCase());
const isMedia = name => isImage(name) || path.extname(name).toLowerCase() === '.mp4';
const kinds = items => [...new Set(items.map(f=> f.role.startsWith('live_')?'live_photo': ['dynamic_cover','gif','animation'].includes(f.role)?f.role:null).filter(Boolean))];
function coverNotice(type) {
  const saved = type === 'video' ? '视频已保存' : type === 'live_album' ? '实况图片及配对短视频已完整保存' : '图集已保存';
  return saved + '，动态封面不可用，已跳过。';
}
function clearSavedMedia(task) {
  task.file = ''; task.files = []; task.completed = 0; task.mediaItems = []; task.mediaKinds = [];
  for (const key of ['albumDir', 'selectedQuality', 'downgraded', 'qualityNotice', 'coverSkipped', 'mediaNotice']) delete task[key];
}
function safeSavedFile(root, name) {
  if(typeof name!=='string'||name.includes('\\')||name.includes('\0')||path.isAbsolute(name))return null;
  const parts=name.split('/');
  if(!parts.length||parts.length>2||parts.some(s=>!s||s.startsWith('.')))return null;
  if(!isMedia(parts.at(-1))||(parts.length===2&&!isGroup(parts[0])))return null;
  let current=root;
  for(let i=0;i<parts.length;i++){
    current=path.join(current,parts[i]);
    try{const st=fs.lstatSync(current);if(st.isSymbolicLink()||(i<parts.length-1?!st.isDirectory():!st.isFile()))return null;}
    catch(e){if(e.code!=='ENOENT')return null;}
  }
  return current;
}
function groupData(root,name) {
  if(typeof name!=='string'||!isGroup(name)||/[\/\\\0]/.test(name))return null;
  const dir=path.join(root,name),st=fs.lstatSync(dir);
  if(!st.isDirectory()||st.isSymbolicLink())return null;
  let meta, recorded;
  try{
    const file=path.join(dir,META);
    if(fs.lstatSync(file).size>1024*1024)return null;
    meta=JSON.parse(readPrivate(file));
    if(meta.v!==1||!TYPES.has(meta.type)||!Array.isArray(meta.files)||!meta.files.length||meta.files.length>10000)return null;
    recorded=meta.files.map(f=>{
      if(!f||typeof f.name!=='string'||/[\/\\\0]/.test(f.name)||f.name.startsWith('.')||!isMedia(f.name)||!ROLES.has(f.role)|| (f.pair!=null&&!/^\d{3,}$/.test(f.pair)))throw new Error('媒体索引无效');
      // Whitelist metadata: signed URLs/Cookie can never leak from a sidecar.
      return {name:f.name,role:f.role,pair:f.pair||undefined,animated:!!f.animated,format:typeof f.format==='string'?f.format.replace(/[^a-z0-9]/gi,'').slice(0,8):undefined};
    });
    if(new Set(recorded.map(f=>f.name)).size!==recorded.length)return null;
  }catch(e){
    if(e.code!=='ENOENT'||!name.startsWith('图集_'))return null;
    recorded=fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isFile()&&!e.name.startsWith('.')&&isImage(e.name)).sort((a,b)=>a.name.localeCompare(b.name,'en',{numeric:true})).map(e=>({name:e.name,role:path.extname(e.name)==='.gif'?'gif':'image'}));
    meta={type:'album'};
  }
  const files=recorded.flatMap(f=>{
    const relative=name+'/'+f.name, file=safeSavedFile(root,relative);
    if(!file||!fs.existsSync(file))return [];
    const stat=fs.statSync(file);
    return [{...f,name:relative,type:isImage(f.name)?'image':'video',size:stat.size,mtime:stat.mtimeMs}];
  });
  return {type:meta.type,files,recorded,mediaKinds:kinds(files),incomplete:files.length!==recorded.length,
    ...(meta.coverSkipped === true ? {coverSkipped:true,mediaNotice:files.length===recorded.length?coverNotice(meta.type):'下载时已跳过不可用的动态封面。'} : {})};
}
function listSavedMedia(root) {
  const result=[];
  for(const e of fs.readdirSync(root,{withFileTypes:true})){
    if(e.name.startsWith('.'))continue;
    if(e.isFile()&&isMedia(e.name)){
      const st=fs.statSync(path.join(root,e.name));result.push({name:e.name,type:isImage(e.name)?'image':'video',role:path.extname(e.name)==='.gif'?'gif':undefined,size:st.size,mtime:st.mtimeMs});
    }else if(e.isDirectory()&&isGroup(e.name)){
      const data=groupData(root,e.name), files=data?.files;
      if(files?.length)result.push({name:e.name,type:'album',mediaType:data.type,mediaKinds:data.mediaKinds,incomplete:data.incomplete,
        ...(data.coverSkipped ? {coverSkipped:true,mediaNotice:data.mediaNotice} : {}),files,count:files.length,size:files.reduce((n,f)=>n+f.size,0),mtime:Math.max(...files.map(f=>f.mtime))});
    }
  }
  return result.sort((a,b)=>b.mtime-a.mtime);
}
function deleteAlbum(root,name) {
  const data=groupData(root,name);
  if(!data)throw new Error('媒体组目录无效');
  // Validate all paths before mutation, then remove only managed media. An
  // administrator's extra notes/images in the directory are not ours to delete.
  const files=data.files.map(f=>safeSavedFile(root,f.name));
  if(files.some(f=>!f))throw new Error('媒体文件路径无效');
  for(const file of files)fs.unlinkSync(file);
  const directory=path.join(root,name);
  // Keep the index when extra files remain. Removing it would turn a new static
  // group into a legacy album on the next listing and claim the user's extras.
  if (!fs.readdirSync(directory).some(n=>n!==META)) {
    fs.rmSync(path.join(directory,META),{force:true});
    try{fs.rmdirSync(directory);}catch(e){if(e.code!=='ENOTEMPTY')throw e;}
  }
  return {ok:true,message:fs.existsSync(path.join(root,name))?'媒体文件已删除；目录中的其他文件已保留。':'媒体组已删除。'};
}
async function fetchImage(asset,tmpPath,task) {
  const before=task.received;let lastError,requireGif=asset.role==='gif';
  for(const url of asset.urls){
    task.received=before;
    try{
      const options={headers:{'User-Agent':task.downloadUA||'Mozilla/5.0',Referer:'https://www.douyin.com/'},redirect:'follow',signal:AbortSignal.timeout(45000)};
      const res=await(asset.restrictedGif?fetchGif(url,options):fetch(url,options));
      if(!res.ok){await res.body?.cancel();throw Object.assign(new Error(`媒体下载失败：HTTP ${res.status}`),{code:[401,403,410].includes(res.status)?'MEDIA_URL_EXPIRED':'MEDIA_UNAVAILABLE'});}
      const type=(res.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
      if(type==='image/gif'&&asset.role!=='dynamic_cover')requireGif=true;
      if(type&&!['image/jpeg','image/png','image/apng','image/webp','image/gif','application/octet-stream',...(asset.role==='dynamic_cover'?['video/mp4']:[])].includes(type)){await res.body?.cancel();throw new Error('返回的不是支持的图片或动态封面');}
      const body=Readable.fromWeb(res.body);
      body.on('data',b=>{task.received+=b.length;if(task.received-before>64*1024*1024)body.destroy(new Error('单张图片或动态封面超过 64MB'));});
      await pipeline(body,fs.createWriteStream(tmpPath,{flags:'wx'}));
      let info;
      try{info=inspectImage(tmpPath);}catch(e){if(asset.role!=='dynamic_cover')throw e;info=inspectMp4(tmpPath);}
      if(asset.role==='dynamic_cover'&&!info.animated)throw new Error('动态封面返回了静态图，拒绝用静态图代替');
      if(asset.role==='live_image'&&(info.animated||info.format==='gif'))throw new Error('实况图缺少有效的静态配对图片');
      if(requireGif&&info.format!=='gif')throw new Error('GIF 表情没有返回原始 GIF，拒绝用静态图或其他格式代替');
      const role=asset.role==='image'?(info.format==='gif'?'gif':info.animated?'animation':'image'):asset.role;
      return {...info,role};
    }catch(e){fs.rmSync(tmpPath,{force:true});lastError=e;}
  }
  throw lastError||new Error('没有可用媒体地址');
}
function reserveDirectory(root,base,type) {
  const prefix=type==='live_album'?'实况_':type==='video'?'视频_':type==='gif'?'表情_':'图集_';
  for(let i=1;;i++){
    const dir=path.join(root,prefix+base+(i===1?'':` (${i})`));
    try{fs.mkdirSync(dir);return dir;}catch(e){if(e.code!=='EEXIST')throw e;}
  }
}
async function downloadAlbum(task,root,base,onProgress) {
  const stage=fs.mkdtempSync(path.join(root,'.douyindl-album-'));
  let destination,coverSkipped=false;const files=[];
  const assets=task.assets||task.images.map((image,i)=>({...image,role:'image',pair:String(i+1).padStart(3,'0')}));
  const width=Math.max(3,String(assets.length).length);
  try{
    for(let i=0;i<assets.length;i++){
      const asset=assets[i];
      try{
        let info,tmp;
        if(['video','live_video'].includes(asset.role)){
          const sub={tid:task.tid+'-'+i,videoCandidates:asset.candidates,downloadUA:task.downloadUA,requireMp4:true,requestedQuality:asset.role==='video'?task.requestedQuality:undefined,received:0};
          const before=task.received;
          const monitor=setInterval(()=>{task.received=before+sub.received;},100);
          try{await downloadVideo(sub,stage,'motion-'+i);tmp=path.join(stage,sub.file);if(asset.role==='live_video')inspectMp4(tmp);}
          finally{clearInterval(monitor);task.received=before+(sub.received||0);}
          info={ext:'.mp4',format:'mp4',animated:true,role:asset.role};
          if(asset.role==='video'){task.selectedQuality=sub.selectedQuality;task.requestedQuality=sub.requestedQuality;task.downgraded=sub.downgraded;}
          if(sub.qualityNotice)task.qualityNotice=(task.qualityNotice?task.qualityNotice+'；':'')+(asset.role==='live_video'?`实况 ${asset.pair}：`:'')+sub.qualityNotice;
        }else{
          tmp=path.join(stage,'current.part');
          const before=task.received;
          try{info=await fetchImage(asset,tmp,task);}
          catch(e){
            // Only the cover is optional. Still images, GIFs and live-photo
            // motion tracks must all succeed before their group is published.
            if(asset.role!=='dynamic_cover')throw e;
            task.received=before;coverSkipped=true;continue;
          }
        }
        const stem=asset.role==='dynamic_cover'?'cover':asset.pair||String(i+1).padStart(width,'0');
        const name=stem+info.ext;
        fs.renameSync(tmp,path.join(stage,name));
        files.push({name,role:info.role,pair:asset.pair,animated:info.animated,format:info.format});
        task.completed=files.length;onProgress();
      }catch(e){throw Object.assign(new Error(`第 ${i+1}/${assets.length} ${task.type==='album'?'张':'个资源'}下载失败：${e.message}；未保留不完整媒体组`),{code:e.code});}
    }
    fs.writeFileSync(path.join(stage,META),JSON.stringify({v:1,type:task.type,files,...(coverSkipped?{coverSkipped:true}:{})}),{flag:'wx',mode:0o600});
    destination=reserveDirectory(root,base,task.type);fs.renameSync(stage,destination);
    task.albumDir=path.basename(destination);task.files=files.map(f=>task.albumDir+'/'+f.name);
    task.mediaItems=files.map(f=>({...f,name:task.albumDir+'/'+f.name}));task.mediaKinds=kinds(files);task.total=task.received;
    task.itemCount=task.completed=files.length;
    if(coverSkipped){task.coverSkipped=true;task.mediaNotice=coverNotice(task.type);}
  }catch(e){fs.rmSync(stage,{recursive:true,force:true});if(destination){try{fs.rmdirSync(destination);}catch(ignored){}}clearSavedMedia(task);throw e;}
}
module.exports={safeSavedFile,listSavedMedia,deleteAlbum,downloadAlbum,clearSavedMedia};
