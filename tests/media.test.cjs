'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { parseAwemeDetail, imageExtension } = require('../app/server/media');
const { findAwemeId } = require('../app/server/resolve');
const images = require('./fixtures/images.cjs');
const id = '7123456789012345678';
const photo = urls => ({ url_list: urls });

test('detail parser returns every static image in original order and retains per-image backup URLs', () => {
  const result = parseAwemeDetail({ aweme_id: id, desc: '图集', author: { nickname: '作者' }, images: [photo(['https://p1.example/a', 'https://p2.example/a']), photo(['https://p1.example/b']), photo(['https://p1.example/a'])] });
  assert.equal(result.type, 'album'); assert.equal(result.images.length, 3);
  assert.deepEqual(result.images.map(i => i.urls[0]), ['https://p1.example/a', 'https://p1.example/b', 'https://p1.example/a']);
  assert.equal(result.images[0].urls.length, 2); assert.equal(result.author, '作者');
});

test('detail parser rejects a missing image URL instead of silently returning fewer pictures', () => {
  assert.throws(() => parseAwemeDetail({ images: [photo(['https://p.example/1']), photo([])] }, id), /第 2 张/);
  assert.throws(() => parseAwemeDetail({ aweme_type: 68, images: [], video: { play_addr: { url_list: ['https://v.example/cover'] } } }, id), /静态图片/);
  assert.throws(() => parseAwemeDetail({ images: {} }, id), /格式异常/);
});

test('live or mixed albums are explicitly refused; empty video metadata is not mistaken for a live photo', () => {
  assert.throws(() => parseAwemeDetail({ images: [photo(['https://p.example/1']), { ...photo(['https://p.example/2']), video: { play_addr: { url_list: ['https://v.example/2'] } } }] }, id), /实况/);
  assert.equal(parseAwemeDetail({ images: [{ ...photo(['https://p.example/1']), video: {} }] }, id).type, 'album');
});

test('video detail selection is compatible and never uses a dynamic cover as an album image', () => {
  const result = parseAwemeDetail({ images: [], video: { play_addr: { url_list: ['https://other.example/v', 'https://v.douyinvod.com/v'] }, animated_cover: { url_list: ['https://other.example/animation.webp'] } } }, id);
  assert.equal(result.type, 'video'); assert.equal(result.url, 'https://v.douyinvod.com/v'); assert.equal(result.images, undefined);
  assert.throws(() => parseAwemeDetail({ video: { animated_cover: { url_list: ['https://x.example/cover'] } } }, id), /没有找到/);
});

test('note links and text still use the existing ID parser', async () => {
  assert.equal(await findAwemeId('分享图集 https://www.douyin.com/note/' + id), id);
});

test('image file inspection recognizes actual static JPEG, PNG and WebP without trusting extensions', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dydl-format-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [format, bytes] of Object.entries(images)) {
    const file = path.join(dir, 'wrong.mp4'); fs.writeFileSync(file, bytes);
    assert.equal(imageExtension(file), '.' + format);
  }
});

test('animated and malformed image bodies are rejected before an album is published', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dydl-static-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'image');
  const actl = Buffer.alloc(20); actl.writeUInt32BE(8); actl.write('acTL', 4);
  const apng = Buffer.concat([images.png.subarray(0, 33), actl, images.png.subarray(33)]);
  const vp8x = Buffer.alloc(18); vp8x.write('VP8X'); vp8x.writeUInt32LE(10, 4); vp8x[8] = 2;
  const animated = Buffer.concat([images.webp.subarray(0, 12), vp8x, images.webp.subarray(12)]); animated.writeUInt32LE(animated.length - 8, 4);
  for (const data of [Buffer.from('GIF89a'), apng, animated]) {
    fs.writeFileSync(file, data); assert.throws(() => imageExtension(file), e => e.code === 'UNSUPPORTED_IMAGE');
  }
  for (const data of [Buffer.from('<html>expired</html>'), images.png.subarray(0, 38), images.webp.subarray(0, 20), images.jpg.subarray(0, 20), Buffer.alloc(0)]) {
    fs.writeFileSync(file, data); assert.throws(() => imageExtension(file));
  }
});

test('note bookmark sends a share link without requiring or scraping a video element', () => {
  let target;
  const context = { location: { hostname: 'www.douyin.com', pathname: '/note/' + id, origin: 'https://www.douyin.com' }, window: { open: url => { target = url; return {}; } } };
  vm.createContext(context); vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/www/bookmarklet.js'), 'utf8'), context);
  context.douyinToNas('https://nas.example/cgi/ThirdParty/DouyinDL/index.cgi');
  assert.equal(new URL(target).searchParams.get('text'), 'https://www.douyin.com/note/' + id);
  assert.equal(new URL(target).pathname, '/cgi/ThirdParty/DouyinDL/index.cgi/add');
});
