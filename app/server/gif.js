'use strict';
const crypto = require('crypto');
function gifUrl(value) {
  let url;
  try { url = new URL(value); } catch (e) { throw new Error('请填写抖音表情的完整资源地址'); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
      !['douyinpic.com','byteimg.com','pstatp.com','douyincdn.com'].some(domain => host === domain || host.endsWith('.'+domain))) throw new Error('GIF 表情只接受 HTTPS 抖音图片 CDN 资源地址');
  if ([...url.searchParams.keys()].some(k=>/^(cookie|sessionid|sid_guard|authorization)$/i.test(k))) throw new Error('不能在资源地址中携带登录 Cookie');
  url.hash=''; return url.href;
}
function gifInfo(value) {
  const url=gifUrl(value);
  return { type:'gif', title:'GIF 表情', sourceKey:crypto.createHash('sha256').update(url).digest('hex'), assets:[{role:'gif', urls:[url], restrictedGif:true}] };
}
async function fetchGif(url, options) {
  for(let n=0;n<6;n++){
    const safe=gifUrl(url), res=await fetch(safe,{...options,redirect:'manual'});
    if([301,302,303,307,308].includes(res.status)){
      const next=res.headers.get('location'); await res.body?.cancel();
      if(!next)throw new Error('GIF 表情重定向无效');
      url=new URL(next,safe).href;
    }else return res;
  }
  throw new Error('GIF 表情重定向次数过多');
}
module.exports={gifUrl,gifInfo,fetchGif};
