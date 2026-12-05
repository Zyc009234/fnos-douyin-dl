'use strict';

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { IMAGE_MIME, imageExtension, unsupported } = require('./media');

const ALBUM_PREFIX = '图集_';
const isImage = name => Object.hasOwn(IMAGE_MIME, path.extname(name).toLowerCase());
const isMedia = name => isImage(name) || path.extname(name).toLowerCase() === '.mp4';

function safeSavedFile(root, name) {
  if (typeof name !== 'string' || name.includes('\\') || name.includes('\0') || path.isAbsolute(name)) return null;
  const parts = name.split('/');
  if (!parts.length || parts.length > 2 || parts.some(s => !s || s.startsWith('.'))) return null;
  if (!isMedia(parts.at(-1)) || (parts.length === 2 && (!parts[0].startsWith(ALBUM_PREFIX) || !isImage(parts[1])))) return null;
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    try {
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink() || (i < parts.length - 1 ? !st.isDirectory() : !st.isFile())) return null;
    } catch (e) { if (e.code !== 'ENOENT') return null; }
  }
  return current;
}

function albumImages(root, name) {
  if (!name.startsWith(ALBUM_PREFIX) || name.includes('/') || name.includes('\\') || name.includes('\0')) return null;
  const dir = path.join(root, name);
  if (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink()) return null;
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isFile() && !e.name.startsWith('.') && isImage(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
    .map(e => {
      const st = fs.statSync(path.join(dir, e.name));
      return { name: name + '/' + e.name, type: 'image', size: st.size, mtime: st.mtimeMs };
    });
}

function listSavedMedia(root) {
  const result = [];
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    if (e.isFile() && isMedia(e.name)) {
      const st = fs.statSync(path.join(root, e.name));
      result.push({ name: e.name, type: isImage(e.name) ? 'image' : 'video', size: st.size, mtime: st.mtimeMs });
    } else if (e.isDirectory() && e.name.startsWith(ALBUM_PREFIX)) {
      const files = albumImages(root, e.name);
      if (files?.length) result.push({ name: e.name, type: 'album', files, count: files.length,
        size: files.reduce((n, f) => n + f.size, 0), mtime: Math.max(...files.map(f => f.mtime)) });
    }
  }
  return result.sort((a, b) => b.mtime - a.mtime);
}

function deleteAlbum(root, name) {
  const files = albumImages(root, name);
  if (!files) throw new Error('图集目录无效');
  for (const f of files) {
    const file = safeSavedFile(root, f.name);
    if (!file) throw new Error('图集文件路径无效');
    fs.unlinkSync(file);
  }
  try { fs.rmdirSync(path.join(root, name)); } catch (e) { if (e.code !== 'ENOTEMPTY') throw e; }
  return { ok: true, message: fs.existsSync(path.join(root, name)) ? '图片已删除；目录中的其他文件已保留。' : '图集已删除。' };
}

async function fetchImage(image, tmpPath, task) {
  let lastError;
  const received = task.received;
  for (const url of image.urls) {
    task.received = received;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.douyin.com/' },
        redirect: 'follow', signal: AbortSignal.timeout(45000),
      });
      if (!res.ok) { await res.body?.cancel(); throw new Error(`图片下载失败：HTTP ${res.status}`); }
      const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (type === 'image/gif') { await res.body?.cancel(); throw unsupported('GIF 暂不支持，本次仅支持静态图集'); }
      if (type && !['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'].includes(type)) { await res.body?.cancel(); throw new Error('返回的不是支持的静态图片'); }
      const body = Readable.fromWeb(res.body);
      body.on('data', b => { task.received += b.length; });
      await pipeline(body, fs.createWriteStream(tmpPath, { flags: 'wx' }));
      return imageExtension(tmpPath);
    } catch (e) {
      fs.rmSync(tmpPath, { force: true });
      lastError = e;
      if (e.code === 'UNSUPPORTED_IMAGE') throw e;
    }
  }
  throw lastError || new Error('没有可用图片地址');
}

function reserveDirectory(root, base) {
  for (let i = 1; ; i++) {
    const dir = path.join(root, ALBUM_PREFIX + base + (i === 1 ? '' : ` (${i})`));
    try { fs.mkdirSync(dir); return dir; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
}

async function downloadAlbum(task, root, base, onProgress) {
  const stage = fs.mkdtempSync(path.join(root, '.douyindl-album-'));
  let destination;
  const files = [];
  const width = Math.max(3, String(task.images.length).length);
  try {
    for (let i = 0; i < task.images.length; i++) {
      try {
        const tmp = path.join(stage, 'current.part');
        const ext = await fetchImage(task.images[i], tmp, task);
        const name = String(i + 1).padStart(width, '0') + ext;
        fs.renameSync(tmp, path.join(stage, name));
        files.push(name);
        task.completed = files.length;
        onProgress();
      } catch (e) { throw new Error(`第 ${i + 1}/${task.images.length} 张下载失败：${e.message}；未保留不完整图集`); }
    }
    // Reserve without overwriting an existing album; publish the complete group
    // in a single rename on the same filesystem. Nothing reads the hidden stage.
    destination = reserveDirectory(root, base);
    fs.renameSync(stage, destination);
    task.albumDir = path.basename(destination);
    task.files = files.map(name => task.albumDir + '/' + name);
    task.total = task.received;
  } catch (e) {
    fs.rmSync(stage, { recursive: true, force: true });
    if (destination) { try { fs.rmdirSync(destination); } catch (ignored) {} }
    task.completed = 0;
    throw e;
  }
}

module.exports = { safeSavedFile, listSavedMedia, deleteAlbum, downloadAlbum };
