'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function readPrivate(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Private storage is not a regular file');
    fs.fchmodSync(fd, 0o600);
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}
function privateSecret(root, name, bytes = 32) {
  const file = path.join(root, name);
  try { return readPrivate(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const data = crypto.randomBytes(bytes);
  try { fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 }); return data; }
  catch (e) { if (e.code === 'EEXIST') return readPrivate(file); throw e; }
}
function writePrivate(file, data) {
  const temp = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}
module.exports = { readPrivate, privateSecret, writePrivate };
