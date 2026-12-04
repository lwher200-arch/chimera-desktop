'use strict';
/* test/chat-redesign.js — 聊天窗口 QQ + GPT 改版断言（群聊 + 私聊共用同一渲染与输入区）。
 * 用真实 renderer.js（抽 messageHtml 等函数）+ 真实 renderer/translate.js（ui）+
 * 真实 renderer/index.html / styles.css 文本断言；不登录、不联网。
 * 不在 npm test 里，单独跑：node test/chat-redesign.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

globalThis.localStorage = {
  _s: {},
  getItem(k) { return this._s[k] === undefined ? null : this._s[k]; },
  setItem(k, v) { this._s[k] = String(v); },
};
const tr = require('../renderer/translate.js');

const rendererSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');
const trSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'translate.js'), 'utf8');

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

function extractFn(name) {
  const m = rendererSrc.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`));
  assert.ok(m, `renderer.js 应包含 ${name}`);
  return m[0];
}
const escFn = new Function(`${extractFn('esc')}; return esc;`)();
const avatarClassFn = new Function(`${extractFn('avatarClass')}; return avatarClass;`)();
const avatarInitialFn = new Function(`${extractFn('avatarInitial')}; return avatarInitial;`)();
const avatarHtmlFn = new Function('avatarClass', 'avatarInitial', 'esc', `${extractFn('avatarHtml')}; return avatarHtml;`)(avatarClassFn, avatarInitialFn, escFn);
const fmtTimeFn = new Function(`${extractFn('fmtTime')}; return fmtTime;`)();
const state = { me: { username: 'coldhao' } };
const messageHtml = new Function('esc', 'state', 'avatarHtml', 'fmtTime', 'ui', `${extractFn('messageHtml')}; return messageHtml;`)(escFn, state, avatarHtmlFn, fmtTimeFn, tr.ui);

const TS = 1796230000000;

// ---- 1. 别人消息：左对齐结构，头像 36px 在左，名字时间在气泡上方 ----
{
  const h = messageHtml({ id: 'm1', author: 'Kelly', ts: TS, body: '翻译修好了吗？', attachments: [] });
  ok(h.startsWith('<div class="msg" data-id="m1">'), '别人消息根节点是 .msg（无 mine）');
  ok(h.includes('class="avatar avatar-md '), '别人消息头像用 avatar-md（36px）');
  ok(h.indexOf('msg-col') > 0 && h.indexOf('msg-col') < h.indexOf('msg-head'), 'msg-col 包住名字行与气泡');
  ok(h.indexOf('msg-head') < h.indexOf('<div class="bubble">'), '名字时间行在气泡上方（msg-head 在 bubble 之前）');
  ok(h.indexOf('Kelly') < h.indexOf('<div class="bubble">'), '作者名在气泡上方');
  ok(h.includes('data-action="report-message"'), '别人消息保留举报入口');
  ok(!h.includes('data-action="appeal-message"'), '别人消息没有申诉入口');
  ok(h.indexOf('<div class="msg-body">翻译修好了吗？</div>') > h.indexOf('<div class="bubble">'), '正文在气泡内');
}

// ---- 2. 自己消息：右对齐，无举报，有申诉（仅被删且有 report_id 时） ----
{
  const h = messageHtml({ id: 'm2', author: 'coldhao', ts: TS, body: '修好了', attachments: [] });
  ok(h.startsWith('<div class="msg mine" data-id="m2">'), '自己消息根节点是 .msg.mine');
  ok(h.includes('class="avatar avatar-md '), '自己消息头像也在气泡右边（avatar-md + row-reverse 由 CSS 定）');
  ok(!h.includes('data-action="report-message"'), '自己消息没有举报入口');
  ok(!h.includes('data-action="appeal-message"'), '未被删的自己消息没有申诉入口');
  const removed = messageHtml({ id: 'm3', author: 'coldhao', ts: TS, body: 'xx', status: 'removed', report_id: 'r1', attachments: [] });
  ok(removed.includes('data-action="appeal-message"'), '被删的自己消息保留申诉入口');
  ok(removed.indexOf('appeal-message') < removed.indexOf('<div class="bubble">'), '申诉入口仍在名字行里（气泡上方）');
}

// ---- 3. 附件与翻译占位仍在气泡内 ----
{
  const h = messageHtml({ id: 'm4', author: 'Kelly', ts: TS, body: '看图', attachments: [{ url: 'https://x/y.png' }] });
  ok(h.includes('<img class="thumb"'), '附件缩略图仍在');
  ok(h.indexOf('<img class="thumb"') > h.indexOf('<div class="bubble">'), '附件在气泡内');
  globalThis.window = { ChimeraTranslate: { placeholder: () => '<div class="trbox">译文</div>' } };
  const h2 = messageHtml({ id: 'm5', author: 'Kelly', ts: TS, body: 'hello', attachments: [] });
  delete globalThis.window;
  ok(h2.includes('<div class="trbox">译文</div>'), '翻译占位仍在');
  ok(h2.indexOf('trbox') > h2.indexOf('<div class="bubble">'), '翻译占位在气泡内');
}

// ---- 4. 输入区结构：药丸 + 外置发送键 ----
{
  const rowStart = htmlSrc.indexOf('<div id="chatInputRow"');
  assert.ok(rowStart >= 0, 'index.html 应有 chatInputRow');
  const sendEnd = htmlSrc.indexOf('</button>', htmlSrc.indexOf('id="chatSendBtn"')) + '</button>'.length;
  const row = htmlSrc.slice(rowStart, sendEnd);
  const pillOpen = row.indexOf('<div class="input-pill">');
  assert.ok(pillOpen >= 0, '输入区应有 .input-pill');
  const pillClose = row.indexOf('</div>', pillOpen);
  const pill = row.slice(pillOpen, pillClose);
  const order = ['id="chatInput"', 'id="chatMentionBtn"', 'id="chatImageBtn"', 'id="chatAttachBtn"'];
  let last = -1;
  for (const id of order) {
    const i = pill.indexOf(id);
    ok(i > last, `药丸内含 ${id}（顺序：输入框、@、发图片、附件）`);
    last = i;
  }
  ok(row.slice(pillClose).includes('id="chatSendBtn"'), '发送键在药丸外面');
  ok(row.includes('class="send-btn"'), '发送键用 .send-btn');
  ok(row.includes('>↑</button>'), '发送键内容是 ↑');
  ok(!/id="chatSendBtn"[^>]*data-i18n=/.test(row), '发送键无 data-i18n（↑ 不会被语言切换覆盖成“发送”）');
  ok(row.includes('data-i18n-title="chat.send"'), '发送键 title 走 chat.send 翻译');
  ok(row.includes('data-i18n-ph="chat.sendPh"'), '输入框占位仍走 chat.sendPh');
  ok(row.includes('placeholder="发消息…（粘贴图片可直接发图）"'), '占位文案不变（仍是发消息…粘贴图片可直接发图）');
  ok(!row.includes('🎙') && !row.includes('😊'), '不加麦克风与表情按钮');
  ok(!row.includes('chatMicBtn') && !row.includes('chatEmojiBtn'), '不加麦克风与表情按钮 id');
  ok((htmlSrc.match(/id="chatInputRow"/g) || []).length === 1, '全页只有一个 chatInputRow（群聊私聊共用）');
  ok((htmlSrc.match(/id="chatInput"/g) || []).length === 1, '全页只有一个 chatInput（群聊私聊共用）');
  ok(htmlSrc.includes('id="chatMentionPicker"') && htmlSrc.includes('id="chatPending"'), '@ 选择器与待发区仍在');
}

// ---- 5. 样式：气泡、头像、药丸、发送键 ----
{
  ok(/\.avatar-md\s*\{\s*width:\s*36px;\s*height:\s*36px;\s*font-size:\s*18px;\s*\}/.test(cssSrc), 'avatar-md 为 36px');
  ok(/\.msg\s\.msg-col\s*\{[^}]*max-width:\s*100%/.test(cssSrc), 'msg-col 占满行宽');
  ok(/\.msg\.mine\s\.msg-col\s*\{[^}]*align-items:\s*flex-end/.test(cssSrc), '自己消息的 msg-col 右对齐');
  ok(/\.msg\s\.bubble\s*\{[^}]*border-radius:\s*16px/.test(cssSrc), '气泡圆角 16px');
  ok(/\.msg:not\(\.mine\)\s\.bubble\s*\{[^}]*border-bottom-left-radius:\s*4px/.test(cssSrc), '别人气泡朝头像侧底角 4px');
  ok(/\.msg\.mine\s\.bubble\s*\{[^}]*background:\s*var\(--bubble-mine\)[^}]*border-bottom-right-radius:\s*4px/.test(cssSrc), '自己气泡浅蓝 + 朝头像侧底角 4px');
  ok(/--bubble-mine:\s*#dcebfb/.test(cssSrc), '浅色主题自己气泡 #dcebfb');
  ok(/--bubble-mine:\s*rgba\(99,\s*179,\s*237,\s*0\.28\)/.test(cssSrc), '深色主题自己气泡沿用网页深色值');
  ok(/--bubble-other:\s*#ffffff/.test(cssSrc) && /--bubble-other:\s*#2d3748/.test(cssSrc), '别人气泡浅色纯白 / 深色 #2d3748');
  ok(/\[data-theme="light"\]\s*\.chat-box\s*\{\s*background:\s*#ededed;?\s*\}/.test(cssSrc), '浅色主题消息区 #ededed');
  ok(/\.input-pill\s*\{[^}]*border-radius:\s*24px/.test(cssSrc), '药丸圆角 24px');
  ok(/\.send-btn\s*\{[^}]*background:\s*#07c160/.test(cssSrc), '发送键绿色 #07c160');
  ok(/\.send-btn\s*\{[^}]*width:\s*36px;[^}]*height:\s*36px;[^}]*border-radius:\s*50%/.test(cssSrc), '发送键 36px 圆形');
  ok(/\.input-row\s\.input-pill\sinput\s*\{[^}]*border:\s*none;[^}]*background:\s*transparent/.test(cssSrc), '药丸内输入框无边框透明底');
  ok(/\.input-pill\s\.icon-btn\s*\{[^}]*width:\s*32px;[^}]*height:\s*32px/.test(cssSrc), '药丸内图标按钮 32px');
}

// ---- 6. 逻辑不动：发送、@、图片、附件入口与私聊隐藏 ----
{
  ok(rendererSrc.includes("$('chatSendBtn').addEventListener('click', sendCurrent);"), '发送键仍走 sendCurrent');
  ok(rendererSrc.includes('sendGroupMessage') && rendererSrc.includes('sendDm'), 'sendCurrent 仍区分群聊与私聊发送');
  ok(rendererSrc.includes("mentionBtn.style.display = kind === 'dm' ? 'none' : '';"), '私聊仍隐藏 @ 按钮（Kelly 修复不动）');
  ok(rendererSrc.includes("input.accept = 'image/*';"), '发图片仍只接受图片');
  const WEB_ACCEPT = '.jpg,.jpeg,.png,.gif,.webp,.pdf,.txt,.md,.zip,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.csv,.json,.log';
  ok(rendererSrc.includes(`input.accept = '${WEB_ACCEPT}';`), '附件 accept 与网页版一致');
  ok(rendererSrc.includes("$('chatAttachBtn').addEventListener('click'"), '附件按钮有点击入口');
  ok(rendererSrc.includes('fileToPending(f)'), '附件走同一 fileToPending 待发流程');
}

// ---- 7. 词典：upload.attach 双语 + 键数仍对齐 ----
{
  ok(tr.ui('upload.attach', 'zh') === '图片/文件', "upload.attach 中文是 图片/文件");
  ok(tr.ui('upload.attach', 'en') === 'Image/File', "upload.attach 英文是 Image/File");
  ok(tr.ui('chat.sendPh', 'zh') === '发消息…（粘贴图片可直接发图）', 'chat.sendPh 占位文案未变');
  const zhStart = trSrc.indexOf('    zh: {\n');
  const enStart = trSrc.indexOf('    en: {\n', zhStart);
  const enEnd = trSrc.indexOf('\n    },', enStart);
  const keyRe = /^      '([\w.]+)':/gm;
  const zhKeys = [...trSrc.slice(zhStart, enStart).matchAll(keyRe)].map((m) => m[1]);
  const enKeys = [...trSrc.slice(enStart, enEnd).matchAll(keyRe)].map((m) => m[1]);
  ok(zhKeys.length === 450 && enKeys.length === 450, `词典 zh/en 各 450 键（实际 ${zhKeys.length}/${enKeys.length}）`);
  ok(JSON.stringify(zhKeys) === JSON.stringify(enKeys), '词典 zh/en 键集合仍完全一致');
}

console.log(`\nchat-redesign: ${passed} passed`);
