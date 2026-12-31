'use strict';

// Structured local et-dev operations. No shell, forum dispatch, model or automatic retry.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { execFile } = require('child_process');
const { fencePath, isSecretPath } = require('./devTools');
const { setupProject, orderCommand } = require('./etSetup');
const { connectWsl, wslExecutable } = require('./etWsl');

function findCli() {
  const name = process.platform === 'win32' ? 'et-dev.exe' : 'et-dev';
  const dirs = [path.join(os.homedir(), '.local', 'bin')];
  if (process.platform !== 'win32') dirs.push('/usr/local/bin', '/usr/bin');
  for (const dir of dirs) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch { /* try the next installation */ }
  }
  return null;
}

function orderFile(root, raw) {
  const rel = (typeof raw === 'string' ? raw : '').trim().replace(/\\/g, '/');
  if (!rel || isSecretPath(rel) || rel.includes(':') || rel.length > 512 || /^[-@/]|^[A-Za-z]:|[\x00-\x1f]/.test(rel)
    || rel.split('/').some(s => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')) {
    throw new Error('请填写项目内的相对文件路径：' + rel);
  }
  const file = fencePath(root, rel);
  if (!fs.statSync(file).isFile() || fs.realpathSync(file) !== path.resolve(root, rel)) {
    throw new Error('需要项目内的普通文件：' + rel);
  }
  return rel;
}

function execute(cli, args, cwd, timeout = 240000, input) {
  return new Promise(resolve => {
    const child = execFile(cli, args, { cwd, timeout, maxBuffer: 512 * 1024, windowsHide: true,
      ...(process.platform === 'win32' && /\\wsl\.exe$/i.test(cli) ? { env: { ...process.env, WSL_UTF8: '1' } } : {}) },
      (err, stdout, stderr) => resolve({
        code: err ? err.code || 1 : 0,
        interrupted: !!err && !!(err.killed || err.signal || err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'),
        // WSL emits host PATH warnings on stderr even when the command succeeds.
        // Only stdout is the protocol. Retain stderr for failures without stdout.
        stdout: stdout.replace(/\r?\n$/, ''),
        output: (stdout.trim() || (err ? stderr.trim() : '')),
      }));
    if (input) {
      // Early WSL / Python exits are reported by execFile.
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

// Keep the renderer on a fixed list of typed options, never accept an argv string.
function submission(root, id, { files, goal, repair = '', alsoRepair = '', context = [], contract = '',
  changed = false, unittest = false,
  typecheck = false, reason = false, steps = false, minPass, timeout = 90 }) {
  if (typeof goal !== 'string' || !goal.trim() || goal.length > 500 || /[\x00-\x1f]/.test(goal)
    || goal.trim().startsWith('-')) throw Error('请填写单行验收目标');
  if (![changed, unittest, typecheck, reason, steps].every(v => typeof v === 'boolean')
    || ![repair, alsoRepair, contract].every(v => typeof v === 'string') || !Array.isArray(context) || context.length > 5
    || !Number.isInteger(timeout) || timeout < 5 || timeout > 300
    || (minPass !== undefined && (!Number.isSafeInteger(minPass) || minPass < 1 || minPass > 1000000))) {
    throw Error('请核对检查选项、最低通过数和超时秒数');
  }
  if (!Array.isArray(files) || (changed ? files.length || repair : !files.length || files.length > 32)) {
    throw Error('请指定 1–32 个项目文件，或单独选择 Git 改动');
  }
  const tests = [...new Set(files.map(f => orderFile(root, f)))];
  const args = ['submit', id, ...tests, '--goal', goal.trim(), '--timeout', String(timeout)];
  if (changed) args.push('--changed');
  if (unittest) args.push('--unittest');
  if (typecheck) args.push('--typecheck');
  if (repair) {
    repair = orderFile(root, repair);
    if (!repair.endsWith('.py') || tests.includes(repair) || typecheck || tests.length > 8 ||
      !tests.every(f => f.endsWith('.py'))) throw Error('规则试修需要独立的 Python 源文件和 1–8 个 Python 测试，不支持类型检查');
    args.push('--repair', repair);
    if (reason || steps) args.push('--reason');
    if (steps) args.push('--steps');
    const used = new Set([...tests, repair]);
    function addInput(flag, input, suffix) {
      const rel = orderFile(root, input);
      if (!rel.endsWith(suffix) || used.has(rel)) throw Error('文件类型错误或路径重复：' + rel);
      used.add(rel);
      args.push(flag, rel);
    }
    if (alsoRepair) addInput('--also-repair', alsoRepair, '.py');
    for (const helper of context) addInput('--context', helper, '.py');
    if (contract) addInput('--contract', contract, '.json');
  } else if (reason || steps || context.length || contract || alsoRepair) throw Error('请指定试修文件');
  if (minPass !== undefined || repair) args.push('--min-pass', String(minPass ?? 1));
  const detail = [id, goal.trim(), ...tests, changed && '根据当前 Git 改动匹配测试',
    repair && '隔离副本试修：' + repair, args.slice(tests.length + 4).join(' '),
    '将以本机权限运行项目测试。仅在信任此项目时确认。'].filter(Boolean).join('\n');
  return { args, detail, timeout: Math.max(240000, (timeout + 30) * 1000) };
}

// Read only the CLI's local order record. Never accept a file path from the renderer.
function readChecks(ordersDir, output, id, phase, passed) {
  const paths = [...output.matchAll(/^Evidence (.+)$/gm)];
  if (paths.length !== 1) return null;
  const source = paths[0][1], api = ordersDir.remote ? path.posix : path;
  const workspace = api.basename(api.dirname(source));
  if (!/^[a-f0-9]{64}$/.test(workspace) ||
    source !== api.join(ordersDir.remote || ordersDir, workspace, id + '.json')) return null;
  const file = ordersDir.remote ? path.win32.join(ordersDir.local, workspace, id + '.json') : source;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024 || fs.realpathSync(file) !== file) return null;
    const bytes = fs.readFileSync(file);
    const record = JSON.parse(bytes.toString('utf8'));
    const { plan, result: r } = record;
    if (record.version !== 1 || record.order !== id || record.workspace !== workspace ||
        record.phase !== phase || record.passed !== passed || typeof record.spec?.goal !== 'string' || !record.spec.goal ||
        /[\r\n]/.test(record.spec.goal) ||
        !output.split(/\r?\n/).includes('Goal ' + record.spec.goal) ||
        !Array.isArray(plan?.tests) || plan.tests.length > 1000 || !Array.isArray(plan.batches) ||
        !plan.batches.every(b => Array.isArray(b) && b.length) ||
        !plan.tests.every(f => typeof f === 'string' && f && !/[\x00-\x1f]/.test(f)) ||
        r?.tests !== plan.tests.length || r.batches !== plan.batches.length) return null;
    const batched = plan.batches.flat().sort();
    if (batched.length !== r.tests || ![...plan.tests].sort().every((f, i) => batched[i] === f)) return null;
    const minimum = record.spec.min_pass ?? 1;
    const complete = r.tests > 0 && Number.isSafeInteger(minimum) && minimum > 0 && passed >= minimum && r.passed === passed && r.failed === 0 && r.unresolved === 0 &&
      r.ran === r.batches && r.partial === false && r.drift === false && r.exit === 0 &&
      [plan.unmapped, r.unmapped].every(a => Array.isArray(a) && !a.length);
    const count = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
    return {
      complete,
      stats: { tests: r.tests, batches: r.batches, ran: count(r.ran), passed: count(r.passed),
        failed: count(r.failed), unresolved: count(r.unresolved),
        unmapped: Array.isArray(r.unmapped) ? r.unmapped.length : null,
        drift: r.drift === true, partial: r.partial === true },
      digest: createHash('sha256').update(bytes).digest('hex'),
      summary: 'Checks tests=' + r.tests + ' batches=' + r.ran + '/' + r.batches +
        ' failed=' + (count(r.failed) ?? '?') + ' unresolved=' + (count(r.unresolved) ?? '?') +
        ' unmapped=' + (Array.isArray(r.unmapped) ? r.unmapped.length : '?') +
        '\n  ' + plan.tests.filter(f => !isSecretPath(f)).join('\n  '),
    };
  } catch { return null; }
}

function receipt(result, id, action, ordersDir) {
  const { code, output } = result;
  const response = { code, output, id, known: false, state: 'review', canClose: false };
  if (result.interrupted) return { ...response, output: '', state: 'interrupted' };
  if (code !== 0 && output.startsWith('et-dev: Local orders require a trusted terminal.')) {
    return { ...response, state: 'terminal_required' };
  }
  if (code !== 0 && output.startsWith('et-dev: Receipt stale')) return { ...response, state: 'stale' };
  // A candidate diff can precede the status. Never interpret a status in a diff as success.
  const headers = [...output.matchAll(/^order=(\S+) state=(\w+) passed=(\d+|-)(?=\s|$)/gm)];
  const match = headers[0];
  if (headers.length !== 1 || match[1] !== id) return response;
  const phase = match[2], passed = match[3] === '-' ? null : Number(match[3]);
  if (match.index && (phase !== 'candidate' || action !== 'explain' ||
    !/^Review before applying this exact patch: [a-f0-9]{64}$/m.test(output.slice(0, match.index)))) return response;
  response.known = true;
  if (phase === 'candidate') return { ...response, state: 'candidate' };
  if (action === 'submit') {
    if (code === 0 && phase === 'checks_passed' && passed > 0) response.state = 'submitted';
    return response;
  }
  const checks = readChecks(ordersDir, output, id, phase, passed);
  if (checks) {
    response.output += '\n' + checks.summary;
    response.stats = checks.stats;
  }
  if (code !== 0 || !['checks_passed', 'closed'].includes(phase)) return response;
  if (phase === 'closed') return { ...response, state: 'closed' };
  if (!checks?.complete) return { ...response, state: 'unverified' };
  return { ...response, state: phase, digest: checks.digest, canClose: action === 'explain' };
}

class EtOrders {
  constructor(dev, { locate = findCli, run = execute, getToken, progress, preferred,
    ordersDir = path.join(os.homedir(), '.local', 'state', 'et-dev', 'orders') } = {}) {
    this.dev = dev;
    this.ordersDir = ordersDir;
    this.locate = locate;
    this.run = run;
    this.getToken = getToken;
    this.progress = progress;
    this.preferred = preferred;
    this.reviewed = null;
  }

  reset() {
    this.reviewed = null;
    this.wsl = null;
    this.authorized = null;
  }

  status(root) {
    const wsl = this.wsl?.root === root && this.wsl;
    return { orderProtocol: 2, hasCli: !!(wsl || this.locate()), wslDistro: wsl?.distro,
      canConnectWsl: !!wslExecutable(), canSetupEt: ['linux', 'win32'].includes(process.platform),
      projectAuthorized: !!root && this.authorized === root };
  }

  async perform(payload = {}) {
    const { action, root, id } = payload;
    if (!root || this.dev.root() !== root) throw new Error('项目已切换，请刷新。');
    if (action === 'setup-et') {
      const event = { kind: 'et-setup', root };
      const result = await setupProject(root, this).catch(err => {
        this.authorized = null;
        this.dev.log.append({ ...event, result: 'failed' });
        throw err;
      });
      if (result.cancelled) return this.cancel(event);
      this.reset();
      if (result.restart) {
        this.dev.log.append({ ...event, result: 'restart-required' });
        return { ...this.status(root), restart: true };
      }
      this.wsl = result.wsl;
      this.preferred = this.wsl?.distro;
      this.authorized = root;
      this.dev.log.append({ ...event, decision: 'confirmed', wslDistro: this.wsl?.distro,
        result: result.installed ? 'installed-authorized' : 'authorized' });
      return { ...this.status(root), installed: result.installed };
    }
    if (action === 'connect-wsl') {
      const event = { kind: 'et-connect-wsl', root };
      const ok = await this.dev.confirm({ ...event, title: '连接 WSL 中的永汐？',
        detail: [root, '将启动项目所在、上次选用或默认 WSL 发行版，检查 ~/.local/bin/et-dev。连接成功后，当前项目重启后也会使用该发行版的 Git，断开连接可清除选择。'].join('\n') });
      if (!ok) return this.cancel(event);
      const wsl = await connectWsl(root, this.run, undefined, this.preferred);
      if (this.dev.root() !== root) throw Error('项目已切换，请刷新。');
      this.reset();
      this.wsl = wsl;
      this.dev.log.append({ ...event, decision: 'confirmed', result: 'connected' });
      return this.status(root);
    }
    if (action === 'disconnect-wsl') {
      this.reset();
      return this.status(root);
    }
    const wsl = this.wsl?.root === root && this.wsl;
    const cli = wsl ? wsl.cli : this.locate();
    if (!cli) throw new Error('当前设备未安装 et-dev');
    const transport = wsl ? 'WSL · ' + wsl.distro + ' · ' + cli : cli;
    const run = (args, timeout) => this.run(...orderCommand(root, wsl, cli, args), root, timeout);
    const ordersDir = wsl ? wsl.ordersDir : this.ordersDir;
    if (!['submit', 'explain', 'close'].includes(action) || typeof id !== 'string'
      || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(id)) throw new Error('无效的工单号或操作');
    const reviewed = this.reviewed;
    this.reviewed = null;
    const event = { kind: 'et-' + action, order: id, root, wslDistro: wsl?.distro };
    let args, timeout;
    if (action === 'submit') {
      const spec = submission(root, id, payload);
      args = spec.args;
      timeout = spec.timeout;
      const ok = await this.dev.confirm({
        ...event, title: '提交本机 EternaTide 工单？', detail: [transport, root, spec.detail].join('\n'),
      });
      if (!ok) return this.cancel(event);
    } else if (action === 'close') {
      if (!reviewed || reviewed.id !== id || reviewed.root !== root || reviewed.transport !== transport) throw new Error('请先查看通过的回执');
      const ok = await this.dev.confirm({ ...event, title: '已核实目标，验收并关闭工单？',
        detail: [transport, root, id, reviewed.output.slice(0, 1800)].join('\n') });
      if (!ok) return this.cancel(event);
      const current = receipt(await run(['accept', id, '--explain']), id, 'explain', ordersDir);
      if (!current.canClose || current.digest !== reviewed.digest || current.output !== reviewed.output) {
        throw new Error('回执已变化，请重新核对');
      }
      args = ['accept', id, '--close'];
    } else args = ['accept', id, '--explain'];
    if (this.dev.root() !== root) throw new Error('项目已切换，请刷新。');
    const { digest, ...result } = receipt(await run(args, timeout), id, action, ordersDir);
    if (result.canClose) this.reviewed = { root, id, transport, output: result.output, digest };
    this.dev.log.append({ ...event, decision: action === 'explain' ? 'read' : 'confirmed',
      result: result.state, known: result.known || result.state === 'interrupted', code: result.code });
    return result;
  }

  cancel(event) {
    this.dev.log.append({ ...event, decision: 'cancelled', result: 'not-started' });
    return { cancelled: true, id: event.order };
  }
}

module.exports = { EtOrders, findCli };
