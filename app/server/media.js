'use strict';

const { inspectImage } = require('./image-inspect');
const IMAGE_MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };
const VIDEO_CDN = /douyinvod|zjcdn|bytecdn|bytevcloud/;
const positive = v => Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0;

function videoCandidates(video = {}) {
  video = video || {};
  const tiers = (Array.isArray(video.bit_rate) ? video.bit_rate : []).map(t => ({ addr: t?.play_addr, bitRate: positive(t?.bit_rate) }));
  tiers.push({ addr: video.play_addr, bitRate: 0, width: video.width, height: video.height });
  const candidates = tiers.map(t => {
    const urls = httpUrls(t.addr?.url_list).sort((a, b) => Number(VIDEO_CDN.test(b)) - Number(VIDEO_CDN.test(a)));
    const width = positive(t.addr?.width || t.width), height = positive(t.addr?.height || t.height);
    return { urls, quality: { width, height, bitRate: t.bitRate, label: width && height ? `${width}×${height}` : '默认清晰度（尺寸未知）' } };
  }).filter(c => c.urls.length).sort((a, b) => (b.quality.width * b.quality.height - a.quality.width * a.quality.height) || b.quality.bitRate - a.quality.bitRate);
  const seen = new Set();
  return candidates.map(c => ({ ...c, urls: c.urls.filter(u => { if (seen.has(u)) return false; seen.add(u); return true; }) })).filter(c => c.urls.length);
}

function httpUrls(list) {
  return [...new Set((Array.isArray(list) ? list : []).filter(u => {
    try { return typeof u === 'string' && /^https?:$/.test(new URL(u).protocol); } catch (e) { return false; }
  }))];
}

function parseAwemeDetail(detail, id) {
  const common = { id: detail.aweme_id || id, title: detail.desc || '', author: detail.author?.nickname || '' };
  const source = detail.images ?? detail.image_post_info?.images;
  if (source != null && !Array.isArray(source)) throw new Error('图集图片数据格式异常');
  const coverUrls = httpUrls([...(detail.video?.animated_cover?.url_list || []), ...(detail.video?.dynamic_cover?.url_list || [])]);
  const cover = coverUrls.length ? { role: 'dynamic_cover', urls: coverUrls } : null;
  if (source?.length) {
    const assets = [], images = []; let live = false;
    source.forEach((image, index) => {
      const urls = httpUrls(image?.url_list), pair = String(index+1).padStart(3,'0');
      if (!urls.length) throw new Error(`图集第 ${index+1} 张没有可用图片地址`);
      const hasVideo = !!image?.video && Object.keys(image.video).length > 0;
      const markedLive = hasVideo || image.live_photo_type === 1 || image.clip_type === 5;
      const candidates = markedLive ? videoCandidates(image.video) : [];
      if (markedLive && !candidates.length) throw new Error(`第 ${index+1} 张实况图缺少配对短视频，不能只保存静态图片`);
      images.push({ urls });
      assets.push({ role: markedLive ? 'live_image' : 'image', pair, urls });
      if (markedLive) { live = true; assets.push({ role: 'live_video', pair, candidates }); }
    });
    if (cover) assets.push(cover);
    return { ...common, type: live ? 'live_album' : 'album', images, assets };
  }
  if (detail.aweme_type === 68) throw new Error('没有找到图集的静态图片，暂不支持此作品');
  const candidates = videoCandidates(detail.video), url = candidates[0]?.urls[0];
  if (!url) throw new Error('没有找到视频或静态图集地址，直播暂不支持');
  // Cover context is preserved even when its actual format is GIF. Never use a
  // dynamic cover as a substitute for the video or a live-photo motion track.
  return { ...common, type: 'video', url, candidates,
    assets: cover ? [{ role: 'video', candidates }, cover] : [] };
}

function unsupported(message) {
  return Object.assign(new Error(message), { code: 'UNSUPPORTED_IMAGE' });
}

// Compatibility API for callers that explicitly require a still image.
function imageExtension(file) {
  const info = inspectImage(file);
  if (info.animated || info.format === 'gif') throw unsupported('检测到 GIF/APNG/WebP 动图，需要按动图资源保存');
  return info.ext;
}

module.exports = { IMAGE_MIME, httpUrls, parseAwemeDetail, imageExtension, unsupported, videoCandidates };
