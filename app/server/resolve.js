'use strict';
// 分享链接解析：在 NAS 上用无头 Chromium 打开抖音电脑版作品页，截获页面自己发出的
// 作品详情请求（带抖音的签名），从响应里取视频或纯静态图集、文案和作者。
// 抖音的接口直接请求会被风控拦截，分享页也不再输出视频数据，所以只能借助真实浏览器。

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findChromium } = require('./browser');
const { parseAwemeDetail } = require('./media');
const { parseCookies, fail } = require('./cookie-store');

const TIMEOUT_MS = 30000;
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

// UA 里的版本号必须和 Chromium 实际版本一致，否则会被识别为自动化程序，接口返回空内容
let browserInfo = null;
function getBrowserInfo(bin) {
  if (browserInfo) return browserInfo;
  let full = '147.0.0.0';
  try {
    full = (execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 10000 }).match(/(\d+\.\d+\.\d+\.\d+)/) || [])[1] || full;
  } catch (e) {}
  const major = full.split('.')[0];
  browserInfo = {
    ua: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    meta: {
      brands: [
        { brand: 'Chromium', version: major },
        { brand: 'Google Chrome', version: major },
        { brand: 'Not.A/Brand', version: '99' },
      ],
      fullVersion: full,
      platform: 'Windows',
      platformVersion: '10.0.0',
      architecture: 'x86',
      model: '',
      mobile: false,
    },
  };
  return browserInfo;
}

// 从分享文案里找作品 ID：支持 v.douyin.com 短链、douyin.com/video/…、iesdouyin.com/share/video/…、modal_id=…
async function findAwemeId(text) {
  text = String(text || '');
  const direct = text.match(/(?:\/video\/|\/note\/|modal_id=|aweme_id=)(\d{15,20})/);
  if (direct) return direct[1];
  const link = text.match(/https?:\/\/[^\s"'<>，。！]*douyin\.com[^\s"'<>，。！]*/);
  if (!link) {
    const bare = text.trim().match(/^\d{15,20}$/);
    if (bare) return bare[0];
    throw new Error('没有找到抖音链接，请分享或复制抖音作品的链接');
  }
  // 短链接跳转到 iesdouyin.com/share/video/<id>/，只跟随跳转，不读取页面
  let url = link[0];
  for (let i = 0; i < 5; i++) {
    const m = url.match(/(?:\/video\/|\/note\/|modal_id=)(\d{15,20})/);
    if (m) return m[1];
    const res = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': MOBILE_UA }, signal: AbortSignal.timeout(10000) });
    const next = res.headers.get('location');
    if (!next) break;
    url = new URL(next, url).href;
  }
  throw new Error('无法从链接中识别作品，请确认是抖音视频的分享链接');
}

// 同一时间只开一个浏览器，避免占用过多内存
let chain = Promise.resolve();
function resolveAweme(awemeId, options = {}) {
  const job = chain.then(() => runBrowser(awemeId, options));
  chain = job.catch(() => {});
  return job;
}

// Validation and injection happen before the first Douyin navigation. Cookie
// values are never used in URLs, Chromium flags, console output or CDN headers.
async function configureBrowser(send, cookies, ua, meta, awemeId) {
  await send('Network.enable');
  await send('Emulation.setUserAgentOverride', { userAgent: ua, acceptLanguage: 'zh-CN,zh', platform: 'Win32', userAgentMetadata: meta });
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: "Object.defineProperty(navigator,'webdriver',{get:()=>undefined});window.chrome=window.chrome||{runtime:{}};",
  });
  if (cookies.length) await send('Network.setCookies', { cookies: parseCookies(JSON.stringify(cookies)) });
  await send('Page.navigate', { url: 'https://www.douyin.com/video/' + awemeId });
}

function detailResult(j, id, status = 200) {
  if (status === 401) throw fail('LOGIN_REQUIRED', '抖音要求重新登录，请更新 Cookie 后重试');
  if (status === 403 || /captcha|verify|验证码|风控/i.test(String(j.filter_detail?.detail_msg || j.status_msg || ''))) throw fail('DOUYIN_BLOCKED', '抖音风控或验证拦截，请在抖音完成验证后稍后重试；不能据此判断 Cookie 已过期');
  if (j.aweme_detail) return parseAwemeDetail(j.aweme_detail, id);
  if (/登录|log.?in|session.*expir|cookie.*expir/i.test(String(j.filter_detail?.detail_msg || j.status_msg || ''))) throw fail('LOGIN_REQUIRED', '抖音要求重新登录，请更新 Cookie 后重试');
  throw fail('DETAIL_UNAVAILABLE', '未获得作品详情，可能是作品不可见或接口限制，请稍后重试');
}

function runBrowser(awemeId, { cookies = [] } = {}) {
  const bin = findChromium();
  if (!bin) {
    return Promise.reject(new Error('Chromium 运行环境未就绪，无法解析分享链接。请在管理页查看「下载环境」并重新检测；也可使用电脑书签方式。'));
  }
  const { ua, meta } = getBrowserInfo(bin);
  const dir = fs.mkdtempSync(path.join(process.env.TRIM_PKGTMP || os.tmpdir(), 'dydl-cr-'));
  fs.chmodSync(dir, 0o700);
  const proc = spawn(bin, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--mute-audio', '--no-first-run',
    '--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', '--user-data-dir=' + dir, '--user-agent=' + ua,
    '--lang=zh-CN', '--window-size=1280,800', 'about:blank',
  ], { stdio: 'ignore' });

  let ws = null;
  let timer = null;
  const cleanup = () => {
    clearTimeout(timer);
    try { if (ws) ws.close(); } catch (e) {}
    const rm = () => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }, () => {});
    if (proc.exitCode === null) {
      proc.once('exit', rm);
      proc.kill('SIGKILL');
    } else rm();
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      cleanup();
      err ? reject(err) : resolve(val);
    };
    timer = setTimeout(() => finish(new Error('解析超时，请稍后再试')), TIMEOUT_MS);
    proc.on('error', (e) => finish(new Error('启动 Chromium 失败：' + e.message)));
    proc.on('exit', () => finish(new Error('Chromium 意外退出')));

    (async () => {
      // --remote-debugging-port=0 时，实际端口写在 DevToolsActivePort 文件里
      let port = 0;
      for (let i = 0; i < 80 && !port && !settled; i++) {
        await new Promise((r) => setTimeout(r, 125));
        try { port = Number(fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch (e) {}
      }
      if (!port) throw new Error('Chromium 启动失败');
      let page;
      for (let i = 0; i < 40 && !page; i++) {
        try { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page'); } catch (e) {}
        if (!page) await new Promise((r) => setTimeout(r, 125));
      }
      if (!page) throw new Error('Chromium 启动失败');

      ws = new WebSocket(page.webSocketDebuggerUrl);
      let seq = 0;
      const pending = {};
      const send = (method, params = {}) => new Promise((resolve, reject) => {
        const id = ++seq;
        pending[id] = { resolve, reject };
        ws.send(JSON.stringify({ id, method, params }));
      });
      const detailReqs = new Map();
      ws.onmessage = async (m) => {
        let d;
        try { d = JSON.parse(m.data); } catch (e) { return finish(new Error('Chromium 返回无效响应')); }
        if (d.id && pending[d.id]) {
          const wait = pending[d.id]; delete pending[d.id];
          // CDP errors may echo submitted Cookie parameters. Never expose them.
          if (d.error) wait.reject(new Error('Chromium 操作失败，无法安全注入或解析 Cookie，请检查浏览器版本'));
          else wait.resolve(d.result || {});
          return;
        }
        if (d.method === 'Network.responseReceived' && /^https:\/\/(www\.)?douyin\.com\/aweme\/v1\/web\/aweme\/detail\//.test(d.params.response.url)) {
          detailReqs.set(d.params.requestId, d.params.response.status);
          if (d.params.response.status === 403) return finish(fail('DOUYIN_BLOCKED', '抖音验证或风控拦截，请稍后重试；不能据此判断 Cookie 过期'));
          if (d.params.response.status === 401) return finish(fail('LOGIN_REQUIRED', '抖音要求重新登录，请更新 Cookie 后重试'));
        }
        if (d.method === 'Network.loadingFinished' && detailReqs.has(d.params.requestId)) {
          try {
            const response = await send('Network.getResponseBody', { requestId: d.params.requestId });
            const text = response.base64Encoded ? Buffer.from(response.body || '', 'base64').toString('utf8') : response.body || '';
            let j;
            try { j = JSON.parse(text); } catch (e) { return; }
            finish(null, { ...detailResult(j, awemeId, detailReqs.get(d.params.requestId)), downloadUA: ua });
          } catch (e) { finish(e); }
        }
      };
      await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('连接 Chromium 失败')); });
      await configureBrowser(send, cookies, ua, meta, awemeId);
    })().catch((e) => finish(e));
  });
}

module.exports = { findAwemeId, resolveAweme, findChromium, configureBrowser, detailResult };
