'use strict';
const crypto = require('crypto');
const { privateSecret } = require('./private-files');

// No application login, session or access key. The bridge secret identifies
// our local CGI; its browser writes additionally require an automatic CSRF token.
function createRequestPolicy(root) {
  const bridge = privateSecret(root, 'cgi-bridge.key').toString('hex');
  // In memory only: restart invalidates cached page tokens, not user logins.
  const requestToken = crypto.randomBytes(32).toString('hex');
  const loopback = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  function proxied(req) {
    const value = req.headers['x-dydl-bridge'];
    if (!loopback(req) || typeof value !== 'string') return false;
    const supplied = Buffer.from(value);
    const expected = Buffer.from(bridge);
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  }
  function cookieTransport(req) {
    if (req.socket.encrypted || (proxied(req) && req.headers['x-dydl-secure'] === '1')) return true;
    try {
      return !proxied(req) && loopback(req) && ['127.0.0.1','localhost','[::1]'].includes(new URL('http://' + req.headers.host).hostname);
    } catch (e) { return false; }
  }
  function originAllowed(req) {
    if (!req.headers.origin) return true;
    try {
      const origin = new URL(req.headers.origin);
      return ['http:', 'https:'].includes(origin.protocol) && origin.host === req.headers.host;
    } catch (e) { return false; }
  }
  function writeAllowed(req) {
    if (!proxied(req)) return originAllowed(req);
    const value = req.headers['x-dydl-request-token'];
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) &&
      crypto.timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(requestToken, 'hex'));
  }
  return { cookieTransport, originAllowed, proxied, writeAllowed, requestToken };
}
module.exports = { createRequestPolicy };
