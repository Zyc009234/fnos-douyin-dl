'use strict';
// Integration fixture: only the external Douyin lookup is replaced. The real
// HTTP routes, ID parser, queue, downloader, persistence and filesystem run.
const resolve = require('../../app/server/resolve');
let calls = 0;
resolve.resolveAweme = async (id, options = {}) => {
  const fs = require('node:fs'), path = require('node:path');
  const file = path.join(process.env.TRIM_PKGVAR, 'resolve-test.json');
  fs.writeFileSync(file, JSON.stringify({ calls: ++calls, cookieCount: options.cookies?.length || 0 }));
  if (process.env.TEST_RESOLVE_DELAY) await new Promise(r => setTimeout(r, Number(process.env.TEST_RESOLVE_DELAY)));
  if (process.env.TEST_RESOLVE_ERROR) throw Object.assign(new Error('模拟登录或风控失败'), { code: process.env.TEST_RESOLVE_ERROR });
  const sequence = process.env.TEST_DETAIL_SEQUENCE && JSON.parse(process.env.TEST_DETAIL_SEQUENCE);
  const detail = sequence ? sequence[Math.min(calls - 1, sequence.length - 1)] : process.env.TEST_AWEME_DETAIL && JSON.parse(process.env.TEST_AWEME_DETAIL);
  return detail ? require('../../app/server/media').parseAwemeDetail(detail, id)
    : { id, url: process.env.TEST_MEDIA_URL, title: '回归测试视频', author: '测试作者' };
};
if (process.env.TEST_GIF_ORIGIN) {
  const native = global.fetch;
  global.fetch = (url, options) => native(String(url).replace('https://p3.douyinpic.com', process.env.TEST_GIF_ORIGIN), options);
}
require('../../app/server/server');
