'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { privateSecret, readPrivate, writePrivate } = require('./private-files');
const AUTH_NAMES = new Set(['sessionid', 'sessionid_ss', 'sid_guard', 'sid_tt']);
const fail = (code, message) => Object.assign(new Error(message), { code });

function parseCookies(raw, now = Date.now()) {
  if (typeof raw !== 'string' || !raw.trim() || Buffer.byteLength(raw) > 32768) throw fail('COOKIE_INPUT', '请导入不超过 32KB 的抖音 Cookie');
  let input;
  if (raw.trim().startsWith('[')) {
    try { input = JSON.parse(raw); } catch (e) { throw fail('COOKIE_INPUT', 'Cookie JSON 格式无效'); }
  } else {
    if (/[\r\n]/.test(raw)) throw fail('COOKIE_INPUT', 'Cookie 请求头不能包含换行');
    input = raw.trim().replace(/^Cookie:\s*/i, '').split(';').filter(s => s.trim()).map(part => {
      const at = part.indexOf('=');
      return { name: part.slice(0, at).trim(), value: at < 0 ? null : part.slice(at + 1).trim(), domain: '.douyin.com' };
    });
  }
  if (!Array.isArray(input) || !input.length || input.length > 128) throw fail('COOKIE_INPUT', 'Cookie 数量或格式无效');
  const result = new Map(); let expired = false;
  for (const item of input) {
    if (!item || typeof item.name !== 'string' || !/^[!#$%&'*+.^_`|~\w-]+$/.test(item.name) || typeof item.value !== 'string' || !/^[\x21-\x7e]*$/.test(item.value) || /[;,]/.test(item.value)) throw fail('COOKIE_INPUT', 'Cookie 名称或内容格式无效');
    const domain = String(item.domain || '.douyin.com').toLowerCase();
    if (!/^\.?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*douyin\.com$/.test(domain) || !(domain.replace(/^\./, '') === 'douyin.com' || domain.replace(/^\./, '').endsWith('.douyin.com'))) throw fail('COOKIE_DOMAIN', '只接受 douyin.com 域及其子域的 Cookie');
    if (AUTH_NAMES.has(item.name) && !item.value) throw fail('COOKIE_INPUT', '登录 Cookie 内容不能为空');
    const cookie = { name: item.name, value: item.value, domain, path: item.path || '/', secure: true, httpOnly: item.httpOnly == null ? AUTH_NAMES.has(item.name) : !!item.httpOnly };
    if (typeof cookie.path !== 'string' || !cookie.path.startsWith('/') || /[\x00-\x20\x7f]/.test(cookie.path)) throw fail('COOKIE_INPUT', 'Cookie 路径无效');
    const expiry = item.expirationDate ?? item.expires;
    if (expiry != null && expiry !== -1 && !item.session) {
      if (typeof expiry !== 'number' || !Number.isFinite(expiry)) throw fail('COOKIE_INPUT', 'Cookie 过期时间必须为 Unix 秒数');
      if (expiry * 1000 <= now) { if (AUTH_NAMES.has(cookie.name)) expired = true; continue; }
      cookie.expires = expiry;
    }
    if (['Strict', 'Lax', 'None'].includes(item.sameSite)) cookie.sameSite = item.sameSite;
    result.set(domain + '\n' + cookie.path + '\n' + cookie.name, cookie);
  }
  const cookies = [...result.values()];
  if (!cookies.length || (expired && !cookies.some(c => AUTH_NAMES.has(c.name)))) throw fail('COOKIE_EXPIRED', '登录 Cookie 已过期，请在抖音重新登录后再导入');
  return cookies;
}

function createCookieStore(root) {
  const key = privateSecret(root, 'cookie-encryption.key'), file = path.join(root, 'cookies.enc.json');
  let data = null;
  function persist() {
    if (!data) { fs.rmSync(file, { force: true }); return; }
    const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    writePrivate(file, JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), body: body.toString('base64') }));
  }
  try {
    const e = JSON.parse(readPrivate(file));
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(e.iv, 'base64')); decipher.setAuthTag(Buffer.from(e.tag, 'base64'));
    data = JSON.parse(Buffer.concat([decipher.update(Buffer.from(e.body, 'base64')), decipher.final()]).toString());
    data.cookies = parseCookies(JSON.stringify(data.cookies));
  } catch (e) {
    if (e.code !== 'ENOENT') data = { revision: crypto.randomUUID(), cookies: [], state: e.code === 'COOKIE_EXPIRED' ? 'expired' : 'unreadable', importedAt: null };
  }
  function expired() { return data?.cookies.some(c => AUTH_NAMES.has(c.name) && c.expires && c.expires * 1000 <= Date.now()); }
  function status() {
    return { configured: !!data, state: !data ? 'none' : expired() ? 'expired' : data.state, count: data?.cookies.length || 0,
      importedAt: data?.importedAt || null, lastUsedAt: data?.lastUsedAt || null, hasLoginCookie: !!data?.cookies.some(c => AUTH_NAMES.has(c.name)),
      message: '导入和解析成功均不能证明登录态持续有效；遇到登录提示需在抖音重新登录后替换 Cookie。' };
  }
  function snapshot() {
    if (!data) return { cookies: [], revision: null };
    if (expired() || ['expired', 'needs_login', 'unreadable'].includes(data.state)) throw fail('COOKIE_EXPIRED', 'Cookie 已过期或需要重新登录，请更新 Cookie，或明确选择匿名下载');
    return { revision: data.revision, cookies: data.cookies.filter(c => !c.expires || c.expires * 1000 > Date.now()).map(c => ({ ...c })) };
  }
  function record(revision, state) {
    if (!data || data.revision !== revision) return;
    data.lastUsedAt = Date.now(); data.state = state; persist();
  }
  return { status, snapshot, record,
    import: raw => { const cookies = parseCookies(raw); data = { revision: crypto.randomUUID(), cookies, state: 'unverified', importedAt: Date.now() }; persist(); return status(); },
    clear: () => { data = null; persist(); return status(); } };
}
module.exports = { parseCookies, createCookieStore, AUTH_NAMES, fail };
