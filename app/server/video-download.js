'use strict';
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { inspectMp4 } = require('./image-inspect');

async function downloadVideo(task, dir, base) {
  const candidates = task.videoCandidates?.length ? task.videoCandidates : [{ urls: [task.videoUrl], quality: { label: '默认清晰度（尺寸未知）', width: 0, height: 0, bitRate: 0 } }];
  let expired = false;
  task.requestedQuality ||= candidates[0].quality;
  const tmp = path.join(dir, '.douyindl-video-' + task.tid + '.part');
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    for (const url of candidate.urls) {
      task.received = 0; task.total = 0;
      try {
        const res = await fetch(url, {
          // Never forward the imported Douyin Cookie to a CDN or redirect target.
          headers: { 'User-Agent': task.downloadUA || 'Mozilla/5.0', Referer: 'https://www.douyin.com/' },
          redirect: 'follow', signal: AbortSignal.timeout(60000),
        });
        if (!res.ok) { if ([401, 403, 410].includes(res.status)) expired = true; await res.body?.cancel(); throw new Error('视频地址不可用'); }
        const type = (res.headers.get('content-type') || '').split(';')[0].toLowerCase();
        if (type && !['video/mp4', 'application/octet-stream'].includes(type)) { await res.body?.cancel(); throw new Error('不是可下载的 MP4'); }
        task.total = Number(res.headers.get('content-length')) || 0;
        const body = Readable.fromWeb(res.body);
        body.on('data', b => { task.received += b.length; });
        await pipeline(body, fs.createWriteStream(tmp, { flags: 'wx' }));
        if (!task.received) throw new Error('视频内容为空');
        if (task.requireMp4) inspectMp4(tmp);
        let final = path.join(dir, base + '.mp4');
        for (let n = 2; fs.existsSync(final); n++) final = path.join(dir, `${base} (${n}).mp4`);
        fs.renameSync(tmp, final);
        task.file = path.basename(final); task.files = [task.file]; task.completed = 1;
        task.selectedQuality = candidate.quality;
        task.downgraded = i > 0 || candidate.quality.width * candidate.quality.height < task.requestedQuality.width * task.requestedQuality.height || (candidate.quality.width * candidate.quality.height === task.requestedQuality.width * task.requestedQuality.height && candidate.quality.bitRate < task.requestedQuality.bitRate);
        if (task.downgraded) task.qualityNotice = '更高清地址不可用，已降级至 ' + candidate.quality.label;
        return;
      } catch (e) { fs.rmSync(tmp, { force: true }); }
    }
  }
  throw Object.assign(new Error('所有视频地址均不可用，请重新解析；这不等于 Cookie 一定过期'), { code: expired ? 'MEDIA_URL_EXPIRED' : 'MEDIA_UNAVAILABLE' });
}
module.exports = { downloadVideo };
