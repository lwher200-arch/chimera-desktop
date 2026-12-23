'use strict';

// Structured local et-dev operations. No shell, forum dispatch, model or automatic retry.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { execFile } = require('child_process');
const { fencePath } = require('./devTools');

function findCli() {
  const name = process.platform === 'win32' ? 'et-dev.exe' : 'et-dev';
  for (const dir of [path.join(os.homedir(), '.local', 'bin'), '/usr/local/bin', '/usr/bin']) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch { /* try the next installation */ }
  }
  return null;
}

function orderFile(root, raw) {
  const rel = String(raw || '').trim().replace(/\\/g, '/');
  if (!rel || rel.length > 512 || /^[-@/]|^[A-Za-z]:|[\x00-\x1f]/.test(rel)
    || rel.split('/').some(s => !s || s === '.' || s === '..' || s === '.git')) {
    throw new Error('请填写项目内的相对文件路径：' + rel);
  }
  const file = fencePath(root, rel);
  if (!fs.statSync(file).isFile() || fs.realpathSync(file) !== path.resolve(root, rel)) {
    throw new Error('需要项目内的普通文件：' + rel);
  }
  return rel;
}

function execute(cli, args, cwd) {
  return new Promise(resolve => {
    execFile(cli, args, { cwd, timeout: 240000, maxBuffer: 512 * 1024, windowsHide: true },
      (err, stdout, stderr) => resolve({
        code: err ? err.code || 1 : 0,
        output: [stdout, stderr, err && (err.killed ? '进程超时，请先核对回执。' : err.message)]
          .filter(Boolean).join('\n').trim(),
      }));
  });
}

// Read only the CLI's local order record. Never accept a file path from the renderer.
function readChecks(ordersDir, output, id, phase, passed) {
  const file = /^Evidence (.+)$/m.exec(output)?.[1];
  if (!file) return null;
  const workspace = path.basename(path.dirname(file));
  if (!/^[a-f0-9]{64}$/.test(workspace) || file !== path.join(ordersDir, workspace, id + '.json')) return null;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024 || fs.realpathSync(file) !== file) return null;
    const bytes = fs.readFileSync(file);
    const record = JSON.parse(bytes.toString('utf8'));
    const { plan, result: r } = record;
    if (record.version !== 1 || record.order !== id || record.workspace !== workspace ||
        record.phase !== phase || record.passed !== passed || !record.spec?.goal ||
        !output.split(/\r?\n/).includes('Goal ' + record.spec.goal) ||
        !Array.isArray(plan?.tests) || !plan.tests.length || !Array.isArray(plan.batches) ||
        !plan.batches.length || !plan.batches.every(b => Array.isArray(b) && b.length) ||
        !plan.tests.every(f => typeof f === 'string' && f && !/[\x00-\x1f]/.test(f)) ||
        r?.tests !== plan.tests.length || r.batches !== plan.batches.length) return null;
    const batched = plan.batches.flat().sort();
    if (batched.length !== r.tests || ![...plan.tests].sort().every((f, i) => batched[i] === f)) return null;
    const complete = passed > 0 && r.passed === passed && r.failed === 0 && r.unresolved === 0 &&
      r.ran === r.batches && r.partial === false && r.drift === false && r.exit === 0 &&
      [plan.unmapped, r.unmapped].every(a => Array.isArray(a) && !a.length);
    if (!complete) return null;
    return {
      digest: createHash('sha256').update(bytes).digest('hex'),
      summary: 'Checks tests=' + r.tests + ' batches=' + r.ran + '/' + r.batches +
        ' failed=0 unresolved=0 unmapped=0\n  ' + plan.tests.join('\n  '),
    };
  } catch { return null; }
}

function receipt(result, id, action, ordersDir) {
  const [head] = result.output.split(/\r?\n/);
  const match = /^order=(\S+) state=(\w+) passed=(\d+)\b/.exec(head);
  if (result.code !== 0 && result.output.startsWith('et-dev: Local orders require a trusted terminal.')) {
    return { ...result, id, state: 'terminal_required', canClose: false };
  }
  const known = !!match && match[1] === id;
  const response = { ...result, id, known, state: 'review', canClose: false };
  if (!known || result.code !== 0) return response;
  const phase = match[2], passed = Number(match[3]);
  // submit 仅返回摘要。必须再经 explain 核实完整证据才允许验收。
  if (action === 'submit') {
    if (phase === 'checks_passed' && passed > 0) response.state = 'submitted';
    return response;
  }
  if (phase !== 'checks_passed' && phase !== 'closed') return response;
  const checks = readChecks(ordersDir, result.output, id, phase, passed);
  if (phase === 'closed') response.state = 'closed';
  if (!checks) {
    if (phase !== 'closed') response.state = 'unverified';
    return response;
  }
  return { ...response, state: phase, output: result.output + '\n' + checks.summary,
    digest: checks.digest, canClose: action === 'explain' && phase === 'checks_passed' };
}

class EtOrders {
  constructor(dev, { locate = findCli, run = execute,
    ordersDir = path.join(os.homedir(), '.local', 'state', 'et-dev', 'orders') } = {}) {
    this.dev = dev;
    this.ordersDir = ordersDir;
    this.locate = locate;
    this.run = run;
    this.reviewed = null;
  }

  async perform({ action, root, id, files, goal, repair } = {}) {
    if (this.dev.root() !== root) throw new Error('项目已切换，请刷新。');
    const cli = this.locate();
    if (!cli) throw new Error('当前设备未安装 et-dev');
    if (!['submit', 'explain', 'close'].includes(action) || typeof id !== 'string'
      || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(id)) throw new Error('无效的工单号或操作');
    const reviewed = this.reviewed;
    this.reviewed = null;
    const event = { kind: 'et-' + action, order: id, root };
    let args;
    if (action === 'submit') {
      if (typeof goal !== 'string' || !goal.trim() || goal.length > 500 || /[\0\r\n]/.test(goal)) {
        throw new Error('需要一行验收目标（最多 500 字）');
      }
      if (!Array.isArray(files) || !files.length || files.length > 32) throw new Error('请指定 1–32 个测试文件');
      const tests = [...new Set(files.map(f => orderFile(root, f)))];
      args = ['submit', id, ...tests, '--goal', goal.trim(), '--timeout', '90'];
      if (repair) {
        repair = orderFile(root, repair);
        if (!repair.endsWith('.py') || tests.includes(repair) || !tests.every(f => f.endsWith('.py'))) {
          throw new Error('规则修复需要独立的 Python 源文件和 Python 测试');
        }
        args.push('--repair', repair, '--min-pass', '1');
      }
      const ok = await this.dev.confirm({
        ...event, title: '提交本机 EternaTide 工单？',
        detail: [cli, root, id, goal.trim(), ...tests, repair && '隔离副本试修：' + repair,
          '将以本机权限运行项目测试。仅在信任此项目时确认。'].filter(Boolean).join('\n'),
      });
      if (!ok) return this.cancel(event);
    } else if (action === 'close') {
      if (!reviewed || reviewed.id !== id || reviewed.root !== root) throw new Error('请先查看通过的回执');
      const ok = await this.dev.confirm({ ...event, title: '已核实目标，验收并关闭工单？',
        detail: [root, id, reviewed.output.slice(0, 1800)].join('\n') });
      if (!ok) return this.cancel(event);
      const current = receipt(await this.run(cli, ['accept', id, '--explain'], root), id, 'explain', this.ordersDir);
      if (!current.canClose || current.digest !== reviewed.digest || current.output !== reviewed.output) {
        throw new Error('回执已变化，请重新核对');
      }
      args = ['accept', id, '--close'];
    } else args = ['accept', id, '--explain'];
    if (this.dev.root() !== root) throw new Error('项目已切换，请刷新。');
    const { digest, ...result } = receipt(await this.run(cli, args, root), id, action, this.ordersDir);
    if (result.canClose) this.reviewed = { root, id, output: result.output, digest };
    this.dev.log.append({ ...event, decision: action === 'explain' ? 'read' : 'confirmed',
      result: result.state, code: result.code });
    return result;
  }

  cancel(event) {
    this.dev.log.append({ ...event, decision: 'cancelled', result: 'not-started' });
    return { cancelled: true, id: event.order };
  }
}

module.exports = { EtOrders, findCli };
