'use strict';
const fs = require('fs');

// Container validation only: preserve the downloaded bytes; do not flatten,
// transcode or infer animation from a URL suffix or Content-Type.
function inspectImage(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const read = (offset, length) => {
      if (length < 0 || offset < 0 || offset + length > size) throw new Error('图片文件不完整');
      const b = Buffer.alloc(length);
      if (fs.readSync(fd, b, 0, length, offset) !== length) throw new Error('图片文件不完整');
      return b;
    };
    const head = read(0, Math.min(size, 12));
    if (size >= 4 && head[0] === 255 && head[1] === 216 && head[2] === 255) {
      if (!read(size - 2, 2).equals(Buffer.from([255,217]))) throw new Error('JPEG 文件不完整');
      return { ext: '.jpg', format: 'jpeg', animated: false, frames: 1 };
    }
    if (/^GIF8[79]a$/.test(head.toString('ascii', 0, 6))) {
      const screen = read(6,7), width = screen.readUInt16LE(0), height = screen.readUInt16LE(2);
      if (!width || !height) throw new Error('GIF 尺寸无效');
      let pos = 13 + (screen[4] & 128 ? 3 * (2 << (screen[4] & 7)) : 0), frames = 0;
      function subBlocks() {
        let data = 0;
        for (;;) { const n = read(pos++,1)[0]; if (!n) return data; read(pos,n); pos += n; data += n; }
      }
      while (pos < size) {
        const marker = read(pos++,1)[0];
        if (marker === 0x3b) {
          if (!frames || pos !== size) throw new Error('GIF 内容无效');
          return { ext: '.gif', format: 'gif', animated: frames > 1, frames };
        }
        if (marker === 0x21) { read(pos++,1); subBlocks(); }
        else if (marker === 0x2c) {
          const image = read(pos,9); pos += 9;
          if (!image.readUInt16LE(4) || !image.readUInt16LE(6)) throw new Error('GIF 帧尺寸无效');
          if (image[8] & 128) pos += 3 * (2 << (image[8] & 7));
          const bits = read(pos++,1)[0];
          if (bits < 2 || bits > 8 || !subBlocks()) throw new Error('GIF 帧数据无效');
          frames++;
        } else throw new Error('GIF 数据块无效');
      }
      throw new Error('GIF 文件不完整');
    }
    if (head.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) {
      let pos=8, ihdr=false, data=false, animation=0, frames=0, sequence=0, frameData=false;
      while (pos + 12 <= size) {
        const h=read(pos,8), length=h.readUInt32BE(0), name=h.toString('ascii',4);
        if (length > size-pos-12) throw new Error('PNG 文件不完整');
        const payload=read(pos+8,length);
        if (!ihdr && (name !== 'IHDR' || length !== 13 || !payload.readUInt32BE(0) || !payload.readUInt32BE(4))) throw new Error('PNG 头部无效');
        ihdr=true;
        if (name==='acTL') {
          if (data || animation || length!==8 || !payload.readUInt32BE(0)) throw new Error('APNG 动画控制无效');
          animation=payload.readUInt32BE(0);
        }
        if (name==='fcTL') {
          if (!animation || length!==26 || payload.readUInt32BE(0)!==sequence++ || (frames && !frameData)) throw new Error('APNG 帧控制无效');
          if (!payload.readUInt32BE(4) || !payload.readUInt32BE(8)) throw new Error('APNG 帧尺寸无效');
          frames++; frameData=false;
        }
        if (name==='fdAT') {
          if (!animation || !frames || length<=4 || payload.readUInt32BE(0)!==sequence++) throw new Error('APNG 帧数据无效');
          frameData=true;
        }
        if (name==='IDAT') { if(length) data=true; if(frames)frameData=true; }
        pos+=length+12;
        if (name==='IEND') {
          if (length || !data || pos!==size || (animation && (frames!==animation || !frameData))) throw new Error('PNG/APNG 文件不完整');
          return { ext: '.png', format: animation ? 'apng' : 'png', animated: !!animation, frames: animation || 1 };
        }
      }
      throw new Error('PNG 文件不完整');
    }
    if (head.toString('ascii',0,4)==='RIFF' && head.toString('ascii',8,12)==='WEBP') {
      if (head.readUInt32LE(4)+8!==size) throw new Error('WebP 文件不完整');
      let pos=12, flag=false, anim=false, frames=0, data=false;
      while(pos+8<=size) {
        const h=read(pos,8), name=h.toString('ascii',0,4), length=h.readUInt32LE(4), end=pos+8+length;
        if(end>size)throw new Error('WebP 文件不完整');
        if(name==='VP8X'){ if(length!==10)throw new Error('WebP 扩展头无效'); flag=!!(read(pos+8,1)[0]&2); }
        if(name==='ANIM'){ if(length!==6 || anim)throw new Error('WebP 动画控制无效');anim=true; }
        if(name==='ANMF'){
          if(length<24)throw new Error('WebP 动画帧不完整');
          let sub=pos+24, found=false;
          while(sub+8<=end){ const chunk=read(sub,8), n=chunk.readUInt32LE(4), type=chunk.toString('ascii',0,4); if(sub+8+n>end)throw new Error('WebP 动画帧不完整'); if((type==='VP8 '||type==='VP8L')&&n)found=true; sub+=8+n+(n%2); }
          if(!found||sub!==end)throw new Error('WebP 动画帧无效'); frames++;
        }
        if((name==='VP8 '||name==='VP8L')&&length)data=true;
        pos=end+(length%2);
      }
      if(pos!==size || (flag||anim||frames ? !(flag&&anim&&frames) : !data))throw new Error('WebP 图片数据异常');
      return { ext: '.webp', format: 'webp', animated: flag, frames: frames||1 };
    }
    throw new Error('返回的不是支持的图片（JPEG、PNG/APNG、WebP、GIF），链接可能已失效');
  } finally { fs.closeSync(fd); }
}

function inspectMp4(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    function boxAt(offset, end) {
      if (offset + 8 > end) throw new Error('MP4 文件不完整');
      const b = Buffer.alloc(16);
      fs.readSync(fd, b, 0, Math.min(16, end-offset), offset);
      let length = b.readUInt32BE(0), header = 8;
      if (length === 1) {
        if (offset + 16 > end) throw new Error('MP4 文件不完整');
        length = Number(b.readBigUInt64BE(8)); header = 16;
      }
      if (length === 0) length = end-offset;
      if (!Number.isSafeInteger(length) || length < header || offset+length > end) throw new Error('MP4 文件不完整');
      return { type: b.toString('ascii',4,8), start: offset+header, end: offset+length };
    }
    function hasVideo(start, end, level = 0) {
      for (let pos=start; pos<end;) {
        const box = boxAt(pos,end);
        if ((level === 0 && box.type === 'trak') || (level === 1 && box.type === 'mdia')) {
          if (hasVideo(box.start,box.end,level+1)) return true;
        }
        if (level === 2 && box.type === 'hdlr' && box.end-box.start >= 12) {
          const handler = Buffer.alloc(4); fs.readSync(fd,handler,0,4,box.start+8);
          if (handler.toString('ascii') === 'vide') return true;
        }
        pos = box.end;
      }
      return false;
    }
    let pos=0, ftyp=false, video=false, mdat=false;
    while (pos < size) {
      const box = boxAt(pos,size);
      if (box.type === 'ftyp' && box.end-box.start >= 8) ftyp=true;
      if (box.type === 'moov') video=hasVideo(box.start,box.end) || video;
      if (box.type === 'mdat' && box.end > box.start) mdat=true;
      pos=box.end;
    }
    if (!ftyp || !video || !mdat) throw new Error('不是包含视频轨的完整 MP4 短视频');
    return { ext: '.mp4', format: 'mp4', animated: true };
  } finally { fs.closeSync(fd); }
}
module.exports = { inspectImage, inspectMp4 };
