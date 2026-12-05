'use strict';
const zlib=require('node:zlib'),fs=require('node:fs'),path=require('node:path');
const still=require('./images.cjs');
// Independently constructed, valid two-frame 1×1 images. No remote account or
// network dependency. tiny.mp4 is the WPT 2x2-green.mp4 sample; see ATTRIBUTION.md.
const screen=Buffer.from('47494638396101000100800000000000ffffff','hex');
const loop=Buffer.from('21ff0b4e45545343415045322e300301000000','hex');
const frame=pixel=>Buffer.from('21f904080a0000002c0000000001000100000202'+(pixel?'4c':'44')+'0100','hex');
exports.gif=Buffer.concat([screen,loop,frame(0),frame(1),Buffer.from([0x3b])]);
const crc=b=>{let c=0xffffffff;for(const n of b){c^=n;for(let i=0;i<8;i++)c=(c>>>1)^((c&1)?0xedb88320:0);}return(c^0xffffffff)>>>0;};
const chunk=(type,bytes)=>{const name=Buffer.from(type),b=Buffer.alloc(bytes.length+12);b.writeUInt32BE(bytes.length);name.copy(b,4);bytes.copy(b,8);b.writeUInt32BE(crc(Buffer.concat([name,bytes])),b.length-4);return b;};
const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(1,0);ihdr.writeUInt32BE(1,4);ihdr[8]=8;ihdr[9]=6;
const actl=Buffer.alloc(8);actl.writeUInt32BE(2);
const control=seq=>{const b=Buffer.alloc(26);b.writeUInt32BE(seq);b.writeUInt32BE(1,4);b.writeUInt32BE(1,8);b.writeUInt16BE(1,20);b.writeUInt16BE(2,22);return b;};
const dat=pixel=>zlib.deflateSync(Buffer.from([0,...pixel]));
const fdat=Buffer.concat([Buffer.from([0,0,0,2]),dat([0,0,255,255])]);
exports.apng=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',ihdr),chunk('acTL',actl),chunk('fcTL',control(0)),chunk('IDAT',dat([255,0,0,255])),chunk('fcTL',control(1)),chunk('fdAT',fdat),chunk('IEND',Buffer.alloc(0))]);
const riffChunk=(type,bytes)=>{const b=Buffer.alloc(8+bytes.length+bytes.length%2);b.write(type);b.writeUInt32LE(bytes.length,4);bytes.copy(b,8);return b;};
const vp8x=Buffer.alloc(10);vp8x[0]=2;
const aframe=()=>{const header=Buffer.alloc(16);header.writeUIntLE(500,12,3);header[15]=2;return riffChunk('ANMF',Buffer.concat([header,still.webp.subarray(12)]));};
const content=Buffer.concat([Buffer.from('WEBP'),riffChunk('VP8X',vp8x),riffChunk('ANIM',Buffer.alloc(6)),aframe(),aframe()]);
const header=Buffer.alloc(8);header.write('RIFF');header.writeUInt32LE(content.length,4);
exports.webp=Buffer.concat([header,content]);
exports.mp4=fs.readFileSync(path.join(__dirname,'tiny.mp4'));
