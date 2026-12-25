'use strict';
/* scripts/build-renderer-pack.js — 真无重启 renderer 包构建（v0.3.63）。
 * 把 renderer/ + pack.json（版本/IPC 协议/所需能力）打成独立 asar，
 * 与 app.asar 解耦版本化；发版时镜像论坛并写 renderer manifest。
 * 用法：node scripts/build-renderer-pack.js [version] [outFile]
 * stdout 只出 JSON。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

async function main() {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const version = process.argv[2] || pkg.version;
  const out = process.argv[3] || path.join(root, 'dist', `renderer-v${version}.asar`);
  const { IPC_PROTOCOL, CAPABILITIES } = require('../lib/rendererPack');
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-renderer-pack-'));
  try {
    fs.cpSync(path.join(root, 'renderer'), path.join(stage, 'renderer'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'pack.json'), JSON.stringify({
      version, ipcProtocol: IPC_PROTOCOL, requiredCaps: CAPABILITIES,
      builtAt: new Date().toISOString(),
    }, null, 2));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const asar = require('@electron/asar');
    await asar.createPackage(stage, out);
    const buf = fs.readFileSync(out);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    process.stdout.write(JSON.stringify({
      ok: true, version, file: out, bytes: buf.length, sha256,
      ipcProtocol: IPC_PROTOCOL, requiredCaps: CAPABILITIES,
    }) + '\n');
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
main().catch((err) => {
  process.stderr.write(String((err && err.stack) || err) + '\n');
  process.exit(1);
});
