'use strict';
const crypto = require('crypto');
const path = require('path');
const { privateSecret, readPrivate, writePrivate } = require('./private-files');
const SESSION_COOKIE = 'douyindl_session';
const equal = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a || '')).digest(), crypto.createHash('sha256').update(String(b || '')).digest());

function createAccess(root) {
  const keyFile = path.join(root, 'access-key.txt');
  let key = process.env.DOUYINDL_ACCESS_KEY;
  if (key && key.length < 24) throw new Error('DOUYINDL_ACCESS_KEY must contain at least 24 characters');
  if (!key) {
    try { key = readPrivate(keyFile).toString().trim(); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      key = crypto.randomBytes(32).toString('base64url'); writePrivate(keyFile, key + '\n');
    }
    if (key.length < 24) throw new Error('Invalid application access key file');
  }
  const bridge = privateSecret(root, 'cgi-bridge.key').toString('hex');
  const sessions = new Map(), attempts = new Map();
  function proxied(req) { return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && equal(req.headers['x-dydl-bridge'], bridge); }
  function secure(req) {
    return !!req.socket.encrypted || (proxied(req) && req.headers['x-dydl-secure'] === '1');
  }
  function local(req) {
    try { return !proxied(req) && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL('http://' + req.headers.host).hostname); }
    catch (e) { return false; }
  }
  function identity(req) {
    if (equal((req.headers.authorization || '').replace(/^Bearer /, ''), key) && /^Bearer /.test(req.headers.authorization || '')) return { bearer: true };
    const token = String(req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(SESSION_COOKIE + '='))?.slice(SESSION_COOKIE.length + 1);
    const session = token && sessions.get(token);
    if (session && session.expires > Date.now()) return { ...session, token };
    if (token) sessions.delete(token);
    return null;
  }
  function originAllowed(req) {
    if (!req.headers.origin) return true;
    try { const o = new URL(req.headers.origin); return ['http:', 'https:'].includes(o.protocol) && o.host === req.headers.host; } catch (e) { return false; }
  }
  function cookie(req, token, maxAge) {
    const base = proxied(req) ? '/cgi/ThirdParty/DouyinDL/index.cgi/' : '/';
    return `${SESSION_COOKIE}=${token}; Path=${base}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure(req) ? '; Secure' : ''}`;
  }
  function login(req, value) {
    const ip = proxied(req) ? String(req.headers['x-dydl-client'] || 'cgi') : req.socket.remoteAddress;
    const old = attempts.get(ip);
    if (old && old.until > Date.now() && old.count >= 5) return { error: '尝试过多，请 10 分钟后再试', status: 429 };
    if (!equal(value, key)) {
      if (attempts.size > 1000) attempts.clear();
      attempts.set(ip, { count: old && old.until > Date.now() ? old.count + 1 : 1, until: Date.now() + 600000 });
      return { error: '访问密钥不正确', status: 401 };
    }
    attempts.delete(ip);
    const token = crypto.randomBytes(32).toString('base64url'), csrf = crypto.randomBytes(24).toString('base64url');
    for (const [k, s] of sessions) if (s.expires <= Date.now()) sessions.delete(k);
    if (sessions.size >= 1000) sessions.delete(sessions.keys().next().value);
    sessions.set(token, { csrf, expires: Date.now() + 8 * 3600000 });
    return { csrf, cookie: cookie(req, token, 8 * 3600) };
  }
  function mutationAllowed(req, user) { return originAllowed(req) && (user.bearer || equal(req.headers['x-dydl-csrf'], user.csrf)); }
  function logout(req, user) { if (user.token) sessions.delete(user.token); return cookie(req, '', 0); }
  return { identity, originAllowed, mutationAllowed, login, logout, cookieTransport: req => secure(req) || local(req) };
}
module.exports = { createAccess, SESSION_COOKIE };
