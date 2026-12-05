'use strict';

// Optional runtime discovery only. Never installs system packages or downloads executables.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

function candidates() {
  // An explicit administrator override must not silently fall back to a different binary.
  if (process.env.CHROMIUM) return [process.env.CHROMIUM];
  const app = process.env.TRIM_APPDEST || path.join(__dirname, '..');
  return [
    path.join(app, 'browser', 'chrome'),
    path.join(app, 'browser', 'chrome-headless-shell'),
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
  ];
}

function findChromium() {
  return candidates().find((p) => {
    try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch (e) { return false; }
  }) || '';
}

async function inspectChromium() {
  const binary = findChromium();
  const base = { platform: process.platform, arch: process.arch, path: binary };
  if (!binary) return {
    ...base, ready: false, code: 'missing',
    message: process.env.CHROMIUM
      ? '指定的 Chromium 不存在或不可执行，请管理员检查运行环境；可先使用下面的电脑书签方式。'
      : '尚未检测到 Chromium，粘贴链接和 iPhone 分享暂不可用。可先使用下面的电脑书签方式。',
  };
  try {
    const { stdout } = await execFileAsync(binary, ['--version'], {
      encoding: 'utf8', timeout: 5000, maxBuffer: 16384, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const version = stdout.trim();
    if (!/(Chromium|Chrome|HeadlessShell).*\d+\.\d+/i.test(version)) throw new Error('Unrecognized browser');
    return { ...base, ready: true, code: 'detected', version: version.slice(0, 200), message: '已检测到 Chromium，可使用粘贴链接下载。' };
  } catch (e) {
    return {
      ...base, ready: false, code: 'unusable',
      message: '找到了浏览器，但无法运行。请管理员检查 CPU 架构、执行权限和系统动态库；应用不会自动修改系统。',
    };
  }
}

module.exports = { findChromium, inspectChromium };
