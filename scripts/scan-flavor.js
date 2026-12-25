'use strict';
/**
 * scan-flavor.js — P3 flavor 包体扫描（第 2 期步骤 0）。
 *
 * 用法：node scripts/scan-flavor.js [--manifest flavor-manifest.json] <path...>
 * path 可为文件、目录、.asar 或 .zip（renderer 包）。按 flavor-manifest
 * 的 scanTerms/scanRegex 全文扫描，并检查 devFiles 是否出现在包内。
 * stdout 只出 JSON；说明走 stderr。
 * 退出码：0 零命中 / 1 有命中或运行错 / 2 用法错 / 130 中断。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

process.on('SIGINT', () => process.exit(130));

function usage(msg) {
  process.stderr.write(`scan-flavor: ${msg}\n用法: node scripts/scan-flavor.js [--manifest <file>] <path...>\n`);
  process.exit(2);
}

const args = process.argv.slice(2);
let manifestPath = path.join(__dirname, '..', 'flavor-manifest.json');
const targets = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--manifest') {
    if (!args[i + 1]) usage('--manifest 缺参数');
    manifestPath = args[++i];
  } else if (args[i].startsWith('--')) usage(`未知选项 ${args[i]}`);
  else targets.push(args[i]);
}
if (!targets.length) usage('缺扫描路径');

let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (e) {
  process.stdout.write(JSON.stringify({ status: 'error', error: `manifest 读取失败: ${e.message}` }) + '\n');
  process.exit(1);
}
const terms = manifest.scanTerms || [];
const regexes = (manifest.scanRegex || []).map((r) => ({ name: r.name, re: new RegExp(r.pattern, 'g') }));
const devFiles = new Set(manifest.devFiles || []);
const whitelist = manifest.whitelist || [];
const MAX_FILE = 32 * 1024 * 1024;

function whitelisted(file, term) {
  return whitelist.some((w) => w.term === term && (file === w.file || file.endsWith('/' + w.file) || w.file.endsWith('/' + file)));
}

// 收集 {name, buf}；name 用包内相对路径（正斜杠）。
function collectDir(dir, base, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    const rel = base ? `${base}/${ent.name}` : ent.name;
    if (ent.isDirectory()) collectDir(p, rel, out);
    else if (ent.isFile()) out.push({ name: rel, read: () => fs.readFileSync(p) });
  }
}

function collectAsar(file, out) {
  const buf = fs.readFileSync(file);
  if (buf.length < 16) throw new Error('asar 过小');
  const headerSize = buf.readUInt32LE(12);
  const header = JSON.parse(buf.subarray(16, 16 + headerSize).toString('utf8'));
  const dataStart = 16 + headerSize;
  (function walk(node, prefix) {
    for (const [name, entry] of Object.entries(node.files || {})) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (entry.files) walk(entry, rel);
      else if (typeof entry.offset !== 'undefined') {
        const off = dataStart + parseInt(entry.offset, 10);
        out.push({ name: rel, read: () => buf.subarray(off, off + entry.size) });
      }
    }
  })(header, '');
}

function collectZip(file, out) {
  const buf = fs.readFileSync(file);
  // 找 End Of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 22 - 65536; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip 中央目录未找到');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip 中央目录损坏');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    out.push({
      name,
      read: () => {
        const lnLen = buf.readUInt16LE(localOff + 26);
        const leLen = buf.readUInt16LE(localOff + 28);
        const start = localOff + 30 + lnLen + leLen;
        const comp = buf.subarray(start, start + compSize);
        if (method === 0) return comp;
        if (method === 8) return zlib.inflateRawSync(comp);
        throw new Error(`zip 压缩方法不支持: ${method}`);
      },
    });
  }
}

const entries = [];
try {
  for (const t of targets) {
    const st = fs.statSync(t);
    if (st.isDirectory()) collectDir(t, '', entries);
    else if (t.endsWith('.asar')) collectAsar(t, entries);
    else if (t.endsWith('.zip')) collectZip(t, entries);
    else entries.push({ name: path.basename(t), read: () => fs.readFileSync(t) });
  }
} catch (e) {
  process.stdout.write(JSON.stringify({ status: 'error', error: e.message }) + '\n');
  process.exit(1);
}

const hits = [];
const forbiddenFiles = [];
let filesScanned = 0;
let totalHits = 0;
let whitelistApplied = 0;
for (const ent of entries) {
  const rel = ent.name.replace(/\\/g, '/');
  const base = rel.split('/').pop();
  if (devFiles.has(rel) || [...devFiles].some((d) => rel.endsWith('/' + d) || d.split('/').pop() === base)) forbiddenFiles.push(rel);
  let buf;
  try { buf = ent.read(); } catch (e) {
    hits.push({ file: rel, term: '<read-error>', count: 1, error: e.message });
    totalHits += 1;
    continue;
  }
  if (buf.length > MAX_FILE) continue;
  filesScanned += 1;
  const text = buf.toString('utf8');
  const lower = text.toLowerCase();
  const lines = text.split('\n');
  for (const term of terms) {
    const needle = term.toLowerCase();
    let count = 0;
    let idx = 0;
    const hitLines = [];
    while ((idx = lower.indexOf(needle, idx)) !== -1) {
      count += 1;
      if (hitLines.length < 5) hitLines.push(text.slice(0, idx).split('\n').length);
      idx += needle.length;
    }
    if (!count) continue;
    if (whitelisted(rel, term)) { whitelistApplied += count; continue; }
    hits.push({ file: rel, term, count, lines: hitLines });
    totalHits += count;
  }
  for (const { name, re } of regexes) {
    const matches = text.match(re);
    if (!matches) continue;
    if (whitelisted(rel, name)) { whitelistApplied += matches.length; continue; }
    hits.push({ file: rel, term: name, count: matches.length });
    totalHits += matches.length;
  }
  void lines;
}

const clean = totalHits === 0 && forbiddenFiles.length === 0;
process.stdout.write(JSON.stringify({
  status: clean ? 'clean' : 'hits',
  manifest: manifest.schema || null,
  baseCommit: manifest.baseCommit || null,
  filesScanned,
  totalHits,
  forbiddenFiles,
  whitelistApplied,
  hits,
}) + '\n');
process.exit(clean ? 0 : 1);
