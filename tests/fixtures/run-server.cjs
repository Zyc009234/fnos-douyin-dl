'use strict';
// Integration fixture: only the external Douyin lookup is replaced. The real
// HTTP routes, ID parser, queue, downloader, persistence and filesystem run.
const resolve = require('../../app/server/resolve');
resolve.resolveAweme = async (id) => process.env.TEST_AWEME_DETAIL
  ? require('../../app/server/media').parseAwemeDetail(JSON.parse(process.env.TEST_AWEME_DETAIL), id)
  : { id, url: process.env.TEST_MEDIA_URL, title: '回归测试视频', author: '测试作者' };
require('../../app/server/server');
