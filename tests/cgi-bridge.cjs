'use strict';
// Run the checked-in CGI against the real backend, while simulating fnOS's
// observed Host rewrite. Only the local test port is substituted.
const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), vm = require('node:vm');
const { Writable } = require('node:stream');
const { root } = require('./helpers.cjs');
async function startCgiBridge(t, backend, { secure = false, port = 0 } = {}) {
  const code = fs.readFileSync(path.join(root, 'app/ui/index.cgi'), 'utf8').replace(/^#!.*\n/, '');
  const forwarded = [];
  const server = http.createServer((req, res) => {
    let head = Buffer.alloc(0), started = false;
    const out = new Writable({
      write(chunk, enc, done) {
        if (!started) {
          head = Buffer.concat([head, chunk]); const at = head.indexOf('\r\n\r\n');
          if (at < 0) return done();
          const lines = head.subarray(0, at).toString().split('\r\n');
          const status = Number(lines.shift().split(' ')[1]), headers = {};
          for (const line of lines) { const i = line.indexOf(':'); headers[line.slice(0, i)] = line.slice(i + 1).trim(); }
          res.writeHead(status, headers); started = true; res.write(head.subarray(at + 4)); head = Buffer.alloc(0);
        } else res.write(chunk);
        done();
      },
      final(done) { res.end(); done(); },
    });
    out.on('error', () => res.destroy());
    const bridgeHttp = { request(options, callback) {
      forwarded.push({ method: options.method, path: options.path, host: options.headers.Host, origin: options.headers.Origin,
        tokenPresent: !!options.headers['X-Dydl-Request-Token'], cookiePresent: !!options.headers.Cookie,
        authorizationPresent: !!options.headers.Authorization });
      return http.request({ ...options, port: new URL(backend.base).port }, callback);
    } };
    vm.runInNewContext('(function(){' + code + '\n})();', {
      require: name => name === 'http' ? bridgeHttp : require(name), Buffer,
      process: { env: { TRIM_PKGVAR: path.join(backend.dir, 'var'), REQUEST_URI: req.url, QUERY_STRING: req.url.split('?')[1] || '',
        REQUEST_METHOD: req.method, HTTP_HOST: 'localhost', HTTP_ORIGIN: req.headers.origin || '',
        CONTENT_TYPE: req.headers['content-type'] || '', CONTENT_LENGTH: req.headers['content-length'] || '',
        HTTP_X_DYDL_REQUEST_TOKEN: req.headers['x-dydl-request-token'] || '', HTTP_COOKIE: req.headers.cookie || '',
        HTTP_AUTHORIZATION: req.headers.authorization || '', HTTP_X_DYDL_BRIDGE: req.headers['x-dydl-bridge'] || '',
        HTTPS: secure ? 'on' : 'off' }, stdin: req, stdout: out },
    });
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { base: 'http://127.0.0.1:' + server.address().port + '/cgi/ThirdParty/DouyinDL/index.cgi/', forwarded };
}
module.exports = { startCgiBridge };
