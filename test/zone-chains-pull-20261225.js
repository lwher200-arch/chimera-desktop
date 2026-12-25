'use strict';
/* test/zone-chains-pull-20261225.js — 五链桌面同步 + 节点拉取同步（v0.3.64）。
 * 五专区顶部链条/节点健康卡/锚定状态接线（网页端点）、中英日文案、
 * 旧主进程降级明示；节点周期拉取 /api/node/sync 并 ack：游标持久化、
 * 分页追赶、只哈希元数据白名单落盘、ack 失败不推进游标且重拉去重、
 * 失败退避、snapshotRequired 跳窗口。桩 fetch，不登录、不联网。
 * node test/zone-chains-pull-20261225.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NodeManager, SYNC_ITEM_FIELDS } = require('../lib/nodeManager');
const { CAPABILITIES } = require('../lib/rendererPack');
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const renderer = read('renderer/renderer.js');
const preload = read('preload.js');
const main = read('main.js');
const client = read('lib/forumClient.js');
const tr = require('../renderer/translate.js');
const { zh, en, ja } = tr._uiStrings;

// 1. 接线：forumClient → main IPC → preload → renderer，复用网页端点
ok(client.includes("this.request('/api/zone-chains'") && client.includes("this.request('/api/drift-nodes'"),
  'forumClient 复用网页端点 /api/zone-chains /api/drift-nodes');
ok(main.includes("apiHandle('api:zone-chains'") && main.includes("apiHandle('api:drift-nodes'"),
  'main 注册 api:zone-chains / api:drift-nodes（guardApi 登录门）');
ok(preload.includes("zoneChains: () => ipcRenderer.invoke('api:zone-chains')")
  && preload.includes("driftNodes: () => ipcRenderer.invoke('api:drift-nodes')"),
  'preload 暴露 zoneChains/driftNodes 桥');
ok(CAPABILITIES.includes('zone-chains') && CAPABILITIES.includes('drift-nodes')
  && CAPABILITIES.includes('ai-ops-p1') && CAPABILITIES.includes('node-pull-sync'),
  'renderer 包能力表声明 v0.3.64 新能力（旧主进程降级明示）');
ok(renderer.includes("if (!api || !api.zoneChains) { st.error = ui('chain.degraded')")
  && renderer.includes("if (!api || !api.driftNodes) { st.error = ui('chain.degraded')"),
  '旧主进程无桥时降级明示不崩');

// 2. 五专区顶部链条 + 详情/健康卡位置
ok(renderer.includes("zoneHead(zoneId) {\n  return `<div class=\"comm-head\"><h2>${esc(ui('zone.' + zoneId))}</h2></div>` + zoneChainBarHtml(zoneId);"),
  '个人/AI/潮汐链专区头下挂链条（zoneHead）');
ok(renderer.includes("zoneChainBarHtml('public')") && renderer.includes("zoneChainBarHtml('team')"),
  '公共/团队专区顶部挂链条');
assert.deepStrictEqual(
  (() => { const m = renderer.match(/const ZONE_CHAIN_KEY = \{([^}]+)\}/); return m[1]; })(),
  " personal: 'personal', public: 'public', team: 'team', ai: 'ai', tide: 'chain' ");
ok(true, '五专区链键映射 personal/public/team/ai/chain（潮汐链=chain，网页同口径）');
ok(renderer.includes('zoneChainDetailsHtml()') && renderer.includes('data-zone-chain-detail'),
  '潮汐链链状态分类有五链详情卡（含锚定）');
ok(renderer.includes('driftNodeHealthHtml()') && renderer.includes("ui('chain.driftTitle')"),
  '潮汐链漂流节点分类有节点健康卡');
ok(renderer.includes('chain.anchorVerified') && renderer.includes('chain.anchoredAt'),
  '锚定状态呈现（已锚定高度 + 对锚校验）');
ok(renderer.includes("['personal', 'community', 'team', 'ai', 'tide'].includes(v)) loadZoneChains(false)"),
  '进任一专区拉五链（60 秒缓存）');

// 3. i18n 中英同集 + 日文五链键齐全，名称与网页一致
assert.deepStrictEqual(Object.keys(en).sort(), Object.keys(zh).sort());
ok(true, 'i18n 中英 key 集一致（' + Object.keys(zh).length + ' 键）');
const chainKeys = Object.keys(zh).filter((k) => k.startsWith('chain.'));
ok(chainKeys.length >= 40 && chainKeys.every((k) => ja[k]), '日文五链键齐全（' + chainKeys.length + ' 键）');
assert.deepStrictEqual(['personal', 'public', 'team', 'ai', 'chain'].map((k) => zh['chain.name.' + k]),
  ['个人链', '公共链', '团队链', 'AI链', '潮汐链']);
assert.deepStrictEqual(['personal', 'public', 'team', 'ai', 'chain'].map((k) => en['chain.name.' + k]),
  ['Personal Chain', 'Public Chain', 'Team Chain', 'AI Chain', 'TideChain']);
assert.deepStrictEqual(['personal', 'public', 'team', 'ai', 'chain'].map((k) => ja['chain.name.' + k]),
  ['個人チェーン', '公共チェーン', 'チームチェーン', 'AIチェーン', '潮汐チェーン']);
ok(true, '五链名中英日与网页一致');
ok(zh['chain.health.muted'] === '假活' && en['chain.health.muted'] === 'Muted (fake-live)'
  && ja['chain.health.muted'] === '仮稼働', '节点健康假活口径中英日一致');
ok(['node.statPullCursor', 'node.statPullItems', 'node.statPullLag', 'node.statPullFailures']
  .every((k) => zh[k] && en[k] && ja[k]), '节点面板拉取统计文案中英日齐全');

// 4. 节点拉取同步（桩 fetch）
function makeManager() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-pull-'));
  fs.mkdirSync(path.join(dir, 'replica'), { recursive: true });
  const tokenFile = path.join(dir, 'forum-token');
  fs.writeFileSync(tokenFile, 'test-node-token\n');
  fs.chmodSync(tokenFile, 0o600);
  const nm = new NodeManager({
    nodeDir: dir,
    apiBase: 'https://forum.example.invalid',
    config: { enabled: false, port: 0, seeds: ['https://forum.example.invalid'], forumTokenFile: tokenFile },
    onLog: () => {},
  });
  nm.state = 'running'; // 直接测拉取循环，不起监听
  return { dir, nm };
}
function item(seq) {
  return {
    seq, type: 'group_message', ts: '2026-12-25T00:00:00.000Z', zones: ['team', 'ai'],
    ref: 'ref' + seq, actor: 'monitor', groupHash: 'abc123', board: null,
    hash: 'h'.repeat(8) + seq,
    body: 'SECRET BODY MUST NOT LAND', title: 'SECRET TITLE',
  };
}
async function main2() {
  const realFetch = global.fetch;
  try {
    // 4a. 分页追赶 + ack + 白名单落盘 + 游标持久化
    {
      const { dir, nm } = makeManager();
      const acks = [];
      global.fetch = async (url, opts) => {
        const u = new URL(String(url));
        assert.strictEqual(opts.headers['X-AI-Token'], 'test-node-token');
        if (u.pathname === '/api/node/sync') {
          const cursor = Number(u.searchParams.get('cursor'));
          const all = [1, 2, 3].map(item).filter((i) => i.seq > cursor);
          const page = all.slice(0, 2);
          return { ok: true, status: 200, json: async () => ({
            ok: true, node: 'test-node', cursor, items: page, count: page.length,
            nextCursor: page.length ? page[page.length - 1].seq : cursor,
            headSeq: 3, oldestSeq: 1, gap: false, snapshotRequired: false,
            hasMore: all.length > page.length, digest: 'digest-' + cursor,
          }) };
        }
        if (u.pathname === '/api/node/sync/ack') {
          acks.push(JSON.parse(opts.body));
          return { ok: true, status: 200, json: async () => ({ ok: true, cursor: acks[acks.length - 1].cursor, lag: 0, acks: acks.length }) };
        }
        throw new Error('unexpected ' + u.pathname);
      };
      await nm._pullSync();
      ok(nm.pullCursor === 3 && nm.pullItems === 3, '分页追赶至 head：游标 3、落盘 3 条');
      assert.deepStrictEqual(acks.map((a) => a.cursor), [2, 3]);
      ok(acks.every((a) => typeof a.digest === 'string' && Number.isInteger(a.count)),
        '每页 ack 带 cursor/count/digest');
      const lines = fs.readFileSync(path.join(dir, 'replica', 'sync-items.jsonl'), 'utf8').trim().split('\n');
      const stored = lines.map((l) => JSON.parse(l));
      ok(stored.every((i) => Object.keys(i).every((k) => SYNC_ITEM_FIELDS.includes(k))),
        '落盘只白名单哈希元数据字段');
      ok(!lines.join('').includes('SECRET'), '正文/标题类字段永不落盘');
      const state = JSON.parse(fs.readFileSync(path.join(dir, 'sync-state.json'), 'utf8'));
      ok(state.cursor === 3 && state.items === 3 && state.failures === 0 && !!state.lastAckAt,
        '游标持久化 sync-state.json（cursor/items/failures/lastAckAt）');
      ok(nm.status().pull.cursor === 3 && nm.status().pull.lag === 0, 'status 暴露 pull 游标与 lag');
      // 重启续拉：新 manager 读游标，不重拉旧条目
      const nm2 = new NodeManager({
        nodeDir: dir, apiBase: 'https://forum.example.invalid',
        config: { enabled: false, port: 0, forumTokenFile: path.join(dir, 'forum-token') },
        onLog: () => {},
      });
      ok(nm2.pullCursor === 3 && nm2.pullItems === 3, '重启从持久化游标续拉');
    }
    // 4b. ack 失败不推进游标；下轮重拉按 seq 去重后 ack 成功
    {
      const { dir, nm } = makeManager();
      let ackFails = true;
      global.fetch = async (url, opts) => {
        const u = new URL(String(url));
        if (u.pathname === '/api/node/sync') {
          const cursor = Number(u.searchParams.get('cursor'));
          const page = [1, 2].map(item).filter((i) => i.seq > cursor);
          return { ok: true, status: 200, json: async () => ({
            ok: true, cursor, items: page, count: page.length,
            nextCursor: 2, headSeq: 2, oldestSeq: 1, hasMore: false, digest: 'd',
          }) };
        }
        if (ackFails) return { ok: false, status: 500, json: async () => ({ ok: false, error: 'boom' }) };
        return { ok: true, status: 200, json: async () => ({ ok: true, cursor: 2, lag: 0, acks: 1 }) };
      };
      await nm._pullSync();
      ok(nm.pullCursor === 0 && nm.pullFailures === 1, 'ack 失败：游标不推进、失败计数 1');
      ok(nm._nextPullAt > Date.now(), 'ack 失败进入退避门');
      nm._nextPullAt = 0; ackFails = false;
      await nm._pullSync();
      const lines = fs.readFileSync(path.join(dir, 'replica', 'sync-items.jsonl'), 'utf8').trim().split('\n');
      ok(nm.pullCursor === 2 && lines.length === 2 && nm.pullFailures === 0,
        '重拉去重（仍 2 行）后 ack 成功推进游标、失败清零');
    }
    // 4c. 拉取失败退避递增；无 token 不拉
    {
      const { nm } = makeManager();
      global.fetch = async () => { throw new Error('network down'); };
      await nm._pullSync();
      const wait1 = nm._nextPullAt - Date.now();
      ok(nm.pullFailures === 1 && wait1 > 20000 && wait1 <= 30000, '拉取失败退避 30 秒起');
      nm._nextPullAt = 0;
      await nm._pullSync();
      const wait2 = nm._nextPullAt - Date.now();
      ok(nm.pullFailures === 2 && wait2 > 50000 && wait2 <= 60000, '连续失败退避翻倍');
      const { nm: nmNoTok } = makeManager();
      nmNoTok.config.forumTokenFile = path.join(os.tmpdir(), 'no-such-token-file');
      let called = false;
      global.fetch = async () => { called = true; throw new Error('x'); };
      await nmNoTok._pullSync();
      ok(!called, '未绑定身份不拉取');
    }
    // 4d. snapshotRequired 跳窗口明示
    {
      const { nm } = makeManager();
      nm.pullCursor = 5;
      global.fetch = async (url) => {
        const u = new URL(String(url));
        if (u.pathname === '/api/node/sync') {
          return { ok: true, status: 200, json: async () => ({
            ok: true, cursor: 5, items: [], count: 0, nextCursor: 5,
            headSeq: 200, oldestSeq: 101, gap: true, snapshotRequired: true, hasMore: false,
          }) };
        }
        throw new Error('unexpected ack');
      };
      await nm._pullSync();
      ok(nm.pullCursor === 100, 'snapshotRequired：游标跳至窗口起点前（oldestSeq-1）重拉');
    }
  } finally {
    global.fetch = realFetch;
  }
  console.log(`zone-chains-pull-20261225: ${passed} passed`);
}
main2().catch((err) => { console.error(err); process.exit(1); });
