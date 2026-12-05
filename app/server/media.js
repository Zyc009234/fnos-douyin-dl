'use strict';

const fs = require('fs');
const IMAGE_MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const VIDEO_CDN = /douyinvod|zjcdn|bytecdn|bytevcloud/;
const positive = v => Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0;

function videoCandidates(video = {}) {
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
  if (detail.images != null && !Array.isArray(detail.images)) throw new Error('图集图片数据格式异常');
  if (detail.images?.length) {
    const images = detail.images.map((image, index) => {
      // Do not turn a live photo into a misleading, apparently complete static album.
      if (image?.video && Object.keys(image.video).length) throw new Error('这是含实况图的作品，本次仅支持纯静态图集');
      const urls = httpUrls(image?.url_list);
      if (!urls.length) throw new Error(`图集第 ${index + 1} 张没有可用图片地址`);
      return { urls };
    });
    return { ...common, type: 'album', images };
  }
  if (detail.aweme_type === 68) throw new Error('没有找到图集的静态图片，暂不支持此作品');
  const candidates = videoCandidates(detail.video);
  const url = candidates[0]?.urls[0];
  if (!url) throw new Error('没有找到视频或静态图集地址，直播暂不支持');
  return { ...common, type: 'video', url, candidates };
}

function unsupported(message) {
  return Object.assign(new Error(message), { code: 'UNSUPPORTED_IMAGE' });
}

// Inspect the downloaded bytes, not a signed URL's suffix. This does not decode
// pixels; the browser renders them. Walk container headers without loading the
// full image in memory, and reject animated PNG/WebP instead of losing frames.
function imageExtension(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const read = (offset, length) => {
      const b = Buffer.alloc(length);
      if (offset < 0 || offset + length > size || fs.readSync(fd, b, 0, length, offset) !== length) throw new Error('图片文件不完整');
      return b;
    };
    const head = read(0, Math.min(12, size));
    if (size >= 4 && head[0] === 255 && head[1] === 216 && head[2] === 255) {
      if (!read(size - 2, 2).equals(Buffer.from([255, 217]))) throw new Error('JPEG 文件不完整');
      return '.jpg';
    }
    if (head.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
      let pos = 8, data = false, ihdr = false;
      while (pos + 12 <= size) {
        const chunk = read(pos, 8), length = chunk.readUInt32BE(0), name = chunk.toString('ascii', 4);
        if (length > size - pos - 12) throw new Error('PNG 文件不完整');
        if (!ihdr && (name !== 'IHDR' || length !== 13)) throw new Error('PNG 头部异常');
        if (name === 'acTL') throw unsupported('检测到 APNG 动图，本次仅支持静态图片');
        ihdr = true;
        if (name === 'IDAT') data = true;
        if (name === 'IEND' && length === 0 && data) return '.png';
        pos += length + 12;
      }
      throw new Error('PNG 文件不完整');
    }
    if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') {
      if (head.readUInt32LE(4) + 8 !== size) throw new Error('WebP 文件不完整');
      let pos = 12, data = false;
      while (pos + 8 <= size) {
        const chunk = read(pos, 8), name = chunk.toString('ascii', 0, 4), length = chunk.readUInt32LE(4);
        if (length > size - pos - 8) throw new Error('WebP 文件不完整');
        if (name === 'ANIM' || name === 'ANMF' || (name === 'VP8X' && length > 0 && (read(pos + 8, 1)[0] & 2))) {
          throw unsupported('检测到 WebP 动图，本次仅支持静态图片');
        }
        if (name === 'VP8 ' || name === 'VP8L') data = length > 0;
        pos += 8 + length + (length % 2);
      }
      if (data && pos === size) return '.webp';
      throw new Error('WebP 图片数据异常');
    }
    if (/^GIF8/.test(head.toString('ascii'))) throw unsupported('GIF 暂不支持，本次仅下载 JPEG、PNG、静态 WebP');
    throw new Error('返回的不是支持的静态图片（JPEG、PNG、WebP），链接可能已失效');
  } finally { fs.closeSync(fd); }
}

module.exports = { IMAGE_MIME, httpUrls, parseAwemeDetail, imageExtension, unsupported, videoCandidates };
