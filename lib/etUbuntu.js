'use strict';

const fs = require('node:fs/promises');
const { win32 } = require('node:path');
const { createHash } = require('node:crypto');

// Canonical's WSL rootfs. Pin the size and SHA256SUMS at release time.
// Import the verified archive directly, without running a downloaded installer.
const image = {
  url: 'https://releases.ubuntu.com/24.04/ubuntu-24.04.5-wsl-amd64.wsl',
  bytes: 388975696,
  digest: 'bb415d824822c4b878125729af451a5d18fb13d1cf5cbed9a7393ad64ac6039e',
};

async function downloadImage(file, progress, source = image) {
  const res = await fetch(source.url, {
    redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(1800000),
  }).catch(() => null);
  if (!res?.ok || !res.body || (res.headers.has('content-length')
      && Number(res.headers.get('content-length')) !== source.bytes)) {
    throw Error('无法下载 Ubuntu 官方镜像，请检查网络后重试。');
  }
  const out = await fs.open(file, 'wx', 0o600);
  try {
    let count = 0, last = -1;
    const hash = createHash('sha256');
    for await (const chunk of res.body) {
      count += chunk.length;
      if (count > source.bytes) throw Error('Ubuntu 镜像大小异常。');
      hash.update(chunk);
      await out.writeFile(chunk);
      const pct = Math.floor(count * 100 / source.bytes);
      if (last !== pct) progress('下载 Ubuntu 24.04 · ' + (last = pct) + '%');
    }
    if (count !== source.bytes || hash.digest('hex') !== source.digest) {
      throw Error('Ubuntu 镜像校验失败，已停止导入。');
    }
  } finally { await out.close(); }
}

async function importUbuntu(host, name, progress) {
  const base = win32.join(process.env.LOCALAPPDATA, 'Chimera', 'WSL');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(win32.join(base, 'download-'));
  const archive = win32.join(dir, 'ubuntu.tar.gz');
  try {
    await downloadImage(archive, progress);
    progress('导入 Ubuntu 24.04');
    // Never overwrite or unregister an existing instance, even after a timeout.
    const dest = await fs.mkdtemp(win32.join(base, 'Ubuntu-'));
    const result = await host(['--import', name, dest, archive, '--version', '2'], 900000);
    if (result.code) await fs.rmdir(dest).catch(() => {}); // empty directory only
    return result;
  } finally {
    await fs.unlink(archive).catch(() => {});
    await fs.rmdir(dir).catch(() => {});
  }
}

module.exports = { importUbuntu, downloadImage };
