#!/var/apps/nodejs_v22/target/bin/node
'use strict';
// CGI 入口：把 /cgi/ThirdParty/DouyinDL/index.cgi/<path> 转发给本机下载服务。
// 走飞牛自身的域名和端口，远程访问（FN Connect / 域名 / 反代）也能打开，应用仍使用自己的访问密钥会话，不信任客户端提供的飞牛用户 Header。

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 8866;
const env = process.env;
const out = process.stdout;

function reply(status, type, body, extra = '') {
  out.write(`Status: ${status}\r\nContent-Type: ${type}\r\n${extra}\r\n`);
  out.end(body);
}

const uri = env.REQUEST_URI || '/';
const pathOnly = uri.split('?')[0];
const idx = pathOnly.indexOf('index.cgi');
let rel = idx >= 0 ? pathOnly.slice(idx + 'index.cgi'.length) : '/';

// 没有结尾斜杠时补上，否则页面里的相对路径会解析错
if (rel === '') {
  const qs = env.QUERY_STRING ? '?' + env.QUERY_STRING : '';
  reply('302 Found', 'text/plain; charset=utf-8', '', `Location: ${pathOnly}/${qs}\r\n`);
  return;
}
if (rel.includes('..')) {
  reply('400 Bad Request', 'text/plain; charset=utf-8', 'Bad Request');
  return;
}

const headers = {};
// Bridge proof attests CGI transport metadata only; the application session is
// still mandatory. Never forward NAS cookies, client bridge headers or X-Trim-*.
try {
  const root = env.TRIM_PKGVAR || '/var/apps/DouyinDL/var';
  const key = fs.readFileSync(path.join(root, 'cgi-bridge.key'));
  headers['X-Dydl-Bridge'] = key.toString('hex');
  headers['X-Dydl-Secure'] = /^(on|1)$/i.test(env.HTTPS || '') || env.REQUEST_SCHEME === 'https' ? '1' : '0';
  headers['X-Dydl-Client'] = env.REMOTE_ADDR || 'cgi';
} catch (e) {}
if (env.HTTP_HOST) headers.Host = env.HTTP_HOST;
if (env.HTTP_ORIGIN) headers.Origin = env.HTTP_ORIGIN;
if (env.HTTP_X_DYDL_CSRF) headers['X-Dydl-Csrf'] = env.HTTP_X_DYDL_CSRF;
if (env.HTTP_AUTHORIZATION) headers.Authorization = env.HTTP_AUTHORIZATION;
const session = String(env.HTTP_COOKIE || '').split(';').map(s => s.trim()).find(s => /^douyindl_session=[A-Za-z0-9_-]+$/.test(s));
if (session) headers.Cookie = session;

if (env.CONTENT_TYPE) headers['Content-Type'] = env.CONTENT_TYPE;
if (env.CONTENT_LENGTH) headers['Content-Length'] = env.CONTENT_LENGTH;
if (env.HTTP_RANGE) headers['Range'] = env.HTTP_RANGE;

const req = http.request(
  {
    host: '127.0.0.1',
    port: PORT,
    method: env.REQUEST_METHOD || 'GET',
    path: rel + (env.QUERY_STRING ? '?' + env.QUERY_STRING : ''),
    headers,
  },
  (res) => {
    let head = `Status: ${res.statusCode} ${res.statusMessage || ''}\r\n`;
    for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition', 'cache-control', 'location']) {
      if (res.headers[k]) head += `${k}: ${res.headers[k]}\r\n`;
    }
    for (const cookie of res.headers['set-cookie'] || []) head += `Set-Cookie: ${cookie}\r\n`;
    for (const name of ['x-content-type-options', 'referrer-policy', 'x-frame-options']) if (res.headers[name]) head += `${name}: ${res.headers[name]}\r\n`;
    out.write(head + '\r\n');
    res.pipe(out);
  }
);
req.on('error', () => {
  reply('502 Bad Gateway', 'text/html; charset=utf-8',
    '<meta charset="utf-8"><p style="font-family:sans-serif">下载服务没有运行，请在应用中心启动「抖音下载」。</p>');
});

const len = Number(env.CONTENT_LENGTH) || 0;
if (len > 0) process.stdin.pipe(req);
else req.end();
