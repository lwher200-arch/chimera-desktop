'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const { join } = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { PRIMARY_BASE } = require('./serverResolver');

// The main process pins the complete release. No URL, filename or hash from IPC.
const tool = {
  name: 'et-dev-1.0.10-linux-x64-1.zip', bytes: 12474705,
  digest: 'c53c591f5b650fb9ce270018d8cbc14046b95d90734f062e4ae4c08b94da1df1',
  url: PRIMARY_BASE + '/uploads/80c34b5c76208006194b24ebce3c18c8',
};
const runtime = {
  name: 'node-linux-x64-22.22.1.tgz', bytes: 51476174,
  digest: 'c762e950894ce412331bfdcb128c42950e56821fb30fe1e955ea379aa8d97eca',
  url: 'https://registry.npmjs.org/node-linux-x64/-/node-linux-x64-22.22.1.tgz',
};
const legacy = {
  name: 'et-dev-linux-x64.pyz', bytes: 58407913,
  digest: '1741926d5c9fabd7aab61b670081b01fee56a1b286bf8cc6a75170a02bef3ee4',
};
const loginError = '请登录奇美拉社区后再安装 et-dev。';
const invalid = '安装包校验失败，已停止安装。请检查网络后重试。';

async function verified(stream, { bytes, digest }) {
  const data = Buffer.allocUnsafe(bytes);
  let offset = 0;
  for await (const chunk of stream) {
    if (offset + chunk.length > bytes) throw Error(invalid);
    data.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== bytes || createHash('sha256').update(data).digest('hex') !== digest) throw Error(invalid);
  return data;
}

async function cached(dir, item) {
  if (!dir) return null;
  try {
    const file = join(dir, item.name);
    const stat = await fs.lstat(file);
    if (stat.isFile() && stat.size === item.bytes) {
      const handle = await fs.open(file, 'r');
      try { return await verified(handle.createReadStream(), item); }
      finally { await handle.close(); }
    }
  } catch { /* Missing or stale cache. Download a verified replacement. */ }
  return null;
}

async function save(dir, name, data) {
  if (!dir) return;
  const temp = join(dir, randomUUID() + '.tmp');
  try {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(temp, data, { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, join(dir, name));
  } catch {
    // A read-only cache must not prevent installation from verified bytes.
    await fs.unlink(temp).catch(() => {});
  }
}

async function download(dir, item, getToken) {
  const headers = {};
  if (item === tool) {
    const token = getToken?.();
    if (!token) throw Error(loginError);
    headers.Authorization = 'Bearer ' + token;
  }
  const failed = '下载 ' + item.name + ' 失败，请检查网络后重试。';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 240000);
  let data;
  try {
    const res = await fetch(item.url, {
      headers, credentials: 'omit', redirect: 'error', signal: controller.signal,
    });
    if (item === tool && [401, 403].includes(res.status)) throw Error(loginError);
    if (res.status !== 200 || !res.body) throw Error(failed);
    const length = res.headers.get('content-length');
    if (length !== null && Number(length) !== item.bytes) throw Error(invalid);
    data = await verified(res.body, item);
  } catch (err) {
    if (err.message === loginError || err.message === invalid) throw err;
    throw Error(failed);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  await save(dir, item.name, data);
  return data;
}

async function installer(getToken) {
  const parent = process.platform === 'win32' ? process.env.LOCALAPPDATA : join(os.homedir(), '.cache');
  const dir = parent && join(parent, 'EternaTide');
  const old = await cached(dir, legacy);
  if (old) return [{ digest: legacy.digest, data: old }];
  const parts = [];
  for (const item of [tool, runtime]) {
    const data = await cached(dir, item) || await download(dir, item, getToken);
    parts.push({ digest: item.digest, data });
  }
  return parts;
}

module.exports = { installer, verified };
