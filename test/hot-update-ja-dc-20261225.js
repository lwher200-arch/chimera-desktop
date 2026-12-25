'use strict';
/* test/hot-update-ja-dc-20261225.js — v0.3.63：真无重启更新 + 日文多语言
 * + 数据处理中心桌面入口。纯逻辑 + 源码断言，不登录、不联网。
 * node test/hot-update-ja-dc-20261225.js */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const rp = require('../lib/rendererPack');
const tr = require('../renderer/translate.js');
const renderer = read('renderer/renderer.js');
const main = read('main.js');
const preload = read('preload.js');
const updaterSrc = read('lib/appUpdater.js');

// 1. 包校验：sha 对才暂存，错包丢弃不留文件
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-test-'));
const store = new rp.RendererPackStore(dir);
const buf1 = Buffer.from('renderer-pack-v1');
const sha1 = rp.sha256Hex(buf1);
ok(store.stage(buf1, { version: '0.3.63', sha256: 'deadbeef' }).ok === false, 'sha 不符拒绝暂存');
ok(!fs.existsSync(store.packFile('0.3.63')), '坏包不留文件');
ok(store.stage(buf1, { version: '0.3.63', sha256: sha1 }).ok, 'sha 一致暂存成功');
ok(store.current() === null, '暂存不等于激活（未切换指针）');

// 2. 原子切换 + 回滚上一包
ok(store.activate({ version: '0.3.63', sha256: sha1, ipcProtocol: 2 }).ok, '激活 v0.3.63');
ok(store.current().version === '0.3.63', '当前包 v0.3.63');
const buf2 = Buffer.from('renderer-pack-v2');
const sha2 = rp.sha256Hex(buf2);
store.stage(buf2, { version: '0.3.64', sha256: sha2 });
store.activate({ version: '0.3.64', sha256: sha2, ipcProtocol: 2 });
ok(store.current().version === '0.3.64', '原子切换到 v0.3.64');
const rb = store.rollback();
ok(rb.rolledBackTo === '0.3.63' && store.current().version === '0.3.63', '失败回滚上一 renderer 包');
fs.writeFileSync(store.packFile('0.3.63'), 'tampered');
ok(store.current() === null, '包被篡改后 current 回 null（走内置 renderer）');
fs.rmSync(dir, { recursive: true, force: true });

// 3. 协议协商：同协议可热换，缺能力降级明示，高协议拒绝热换
let neg = rp.negotiate({ ipcProtocol: 2, requiredCaps: ['submissions'] });
ok(neg.ok && !neg.degraded, '协议 2 + 能力齐全可热换');
neg = rp.negotiate({ ipcProtocol: 2, requiredCaps: ['submissions', 'future-cap'] });
ok(neg.ok && neg.degraded && neg.missing.includes('future-cap'), '缺能力降级明示不崩');
neg = rp.negotiate({ ipcProtocol: 99, requiredCaps: [] });
ok(!neg.ok, '协议高于主进程拒绝热换（排队）');

// 4. 更新分类：renderer 热换 / 主进程排队 / 双更新
let cls = rp.classifyUpdate(
  { version: '0.3.63', renderer: { version: '0.3.64', ipcProtocol: 2 } },
  { appVersion: '0.3.63', rendererVersion: '0.3.63' });
ok(cls.kind === 'hot' && cls.hot && !cls.queue, '仅 renderer 更新 = 热换不重启');
cls = rp.classifyUpdate({ version: '0.3.64' }, { appVersion: '0.3.63', rendererVersion: '0.3.63' });
ok(cls.kind === 'queue' && cls.queue, '仅主进程更新 = 排队自然启动');
cls = rp.classifyUpdate(
  { version: '0.3.64', renderer: { version: '0.3.64', ipcProtocol: 2 } },
  { appVersion: '0.3.63', rendererVersion: '0.3.63' });
ok(cls.kind === 'hot+queue', '双更新 = 界面先热换 + 主进程排队');
cls = rp.classifyUpdate(
  { version: '0.3.63', renderer: { version: '0.3.64', ipcProtocol: 99 } },
  { appVersion: '0.3.63', rendererVersion: '0.3.63' });
ok(cls.kind === 'queue' && !cls.hot, '高协议 renderer 包排队不热换');
cls = rp.classifyUpdate({ version: '0.3.63' }, { appVersion: '0.3.63', rendererVersion: '0.3.63' });
ok(cls.kind === 'none', '同版无更新');

// 5. 状态快照清洗：视图/草稿/滚动/会话保留，脏数据剔除
const snap = rp.sanitizeSnapshot({
  view: 'personal', lang: 'ja', zoneCat: { personal: 'data' },
  scroll: { personalBody: 120, bad: 'x' }, drafts: { dcTitle: '草稿', empty: '' },
  open: { kind: 'group', id: 'g1' }, ts: 123, evil: 'drop',
});
ok(snap.view === 'personal' && snap.lang === 'ja' && snap.zoneCat.personal === 'data', '快照保留视图/语言/分类');
ok(snap.scroll.personalBody === 120 && !('bad' in snap.scroll), '快照滚动清洗');
ok(snap.drafts.dcTitle === '草稿' && !('empty' in snap.drafts), '快照草稿保留');
ok(snap.open.id === 'g1' && !('evil' in snap), '快照会话保留 + 白名单外剔除');
ok(renderer.includes('chimera_hot_state') && renderer.includes('saveHotSnapshot')
  && renderer.includes('restoreHotSnapshot') && renderer.includes('hotReloadAck'),
  'renderer 热换前保存、热换后恢复快照并 ack');
ok(main.includes('armHotHealth') && main.includes('rollback()')
  && main.includes("loadFile(rendererIndexPath())"), '主进程健康超时回滚 + 热重载界面');
ok(main.includes('不强制重启') && updaterSrc.includes('renderer-staged')
  && updaterSrc.includes('downloadRendererPack'), '静默下载 renderer 包 + 主进程排队不强制重启');
ok(renderer.includes('settings.updateLog') && main.includes('app:update-log'), '版本日志入口（设置页）');

// 6. 日文多语言：登记制 + 核心文案 + 兜底 + 账号同步
const codes = tr.SUPPORTED_LANGS.map((l) => l.code);
assert.deepStrictEqual(codes, ['zh', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'ru']);
ok(true, 'SUPPORTED_LANGS 登记 中/英/日 + 韩西法德俄框架');
ok(tr.isUiLang('ja') && !tr.isUiLang('ko'), 'ja 可选，ko 框架登记未开放');
const jaKeys = Object.keys(tr._uiStrings.ja);
ok(jaKeys.length >= 400, '日文核心文案 ' + jaKeys.length + ' 键');
for (const k of ['nav.personal', 'nav.dev', 'zone.cat.data', 'dc.title', 'update.hotDone', 'top.langJa']) {
  ok(!!tr._uiStrings.ja[k] && !!tr._uiStrings.zh[k] && !!tr._uiStrings.en[k], '三语键 ' + k);
}
ok(tr.ui('nav.personal', 'ja') === '個人エリア', '日文个人专区文案');
ok(tr.ui('dev.chainTitle', 'ja') === tr._uiStrings.zh['dev.chainTitle'], '未译键回退中文（兜底）');
const zhKeys = Object.keys(tr._uiStrings.zh).sort();
const enKeys = Object.keys(tr._uiStrings.en).sort();
assert.deepStrictEqual(zhKeys, enKeys);
ok(true, '中英字典同集 ' + zhKeys.length + ' 键');
for (const k of jaKeys) {
  assert.strictEqual((tr._uiStrings.ja[k].match(/%s/g) || []).length,
    (tr._uiStrings.zh[k].match(/%s/g) || []).length, k + ' %s 数一致');
}
ok(true, '日文 %s 占位与中文一致');
ok(renderer.includes("state.lang === 'zh' ? 'en' : state.lang === 'en' ? 'ja' : 'zh'"),
  '语言按钮中→英→日循环');
ok(renderer.includes('profileLangPut') && renderer.includes('syncLangFromAccount')
  && preload.includes('api:profile-lang'), '语言偏好存账号两端同步接线');
ok(renderer.includes('sync.langNote'), '日文兜底与框架登记明示');

// 7. 数据处理中心入口
ok(renderer.includes("'space', 'data', 'moments'"), '个人专区含数据处理中心分类');
for (const needle of ['dataCenterHtml', 'dc-submit', 'dc-vote', 'dc-process', 'dc-feature',
  'submissionCreate', 'loadSubmissions', 'dc.publicSummary', 'dc.queue']) {
  ok(renderer.includes(needle), '数据中心接线 ' + needle);
}
ok(preload.includes('api:submissions') && main.includes("apiHandle('api:submissions'"),
  'submissions IPC 全链');
ok(renderer.includes('dc.loadFail') && renderer.includes('dc.submitFail'), '数据中心失败明示');

// 8. 热换激活 original-fs 回归（v0.3.64 实测根因）：Electron 补丁 fs
// 读 .asar 本身报 ENOENT，activate 曾静默失败（包暂存、指针未切、无日志）。
{
  const rp = fs.readFileSync(path.join(__dirname, '..', 'lib', 'rendererPack.js'), 'utf8');
  ok(rp.includes("require('original-fs')") && rp.includes('fsOrig.readFileSync(file)'),
    'rendererPack 用 original-fs 读包文件本身');
  ok(!rp.includes('verifyBuffer(fs.readFileSync(file)'),
    '不再用补丁 fs 读 .asar 包（ENOENT 静默失败根因）');
  ok(main.includes("logUpdate('renderer-failed', renderer.version, msg)"),
    'activate 抛错落日志明示不静默');
}

console.log(`\n${passed} passed`);
