'use strict';
// node scripts/build-windows-recovery.js dist/v0383
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const asar = require('@electron/asar');

function build(output) {
  const name = 'Chimera-Repair-0.3.83';
  const file = 'app-v0.3.83.asar';
  const source = path.join(output, file);
  const pkg = JSON.parse(asar.extractFile(source, 'package.json'));
  if (pkg.name !== 'chimera-desktop' || pkg.version !== '0.3.83' ||
      !asar.listPackage(source).includes('/lib/winAsarSwap.js')) throw Error('Expected Chimera desktop 0.3.83');
  const hash = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  const template = fs.readFileSync(path.join(__dirname, 'windows-recovery.cmd'), 'utf8');
  const cmd = template.replace('@APP_SHA256@', hash).replace(/\r?\n/g, '\r\n');
  const stage = fs.mkdtempSync(path.join(output, 'repair-'));
  const root = path.join(stage, name);
  try {
    fs.mkdirSync(root);
    fs.copyFileSync(source, path.join(root, file));
    fs.writeFileSync(path.join(root, 'Upgrade.cmd'), cmd, 'ascii');
    fs.copyFileSync(path.join(__dirname, '..', 'release-notes-v0.3.83.md'), path.join(root, 'README.txt'));
    const zip = name + '-win.zip';
    execFileSync('zip', ['-Xqr', zip, name], { cwd: stage });
    fs.renameSync(path.join(stage, zip), path.join(output, zip));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
if (require.main === module) build(path.resolve(process.argv[2] || 'dist/v0383'));
module.exports = { build };
