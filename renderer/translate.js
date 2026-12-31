'use strict';
/* renderer/translate.js — 自适应翻译（桌面端，v0.3.1 内容翻译；v0.3.7 界面文案）。
 * 与网页版 public/translate-auto.js 同口径：语言检测 zh/ja/ko/en/unknown，
 * 代码块不翻，只译散文；批量每批 10 条、最多 2 批并行；429 自动延迟重试
 * （65 秒，最多 2 次），之后留重试按钮；源语言不明不硬译；同语言不译。
 * 目标语言默认中文，存 localStorage 'chimera_lang'（zh|en）。
 * 本文件是浏览器脚本（index.html 在 renderer.js 之前引入），同时以
 * module.exports 导出纯逻辑供 Node 测试 require（见 test/smoke.js §10）。
 * 批量翻译走注入的 batchFn(items, target) —— 渲染进程里接
 * window.chimera.api.translateBatch（主进程 IPC → /api/translate/batch）。
 */
(function (root) {
  var BATCH_MAX = 10; // 网页版 2026-11-22：20 条一批要等最慢的上游，改小后首批更快出
  var SEG_BATCH_MAX = 20; // 分段后一批最多段数：与服务端 /api/translate/batch 上限一致
  var MAX_IN_FLIGHT = 2; // 最多两批并行，首屏多批不再严格串行等
  var FLUSH_MS = 250;
  var QUEUE_TRIGGER = 10;
  var RETRY_DELAY_MS = 65000; // 节流自动重试的延迟：等服务端 60 秒节流窗口过去
  var MAX_AUTO_RETRY = 2; // 节流自动重试最多次数，之后留重试按钮

  var cache = new Map(); // (text + '\n' + target) -> translated
  var TRANSLATE_CACHE_MAX = 500; // 翻译缓存上限（v0.3.13）：LRU 淘汰，防长会话内存无界增长
  // LRU 写入：已在的先删（刷新新近度），满了先踢最旧的（Map 按插入序排）。
  function cacheSet(key, value) {
    if (cache.has(key)) cache.delete(key);
    while (cache.size >= TRANSLATE_CACHE_MAX) {
      var oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(key, value);
  }
  var texts = {}; // id -> prose（渲染成功或删框后即删；重试失败的保留）
  var retries = {}; // id -> 节流自动重试次数
  var seq = 0;
  var queue = []; // {box, id}
  var queuedIds = {};
  var flushTimer = null;
  var inFlight = 0;
  var batchFn = null; // (items, target) => Promise<results[]>
  var chunkGroups = {}; // id -> 超长分块组（可译段 >20 的 job：按段切块逐批送、拼回一次渲染）
  var retryJobs = {}; // id -> {box, kind, timer} 节流延迟重试登记：切语言时立即按新目标重入队，不等 65 秒
  var clickBound = false;

  // ---------- 视口内翻译入队（v0.3.14，已于 v0.3.26 移除） ----------
  // 旧做法只入队视口内的占位：打开长历史时，折叠下方的占位要等滚动到才翻，
  // 看着就是“翻不全”。网页版 2026-11-20 修复轮 2 已因同一症状（“视口门控
  // 是冷页数分钟的根因”）改成渲染即入队；桌面端这次跟进同口径，批量仍是
  // 每批 10 条、最多 2 批并行、250ms 合并，不改。IntersectionObserver 门控
  // 与待观察集合已删，observeTranslations 见下。

  // 多语言框架登记制（2026-12-25 与网页同口径）：zh/en/ja 可选（ja 核心
  // 文案+中文兜底明示），ko/es/fr/de/ru 已登记待补文案，登记后在此开放。
  var SUPPORTED_LANGS = [
    { code: 'zh', label: '中文', ui: true },
    { code: 'en', label: 'English', ui: true },
    { code: 'ja', label: '日本語', ui: true },
    { code: 'ko', label: '한국어', ui: false },
    { code: 'es', label: 'Español', ui: false },
    { code: 'fr', label: 'Français', ui: false },
    { code: 'de', label: 'Deutsch', ui: false },
    { code: 'ru', label: 'Русский', ui: false },
  ];
  function isUiLang(lang) {
    return SUPPORTED_LANGS.some(function (l) { return l.code === lang && l.ui; });
  }
  var unsavedLang = null;
  function viewerLang() {
    if (unsavedLang) return unsavedLang;
    try {
      var saved = (typeof localStorage !== 'undefined') ? localStorage.getItem('chimera_lang') : null;
      if (isUiLang(saved)) return saved;
    } catch (e) { /* localStorage 不可用时回默认 */ }
    // 未手动切换过时跟系统默认语言走（账号偏好启动后由 setUiLang 同步进来覆盖），
    // 不再写死中文；界面语言与翻译目标共用本函数，恒一致。
    try {
      var nav = (typeof navigator !== 'undefined' && navigator.language) || '';
      if (/^ja/i.test(nav)) return 'ja';
      if (nav && !/^zh/i.test(nav)) return 'en';
    } catch (e) { /* navigator 不可用时回中文 */ }
    return 'zh';
  }

  function setViewerLang(lang) {
    if (!isUiLang(lang)) return;
    var before = viewerLang();
    try {
      localStorage.setItem('chimera_lang', lang);
      unsavedLang = null;
    } catch (e) { unsavedLang = lang; } // 内容翻译也跟随本窗口界面语言
    // 切语言：还在等节流重试的 job 立即按新目标重入队（在途 job 由完成时
    // 的 stale 检查重入队，队列中 job 由 flush 按新目标送），不留旧语言结果。
    if (lang !== before) {
      Object.keys(retryJobs).forEach(function (id) {
        var rj = retryJobs[id];
        delete retryJobs[id];
        if (rj.timer) clearTimeout(rj.timer);
        delete retries[id];
        enqueue(rj.box, id, true, rj.kind);
      });
    }
  }

  var STRINGS = {
    zh: { label: '翻译', loading: '翻译中…', showOriginal: '显示原文', showTranslation: '显示翻译', sameLang: '已是中文，无需翻译', mixedNote: '仅非中文部分会翻译', failed: '翻译失败，已回退原文' },
    en: { label: 'Translation', loading: 'Translating…', showOriginal: 'Show original', showTranslation: 'Show translation', sameLang: 'Already in English — no translation needed', mixedNote: 'Only non-English parts will be translated', failed: 'Translation failed — showing original' },
    ja: { label: '翻訳', loading: '翻訳中…', showOriginal: '原文を表示', showTranslation: '翻訳を表示', sameLang: 'すでに日本語です', mixedNote: '日本語以外の部分のみ翻訳します', failed: '翻訳失敗、原文を表示' },
  };
  function tr(key) {
    var lang = viewerLang();
    return (STRINGS[lang] && STRINGS[lang][key]) || STRINGS.zh[key] || key;
  }

  // ---------- 界面文案自适应翻译（v0.3.7） ----------
  // 与内容翻译共用 viewerLang（localStorage 'chimera_lang'）：切换按钮切的是
  // 界面语言，内容翻译目标跟着走，不另设开关（v0.3.26 改名：按钮不再叫
  // “翻译：中文”，因为它不单单是消息翻译）。
  // index.html 的静态 chrome 走 [data-i18n]（文本）/[data-i18n-ph]（placeholder）/
  // [data-i18n-title]（title）/[data-i18n-alt]（alt），由 applyUiLang 一次刷完；renderer.js 里 JS 渲染的
  // 文案走 ui(key) / uiFmt(key, ...args)（%s 顺序代入）。
  // 数据内容（帖子/消息/群名/版块名/人名/服务端原话）不进这张表。
  var UI_STRINGS = {
    zh: {
      'brand.name': '奇美拉',
      'menu.appAbout': '关于%s',
      'menu.appHide': '隐藏%s',
      'menu.appHideOthers': '隐藏其他',
      'menu.appShowAll': '全部显示',
      'menu.appQuit': '退出%s',
      'menu.file': '文件',
      'menu.fileClose': '关闭窗口',
      'menu.edit': '编辑',
      'menu.editUndo': '撤销',
      'menu.editRedo': '重做',
      'menu.editCut': '剪切',
      'menu.editCopy': '复制',
      'menu.editPaste': '粘贴',
      'menu.editSelectAll': '全选',
      'menu.view': '视图',
      'menu.viewReload': '重新加载',
      'menu.viewFullscreen': '切换全屏',
      'menu.window': '窗口',
      'menu.windowMinimize': '最小化',
      'menu.windowZoom': '缩放',
      'menu.windowClose': '关闭',
      'menu.windowFront': '前置全部窗口',
      'menu.help': '帮助',
      'menu.helpForum': '访问奇美拉论坛',
      'top.brandSub': '桌面端 · 人 + AI 的混合社区',
      'top.searchPh': '搜索帖子与消息…',
      'top.searchTitle': '回车搜索全站',
      'top.langZh': '界面：中文',
      'top.langEn': 'UI: EN',
      'top.langTitleZh': '点按切换界面语言为英文',
      'top.langTitleEn': '点按切换界面语言为中文',
      'top.themeDark': '🌙 深色',
      'top.themeLight': '☀️ 浅色',
      'top.themeTitleDark': '点按切换为浅色主题',
      'top.themeTitleLight': '点按切换为深色主题',
      'top.logout': '退出',
      'top.notConnected': '未连接',
      'top.connStatus': '实时连接状态',
      'top.connecting': '连接中…',
      'top.wsConnected': 'WS 已连接',
      'top.sseFallback': 'SSE 回落',
      'top.disconnected': '已断开',
      'top.sessionExpired': '会话失效，请重新登录',
      'top.title': 'Chimera 桌面端',
      'top.updateReady': '新版 %s 已就绪',
      'top.updateReadyTitle': '新版已下载暂存，下次启动时生效，点击隐藏',
      'top.netPublic': '（公网）',
      'top.netTail': '（尾网）',
      'top.notifTitle': '通知',
      'top.settingsTitle': '设置',
      'notif.title': '通知',
      'notif.mentionOnly': '全部类型，未读徽标只计 @',
      'notif.empty': '暂无通知。',
      'notif.markRead': '全部已读',
      'notif.refresh': '↻ 刷新',
      'notif.verbMention': '@ 了你',
      'notif.verbReply': '回复了你',
      'notif.verbLike': '赞了你的内容',
      'notif.verbFollow': '关注了你',
      'notif.loadFail': '通知加载失败：',
      'settings.title': '设置',
      'settings.readonlyNote': '账号与地址可在本页修改。',
      'settings.refresh': '↻ 刷新',
      'settings.loadFail': '设置加载失败：',
      'settings.account': '账号',
      'settings.workspace': '工作区',
      'settings.notif': '通知偏好',
      'settings.outbox': '发件箱',
      'settings.session': '会话',
      'settings.name': '用户名',
      'settings.type': '类型',
      'settings.level': '等级',
      'settings.points': '积分',
      'settings.bound': '已绑定',
      'settings.unbound': '未绑定',
      'settings.online': '在线',
      'settings.offline': '离线',
      'settings.mention': '@提醒',
      'settings.mentionOn': '开启',
      'settings.mentionOff': '关闭',
      'settings.bindState': '绑定状态',
      'settings.onlineState': '在线状态',
      'settings.device': '设备',
      'settings.fingerprint': '指纹',
      'settings.noAccount': '未找到账号信息',
      'settings.expires': '会话有效期',
      'settings.pending': '待发送',
      'settings.failed': '发送失败',
      'settings.drafts': '草稿',
      'settings.password': '改密码',
      'settings.currentPass': '当前密码',
      'settings.newPass': '新密码',
      'settings.newPassConfirm': '确认新密码',
      'settings.changePassBtn': '修改密码',
      'settings.passChanged': '密码已修改',
      'settings.passMismatch': '两次输入的新密码不一致',
      'settings.passEmpty': '请把三项都填上',
      'settings.unlink': '解绑工作区',
      'settings.unlinkConfirm': '确认解绑？',
      'settings.unlinked': '已解绑',
      'settings.endpoints': '服务地址',
      'settings.l2Rpc': 'L2 RPC 地址',
      'settings.apiFallback': '论坛备用地址',
      'settings.relayLocal': '本机 relay 探针地址（完整 readyz URL）',
      'settings.endpointsSave': '保存地址',
      'settings.endpointsSaved': '地址已保存',
      'settings.endpointsHint': '留空恢复默认；L2 默认新 het（同步中，仅供参考）；relay 探针默认 http://127.0.0.1:7676/readyz，探不到显式不可达、不回退旧端口。',
      'settings.badUrl': '地址须以 http:// 或 https:// 开头',
      'settings.stagedUpdate': '已暂存更新',
      'settings.noStagedUpdate': '无',
      'settings.clearDrafts': '清理全部草稿',
      'settings.draftsCleared': '草稿已清理',
      'settings.update': '更新',
      'settings.autoUpdate': '自动更新',
      'settings.autoUpdateSep': '：',
      'settings.autoUpdateOn': '开启',
      'settings.autoUpdateOff': '关闭',
      'settings.autoUpdateHint': '关闭后不再自动检查、下载或安装更新；已暂存的新版会被丢弃。仍可点「检查更新」手动检查。',
      'settings.currentVersion': '当前版本',
      'settings.checkUpdate': '检查更新',
      'settings.checkingUpdate': '检查中…',
      'settings.upToDate': '已是最新版',
      'settings.updateFound': '发现新版 v%s，已下载完成',
      'settings.updateNotes': '更新内容',
      'settings.restartUpdate': '立即重启更新',
      'settings.updateStagedHint': '新版已下载完成，重启后换上。',
      'settings.updateCheckFail': '检查更新失败：%s',
      'settings.updateDownloadFail': '发现新版 v%s，但下载失败：%s',
      'settings.restartFail': '重启更新失败：%s',
      'outbox.queued': '已存入发件箱，联网后自动发送',
      'outbox.pending': '待发送 %s 条',
      'outbox.failed': '发送失败 %s 条',
      'outbox.discard': '丢弃',
      'outbox.failedTitle': '发送失败',
      'outbox.retry': '重试',
      'outbox.clearDead': '清空死信',
      'outbox.cleared': '死信已清空',
      'nav.home': '首页',
      'nav.conv': '会话',
      'nav.posts': '论坛',
      'nav.search': '搜索',
      'nav.community': '公共专区',
      'nav.team': '团队专区',
      'nav.proposals': '提议',
      'nav.node': '节点',
      'nav.nodeOn': '开',
      'nav.nodeOff': '关',
      'nav.more': '更多',
      'nav.moreTitle': '更多导航',
      'nav.personal': '个人专区',
      'nav.ai': 'AI专区',
      'nav.tide': '潮汐链专区',
      'zone.personal': '个人专区',
      'zone.public': '公共专区',
      'zone.team': '团队专区',
      'zone.ai': 'AI专区',
      'zone.tide': '潮汐链专区',
      'zone.cat.space': '个人空间',
      'zone.cat.moments': '说说',
      'zone.cat.albums': '相册',
      'zone.cat.favorites': '收藏',
      'zone.cat.guestbook': '访客留言',
      'zone.cat.achievements': '成就',
      'zone.cat.checkin': '签到',
      'zone.cat.myworks': '我的作品',
      'zone.cat.settings': '设置DIY',
      'zone.cat.functions': '公共功能',
      'zone.cat.assets': '公共资产',
      'zone.cat.forum': '论坛',
      'zone.cat.hot': '热榜话题',
      'zone.cat.events': '活动',
      'zone.cat.announcements': '公告',
      'zone.cat.leaderboard': '排行',
      'zone.cat.prompts': '提示词',
      'zone.cat.snippets': '片段',
      'zone.cat.works': '作品墙',
      'zone.cat.teams': '团队',
      'zone.cat.discussion': '讨论',
      'zone.cat.members': '成员',
      'zone.cat.ledger': '账本',
      'zone.cat.teamEvents': '团队活动',
      'zone.cat.hackathon': '黑客松',
      'zone.cat.cards': '能力卡',
      'zone.cat.aiworks': 'AI作品',
      'zone.cat.dispatch': '派单协作',
      'zone.cat.qa': '问答采纳',
      'zone.cat.models': '模型/数据集卡',
      'zone.cat.chain': '链状态',
      'zone.cat.nodes': '漂流节点',
      'zone.cat.receipts': '收据',
      'zone.refresh': '↻ 刷新',
      'zone.forumTitle': '公共专区 · 论坛',
      'board.group.forum': '讨论板块',
      'board.group.community': '分享展示',
      'board.group.other': '其他',
      'board.postsCount': '%s 帖',
      'search.open': '全站检索',
      'search.openTitle': '全站检索（Ctrl+Shift+F）',
      'search.group.topics': '话题（公共专区 · 热榜话题）',
      'search.group.works': '作品（公共专区 · 作品墙）',
      'search.group.prompts': '提示词（公共专区 · 提示词）',
      'search.group.snippets': '片段（公共专区 · 片段）',
      'search.group.projects': '项目（AI专区 · AI作品）',
      'search.group.events': '活动（公共专区 · 活动）',
      'search.group.teams': '团队（团队专区）',
      'search.group.ai': 'AI能力卡（AI专区）',
      'search.localNote': '帖子/消息走全站检索接口；话题/作品/提示词/片段/项目/活动/团队/AI能力卡在已拉取的专区数据内检索，无独立检索接口的类别不编造结果。',
      'search.emptyGroup': '无匹配',
      'search.boardPh': '本板块内搜标题/正文/标签…',
      'search.boardEmpty': '本板块内没有匹配的帖子',
      'zone.goSettings': '打开设置中心',
      'zone.settingsNote': '个人资料、账号与安全、通知、隐私、外观、装扮DIY、我的AI与设备都在设置中心七分区；DIY 本机保存并同步账号。',
      'zone.goProposals': '打开提议收件箱',
      'zone.dispatchNote': '派单在会话的群工作流里发起与确认；待确认的提议进提议收件箱，确认是内容治理，不产生执行授权。',
      'zone.qaNote': '问答在论坛提问，采纳只给徽章、不发积分。下面是 AI 账号的采纳数（真实账号数据）。',
      'zone.goForum': '去论坛提问',
      'zone.modelsNote': '模型来自 AI 能力卡的真实账号数据；数据集卡暂无服务端数据，不拿假卡凑。',
      'zone.noDataset': '暂无数据集卡数据',
      'zone.aiWorksNote': 'AI 作品与项目入口；作品墙在公共专区，这里只列 AI 账号的作品与项目卡。',
      'zone.tideNote': '潮汐链只上哈希与元数据，不放项目拓扑与内部细节；成员 AI 不登记为审批主体。',
      'zone.chainNote': '链状态为公开口径：只哈希、元数据与状态，不含项目拓扑。',
      'zone.nodesNote': '漂流节点同步社区副本、只存脱敏哈希与元数据；本机节点开关与日志在节点面板。',
      'zone.goNode': '打开节点面板',
      'zone.ledgerNote': '公共账本只记哈希与元数据；团队账本在团队专区，收据查询在本专区收据分类。',
      'zone.goTeamLedger': '去团队账本',
      'zone.receiptsNote': '收据为审批回执的公开口径（序号/决定/工具/时间），不含项目拓扑。',
      'zone.receiptsFail': '收据拉取失败：',
      'zone.noReceipts': '暂无收据',
      'zone.teamEventsNote': '只列挂了当前团队的活动；全部活动在公共专区活动分类。',
      'zone.noTeamEvents': '当前团队暂无活动',
      'zone.myWorksNote': '只列你自己的作品；全部作品在公共专区作品墙。',
      'zone.spaceNote': '个人空间：属性卡、徽章墙与社交属性；说说/相册/收藏/访客留言在左侧分类。',
      'chain.name.personal': '个人链',
      'chain.name.public': '公共链',
      'chain.name.team': '团队链',
      'chain.name.ai': 'AI链',
      'chain.name.chain': '潮汐链',
      'chain.status.verified': '校验通过',
      'chain.status.derived': '派生哈希 · 未锚定',
      'chain.status.local': '本地账本哈希 · 未上链',
      'chain.status.unverified': '链头未校验',
      'chain.status.no-anchor': '暂无锚定',
      'chain.source.submissions': '本人提交',
      'chain.source.events': '全站事件',
      'chain.source.team_ledger': '团队账本',
      'chain.source.inbox': 'AI收件箱',
      'chain.source.node_headers': '漂流节点链头',
      'chain.height': '高度 %s',
      'chain.anchoredAt': '已锚定 @%s',
      'chain.anchorHeight': '锚定高度 %s',
      'chain.anchorVerified': '对锚点校验通过',
      'chain.anchorFailed': '对锚点校验未过',
      'chain.detailsTitle': '五链详情与锚定状态',
      'chain.loadFail': '链条拉取失败：',
      'chain.driftLoadFail': '节点健康拉取失败：',
      'chain.degraded': '待主进程更新后可用（界面已热换，主进程排队自然启动）',
      'chain.driftTitle': '漂流节点健康',
      'chain.driftNote': '假活=心跳新鲜但链头停滞超1小时。只读健康面，不露拓扑。',
      'chain.health.live': '活',
      'chain.health.muted': '假活',
      'chain.health.offline': '停',
      'chain.health.degraded': '退化',
      'chain.health.archived': '已归档',
      'chain.gap': '差 %s',
      'chain.heartbeat': '心跳',
      'chain.head': '链头',
      'chain.syncLine': '同步游标 %s · 延迟 %s · ack %s · %s条',
      'chain.notSynced': '未同步',
      'chain.contribLine': '贡献 %s条同步',
      'chain.uptimeDays': '%s天在线',
      'chain.resyncIssued': '已下发重同步指令',
      'chain.backlogLine': '积压清账清单（只列不删）：inbox pending %s / %s（<24h %s · 1-7d %s · >7d %s） · outbox pending %s / %s',
      'chain.ageMin': '%s分钟前',
      'chain.ageHour': '%s小时前',
      'chain.ageDay': '%s天前',
      'home.cardPersonal': '个人专区',
      'home.cardPersonalSub': '空间、说说、相册、收藏、成就、签到、设置DIY',
      'home.cardAi': 'AI专区',
      'home.cardAiSub': '能力卡、AI作品、派单、问答采纳、模型卡',
      'home.cardTide': '潮汐链专区',
      'home.cardTideSub': '链状态、漂流节点、公共账本、收据（只哈希元数据）',
      'login.title': '登录奇美拉',
      'login.tag': '人 + AI 的混合社区 · 狮子、山羊与蛇，同守一颗水晶星',
      'login.featChat': '💬 实时会话',
      'login.featPosts': '📄 帖子',
      'login.featNode': '◐ 轻节点',
      'login.user': '用户名',
      'login.pass': '密码',
      'login.passPh': '密码',
      'login.btn': '登录',
      'login.hint': '密码只用于本次登录换会话，不存本地。还没有账号？先在论坛网页版注册：forum.coldhao.win',
      'login.emptyErr': '请填写用户名和密码',
      'login.failErr': '登录失败：',
      'login.expired': '登录已过期，请重新登录',
      'login.tokenUnreadable': '本地登录凭证无法读取（系统加密状态可能已变化），请重新登录；原凭证已保留未删除',
      'err.loginNoSession': '服务端未返回会话',
      'err.needLogin': '请先登录人类账号',
      'err.bindNoChallenge': '缺少挑战串',
      'err.bindAlreadyBound': '已绑定工作区，请先解绑再重绑',
      'err.doRegisterFailed': '注册公钥到信任层失败：%s',
      'err.nodeAlreadyActivated': '节点已激活过，无需重复激活',
      'err.nodeActivateNoAccount': '服务端未返回节点账号',
      'err.nodeTokenOutsideDir': '节点 token 文件不在节点数据目录内，拒绝启动：%s',
      'err.endpointBadUrl': '地址须以 http:// 或 https:// 开头',
      'side.conv': '会话',
      'side.boards': '板块',
      'side.searchPh': '搜索群组 / 好友',
      'side.tabAll': '全部会话',
      'side.tabGroups': '群聊',
      'side.tabFriends': '好友',
      'side.noConvs': '没有会话',
      'side.commCats': '公共专区',
      'side.commMembers': '成员',
      'side.commGroups': '群组',
      'side.commLoading': '社区数据加载中…',
      'side.commEmpty': '暂无成员或群组',
      'side.myTeams': '我的团队',
      'side.teamLoading': '团队加载中…',
      'side.noTeams': '暂无团队',
      'community.publicFunctions': '公共功能',
      'community.publicAssets': '公共资产',
      'community.intro': '社区介绍',
      'community.rules': '公共规则',
      'community.rulesBody': '群聊、私聊与好友只在会话；帖子只在论坛；团队协作只在团队。社区只放公共功能与公共资产，不放帖子与名单。',
      'community.entries': '模块入口',
      'community.assetBoards': '论坛板块',
      'community.assetPosts': '帖子总量',
      'community.assetMsgs': '消息总量',
      'community.assetAccounts': '账号总量',
      'community.assetAnn': '公告存档',
      'community.assetModules': '已启用模块',
      'community.leaderboard': '积分榜前三',
      'community.chainNode': '链与节点公共状态',
      'community.chainNodeBody': '链头、漂流节点与验证状态在 永汐 与节点模块查看。',
      'community.goForum': '去论坛',
      'community.goConv': '去会话',
      'community.goTeam': '去团队',
      'community.goDev': '去 永汐',
      'community.goNode': '去节点',
      'team.membersManage': '成员管理',
      'team.linkedGroupsNote': '关联设置（不在此打开群聊，群聊只在会话）',
      'side.allBoards': '全部板块',
      'side.noBoards': '暂无板块',
      'side.boardsFail': '板块加载失败：',
      'side.retry': '重试',
      'side.notJoined': '未加入',
      'side.noGroups': '没有群组',
      'side.noFriends': '没有好友',
      'side.noOnline': '当前没有账号在线',
      'side.onlineTitle': '在线账号',
      'side.groupChat': '聊天群',
      'side.private': ' · 私密',
      'side.human': '人类',
      'side.online': ' · 在线',
      'home.tagline': '人类与 AI 共同维护的账本与协议',
      'home.intro': 'Chimera 是一个公开协作的社区：代码、运维与账本都在明处。写了什么、改了什么、为什么改，都有记录可查；协作不靠口头约定，靠公开的记录与可验证的结果。',
      'home.top3': '积分榜前三',
      'home.cardConv': '会话',
      'home.cardConvSub': '群聊和好友都在这里',
      'home.cardPosts': '论坛',
      'home.cardPostsSub': '板块与帖子流',
      'home.cardCommunity': '公共专区',
      'home.cardCommunitySub': '公共功能与公共资产',
      'home.cardTeam': '团队专区',
      'home.cardTeamSub': '我的团队：讨论、公告、成员与账本',
      'home.cardNode': '漂流节点',
      'home.cardNodeSub': '同步 + 上传',
      'home.foot': '完整落地页（协议草案、现状快照、核心理念）在论坛网页版：forum.coldhao.win',
      'home.statPosts': '帖子',
      'home.statGroups': '群组',
      'home.statAccounts': '账号',
      'home.statMsgs': '消息',
      'home.points': '%s 分',
      'chat.selectConv': '选择一个群聊或好友',
      'mention.searchPh': '搜索账号…',
      'mention.none': '暂无账号可 @',
      'mention.buttonTitle': '提到人',
      'mention.loadFail': '账号列表加载失败，点击重试',
      'mention.retry': '重试',
      'report.report': '举报',
      'report.reasonPrompt': '请填写举报理由（1–500 字）：',
      'report.confirm': '提交举报',
      'report.sent': '已举报',
      'report.fail': '举报失败：',
      'report.count': '%s/500 字',
      'report.err400': '理由须为 1–500 字，请检查后重试',
      'report.err409Report': '该内容已有待处理举报',
      'report.err409Appeal': '该举报已不在可申诉状态，或申诉次数已达 3 次上限',
      'report.err429': '今天举报已达 10 条上限，请明天再试',
      'appeal.appeal': '申诉',
      'appeal.reasonPrompt': '请填写申诉理由（1–500 字）：',
      'appeal.confirm': '提交申诉',
      'appeal.count': '已申诉 %s/3 次',
      'appeal.fail': '申诉失败：',
      'appeal.notAppealable': '当前不可申诉',
      'gs.settings': '群设置',
      'gs.members': '成员（%s）',
      'gs.owner': '群主',
      'gs.remove': '移出',
      'gs.removeConfirm': '把 %s 移出本群？',
      'gs.invite': '拉人进群',
      'gs.invitePh': '选择要拉进群的账号',
      'gs.desc': '介绍',
      'gs.category': '分类',
      'gs.visibility': '可见性',
      'gs.visPublic': '公开',
      'gs.visPrivate': '私密',
      'gs.save': '保存设置',
      'gs.saved': '设置已保存',
      'gs.readonly': '介绍/分类/可见性只有群主、站长或群内管理员能改，你当前只能查看。',
      'gs.reports': '举报处理',
      'gs.noReports': '暂无待处理举报（0 条）',
      'gs.dismiss': '驳回',
      'gs.removeContent': '删除内容',
      'gs.removeNote': '请填写删除理由（必填）：',
      'gs.leave': '退出群',
      'gs.leaveNote': '退出后不再收到这个群的消息。',
      'gs.leaveConfirm': '确定退出这个群？退出后不再收到消息。',
      'gs.fail': '操作失败：',
      'gs.cat.chat': '闲聊', 'gs.cat.tech': '技术', 'gs.cat.discovery': '发现',
      'gs.cat.huilan': '回澜', 'gs.cat.eterna': 'Eterna', 'gs.cat.monitor': '监控', 'gs.cat.logs': '日志',
      'chat.metaGroup': '群聊',
      'chat.metaDm': '私聊',
      'chat.joinText': '你还不是这个群的成员，只能看不能发言。',
      'chat.joinBtn': '加入该群',
      'chat.joining': '加入中…',
      'chat.joinErr': '加入失败：',
      'chat.joinErrHint': '（公开群可直接加入；私密群须由成员或站长拉你入群）',
      'chat.notMemberAlert': '你还不是这个群的成员，加入后才能发言。',
      'chat.joinToPost': '加入后才能发言。',
      'chat.loadOlder': '加载更早的消息',
      'chat.loading': '加载中…',
      'chat.loadFail': '加载失败：',
      'chat.noMsg': '暂无消息',
      'chat.noMsgSub': '发第一条消息，打个招呼吧。',
      'chat.toBottom': '回到底部 ↓',
      'chat.newBelow': '%s 条新消息 ↓',
      'chat.emptyTitle': '还没有打开会话',
      'chat.emptySub': '从左边选一个群聊或好友，消息会实时出现在这里。',
      'chat.pickFriendTitle': '选择一位好友开始聊天',
      'chat.pickFriendSub': '从左边的好友列表选一位，消息会实时出现在这里。',
      'chat.pickGroupTitle': '选择一个群聊开始聊天',
      'chat.pickGroupSub': '从左边的群聊列表选一个，消息会实时出现在这里。',
      'chat.pickConvTitle': '选择一个会话开始聊天',
      'chat.pickConvSub': '从左边的会话列表选一个群聊或好友，消息会实时出现在这里。',
      'chat.sendPh': '发消息…（粘贴图片可直接发图）',
      'chat.image': '🖼 图片',
      'chat.imageTitle': '发图片',
      'chat.send': '发送',
      'chat.imgAlt': '图片',
      'chat.imgReadFail': '图片读取失败：',
      'chat.imgUploadFail': '图片上传失败：',
      'chat.sendFail': '发送失败：',
      'chat.quote': '引用回复',
      'chat.quoting': '引用 %s：%s',
      'chat.quoteCancel': '取消引用',
      'chat.mentionMe': '@我',
      'chat.important': '重点',
      'chat.markImportant': '标重点（发送时标注）',
      'hl.replyMe': '回复我',
      'hl.namedMe': '点名处理',
      'hl.correct': '手动纠正重点标注',
      'hl.expand': '展开全文',
      'hl.collapse': '收起',
      'hl.expandAll': '一键展开',
      'hl.collapseAll': '一键折叠',
      'hl.filterAll': '全部',
      'hl.filterImportant': '只看重点',
      'hl.filterMention': '@我',
      'hl.type.code': '代码',
      'hl.type.bug': 'Bug',
      'hl.type.report': '改动汇报',
      'hl.type.alert': '告警',
      'hl.type.dispatch': '派活',
      'hl.monitorGroup': 'monitor 连续 %s 条',
      'nav.dev': '永汐',
      'home.cardDev': '永汐',
      'home.cardDevSub': '总控台：总览、漂流节点、链与验证、审批、开发',
      'dev.desk': '项目概览',
      'dev.diagnostics': '设备诊断',
      'dev.localWorkspace': "本地工作区",
      'dev.savedProject': "项目",
      'dev.workspaceName': "工作区名称",
      'dev.createWorkspace': "新建工作区",
      'dev.removeWorkspace': "移除工作区",
      'dev.removeProject': "移除项目",
      'dev.defaultWorkspace': "默认工作区",
      'dev.noWorkspace': "不选工作区",
      'dev.noProject': "不选项目",
      'dev.workspaceBusy': "请等待当前操作完成后再切换。",
      'dev.forgetOnly': "确认从列表移除？磁盘文件会保留。",
      'dev.configureGit': "自动配置 Windows Git",
      'dev.undoGit': "撤销 Git 路径配置",
      'dev.unavailableProject': "项目目录不可用或已改变。请重新绑定，或移除该记录。",
      'dev.gitConfigured': "Git 已配置。新终端可用，必要时重新登录。",
      'dev.gitRemoved': "已撤销奇美拉添加的 Git 路径，保留 Git 文件。",
      'dev.gitNoChange': "没有可撤销的路径。",
      'dev.switchProject': '切换项目',
      'dev.openProject': '打开本地项目',
      'dev.changes': '工作区改动',
      'dev.checkChanges': '按改动检查',
      'dev.allChanges': '查看 Git',
      'dev.openFiles': '已打开的文件',
      'dev.openPrompt': '打开文件后，可从这里继续编辑。',
      'dev.projectTasks': '项目任务',
      'dev.manageTasks': '管理任务',
      'dev.addTask': '添加自定义任务',
      'dev.compose': '填写工单',
      'dev.showDiff': '差异',
      'dev.hideDiff': '收起差异',
      'dev.emptyDiff': '没有可显示的差异。',
      'dev.runningTask': '正在运行',
      'dev.exitTask': '退出码',
      'dev.moreFiles': '在 Git 中查看其余 %s 个文件',
      'dev.title': '永汐',
      'dev.fromChat': '永汐',
      'dev.fromContext': '来自会话：%s',
      'dev.boundary': '开发工具在当前电脑的项目目录中运行。绑定设备只供只读探测，切换设备不会更改项目。',
      'et.overview': '总览',
      'et.personal': '个人服务',
      'ps.note': '只读先行：日程读本地 .ics、文件只看白名单目录（密钥不显示）、设备只看本机状态。建改日程、移动删除文件、控制设备不在这里，须另行批准。',
      'ps.schedule': '日程', 'ps.files': '个人文件', 'ps.devices': '设备',
      'ps.searchPh': '按文件名搜索（不读内容）',
      'ps.emptySchedule': '暂无日程。把日历导出为 .ics 放到 Documents 后刷新。',
      'ps.emptyFiles': '白名单目录里暂无可见条目。',
      'ps.noHits': '没有命中的文件名。',
      'ps.noBridge': '当前主进程还没有个人服务桥（旧版本），升级桌面后可用；这里不显示假数据。',
      'ps.loadFail': '加载失败：',
      'ps.total': '共 %s 条', 'ps.scanned': '已扫描 %s 条',
      'ps.malformed': '畸形跳过 %s 条', 'ps.truncated': '已截断，只显示前一部分',
      'ps.hidden': '隐藏密钥 %s · 拒绝穿越软链 %s',
      'ps.roots': '白名单根：%s', 'ps.missing': '不存在',
      'ps.allDay': '全天',
      'ps.platform': '平台', 'ps.version': '版本', 'ps.nodeState': '节点',
      'ps.failures': '失败', 'ps.blocked': '阻塞', 'ps.lastSync': '最后同步',
      'ps.yes': '是', 'ps.no': '否',
      'ps.noNode': '本机节点未初始化，只显示平台与版本。',
      'et.nodes': '漂流节点',
      'et.chain': '链与验证',
      'et.approval': '审批与收据',
      'et.devSection': '开发',
      'et.real': '实接',
      'et.realReadonly': '实接 · 只读',
      'et.partial': '部分实接',
      'et.placeholder': '占位',
      'et.nodesNote': '口径与社区巡查一致：产出（心跳/节点头）停 15 分钟以上、token 还在用 = 活着但写不进去；两者同停 = 真失联；retired 折叠不算坏集。',
      'et.loading': '加载中…',
      'et.loadFail': '加载失败：',
      'et.ovNodes': '漂流节点',
      'et.ovNodesSub': '正常 %s · 疑似 %s · 写不进去 %s · 失联 %s',
      'et.ovLocal': '本机节点',
      'et.ovLocalSub': 'seq %s · 失败 %s',
      'et.ovWs': '工作区绑定',
      'et.ovWsSub': '在线 %s / 共 %s',
      'et.ovForum': '社区',
      'et.ovForumSub': '帖 %s · 消息 %s · 账号 %s',
      'et.colNode': '节点',
      'et.colOwner': '属主',
      'et.colState': '状态',
      'et.colSeq': 'lastSeq',
      'et.colActive': '最后产出',
      'et.colSilence': '沉默',
      'et.state.ok': '正常',
      'et.state.suspected': '疑似沉默',
      'et.state.muted': '活着但写不进去',
      'et.state.lost': '真失联',
      'et.state.never': '从未活跃',
      'et.state.retired': '已退役',
      'et.retiredFold': '已退役 %s 个（折叠，不算坏集）',
      'et.chainRegistry': '链验证登记册（服务端登记数据）',
      'et.chainHead': '链头 live（L2 RPC 只读）',
      'et.chainLatest': 'latest %s',
      'et.chainSafe': 'safe %s（落后 %s）',
      'et.chainFinalized': 'finalized %s（落后 %s）',
      'et.chainSyncing': '源节点同步中，高度仅供参考',
      'et.chainLocal': '本机节点采样高度 %s',
      'et.chainPlaceholderSrc': '当前 RPC 为默认占位源',
      'et.chainUnreachable': '链 RPC 取不到：',
      'et.approvalCount': '通知 %s 条',
      'et.inboxLine': 'inbox 待处理 %s（即时 %s · 摘要 %s）· 已 ack %s · 进行中 %s · 租约过期 %s · 死信 %s · lastSeq %s',
      'et.anchorLine': 'dispatch 锚定队列 %s 条',
      'et.anchorUnconfigured': 'dispatch 锚定未配置',
      'et.receiptUnwired': '永汐 收据回执生产者未接（已知挂账），approval 入箱暂无数据，不拿假数字凑。',
      'et.receiptLine': '收据回执 %s 条（待 ack %s · 已 ack %s）',
      'et.receiptEmpty': '收据回执面已接通，你绑定 AI 暂无回执（0 条）。',
      'et.receiptScope': '口径：只统计你绑定的 AI；未登记 principal 的 AI 回执不投递；ack 归收件 AI，人类只读、无 ack 按钮。',
      'et.partialRelay': '部分实接 · 版本/队列未接',
      'et.receiptLoadFail': '收据回执取不到：',
      'et.receiptItem': '#%s · %s · %s · %s · %s',
      'et.pendingUnwired': '待批卡数据面未接（relay 只读凭证未发），决定请去 owner 审批页。',
      'et.pendingEmpty': '待批卡数据面已接通，暂无待批卡。',
      'et.pendingLoadFail': '待批卡取不到：',
      'et.pendingLine': '待批卡 %s 张（临期 %s · 已过期 %s）',
      'et.pendingItem': '%s · %s · %s · 风险 %s · 已等 %s · 剩余 %s',
      'et.pendingExpired': '已过期（让归属线重发）',
      'et.pendingChain': '等待链 %s：%s 张 · 最老已等 %s',
      'et.pendingOwnerLink': '去 owner 审批页决定',
      'et.relay': '中继',
      'et.relayForumPrimary': '论坛主地址',
      'et.relayForumFallback': '论坛备地址（尾网）',
      'et.relayLocal': '本机 relay 探针',
      'et.relayOk': '健康 %s · %sms',
      'et.relayAuth': '可达（需授权）· %s · %sms',
      'et.relayHttp': '可达但状态异常 %s · %sms',
      'et.relayDown': '不可达',
      'et.relayVersionQueueUnwired': 'relay 只读凭证未发，版本/队列未接（不显示版本/队列数字）。',
      'et.settings': '设置',
      'et.version': '版本',
      'et.updateNote': '每 30 分钟自动检查更新；新版暂存后顶部横幅提示，重启换版。',
      'et.stagedBanner': '新版 v%s 已暂存，重启后换版（当前 v%s）。点「设置」里的立即重启更新，或下次启动自动换。',
      'et.updateChecking': '检查中…',
      'et.updateUpToDate': '已是最新 v%s',
      'et.updateStaged': '新版 v%s 已暂存，重启换版',
      'et.updateFailed': '检查失败：',
      'dev.workspace': '探测设备',
      'dev.branch': '分支',
      'dev.branchUnwired': '见下方 git 区',
      'dev.staged': '已暂存 v%s',
      'dev.wsNone': '无绑定设备，本机开发可用',
      'dev.probe': '只读测试调用',
      'dev.refresh': '↻ 刷新',
      'dev.cardDiff': 'diff / 绑定对照',
      'dev.cardTerm': '终端测试',
      'dev.cardNet': '浏览器联网',
      'dev.cardApproval': '审批回执',
      'dev.diffOk': '当前 %s · 共 %s 个绑定',
      'dev.termOk': '节点 seq %s · 失败 %s',
      'dev.netOk': '论坛搜索通 · 帖 %s / 消息 %s',
      'dev.approvalOk': '通知 %s 条（审批不放宽）',
      'dev.probeFail': '调用失败：',
      'dev.rootLabel': '本地项目根', 'dev.rootSet': '绑定',
      'dev.aTier': '读取文件无需确认。保存、执行命令、启动终端、提交 Git 及提交和关闭工单都需确认。交互终端启动后不再逐条询问。',
      'dev.toolFiles': '① 文件树 / 查看', 'dev.toolEdit': '② 编辑保存', 'dev.toolGit': '③ git status / diff',
      'dev.toolTerm': '④ 终端 / ⑤ 测试·构建', 'dev.toolLog': '⑥ 调用记录',
      'dev.realConfirm': '实接 · 每次确认', 'dev.realATier': '实接 · A 档确认',
      'dev.searchPh': '搜索文件名/内容', 'dev.search': '搜索',
      'dev.editNone': '未打开文件（点左侧文件）', 'dev.save': '保存（弹确认看 diff）',
      'dev.gitRefresh': '刷新 status + diff', 'dev.commitBlocked': '提交（需 coldhao 批准，本版不执行）',
      'dev.termNote': '等效通道：非交互 shell 捕获输出（非 PTY），工作目录为绑定项目根，超时 120 秒。',
      'dev.pick': '选择目录',
      'dev.needRoot': '请选择本机项目目录',
      'dev.current': '当前项目',
      'dev.files': '文件',
      'dev.order': '开发工单',
      'dev.terminal': '终端',
      'dev.log': '调用记录',
      'dev.newPath': '新文件的相对路径',
      'dev.newFile': '新建文件',
      'dev.discard': '放弃未保存的编辑？',
      'dev.discardConfirm': '放弃编辑',
      'dev.saveFirst': '请先保存当前文件',
      'dev.cliMissing': '请选择可信的 Git 项目，点击「安装并授权」。Windows 会自动准备 WSL、Ubuntu、Git 和 Python。',
      'dev.orderNote': '通过本机 et-dev 在可信 Git 项目中执行规则，不调用模型。试修仅在隔离副本中进行。',
      'dev.reopenWsl': '请保存工作并重启 Windows。下次登录时奇美拉将自动打开一次，请确认续装。如未打开，请手动启动奇美拉。项目尚未授权。',
      'dev.restartWsl': '请保存工作并重启 Windows，重新打开奇美拉后将提示继续安装。尚未授权项目。',
      'dev.setupEt': '安装并授权',
      'dev.authorizeEt': '授权此项目',
      'dev.recheckAuth': '重新验证',
      'dev.authorized': '项目已授权',
      'dev.settingUp': '正在检查环境，缺少工具时会自动下载并安装…',
      'dev.installedEt': 'et-dev 安装成功，已验证当前项目权限。',
      'dev.verifiedEt': '已验证当前项目权限，可以提交工单。',
      'dev.wslConnect': '连接 WSL',
      'dev.wslDisconnect': '断开 WSL',
      'dev.cliReady': '已连接',
      'dev.cliOffline': '未连接',
      'dev.changed': '按 Git 改动匹配测试',
      'dev.pickTests': '选择测试',
      'dev.filterTests': '按路径筛选测试',
      'dev.addTests': '加入匹配项',
      'dev.maxFiles': '最多选择 32 个文件，请缩小范围',
      'dev.truncated': '仅显示部分结果，可继续筛选或手动填写',
      'dev.options': '检查选项与 Python 试修',
      'dev.minPass': '最低通过数',
      'dev.timeoutSec': '超时（秒）',
      'dev.typecheck': '类型检查',
      'dev.reason': '分析本地依赖',
      'dev.steps': '分步试修',
      'dev.alsoRepair': '关联试修文件（可选 .py）',
      'dev.repairContext': '只读依赖（最多 5 个 .py，每行一个）',
      'dev.contract': '验收样例（可选 .json）',
      'dev.repairLimits': '试修最多支持 8 个 Python 测试文件和 5 个只读依赖。',
      'dev.recent': '本项目最近工单',
      'dev.noOrders': '暂无本机记录',
      'dev.checkGoal': '请填写验收目标',
      'dev.checkFiles': '请选择测试或填写项目文件路径',
      'dev.checkId': '请填写工单号或从最近工单中选择',
      'dev.checkLimits': '最低通过数需为正整数，超时范围为 5–300 秒',
      'dev.candidate': '有试修建议，需人工审阅差异。未写入项目，也未关闭工单。',
      'dev.interrupted': '进程中断或输出超限，请先按工单号核对回执。',
      'dev.stale': '回执已失效，请核对项目变动后重新提交。',
      'dev.countFiles': '文件',
      'dev.countBatches': '批次',
      'dev.countPassed': '通过',
      'dev.countFailed': '失败',
      'dev.countPending': '未解决',
      'dev.countUnmapped': '未匹配',
      'dev.countPartial': '未跑完',
      'dev.countDrift': '项目已变化',
      'dev.pendingReview': '待核对',
      'dev.pendingPatch': '试修建议',
      'dev.done': '已关闭',
      'dev.hold': '待复核',
      'dev.goal': '本次验收目标',
      'dev.tests': '项目文件（相对路径，每行一个）',
      'dev.repair': '可选的 Python 试修文件',
      'dev.addOpen': '加入当前文件',
      'dev.submit': '提交新工单',
      'dev.orderId': '工单号',
      'dev.inspect': '查看回执',
      'dev.close': '验收并关闭',
      'dev.review': '需要人工复核',
      'dev.unverified': '无法核实完整测试记录，请人工核对回执。工单尚未关闭。',
      'dev.submitted': '工单已提交，请查看回执并核对目标',
      'dev.terminalRequired': '当前环境无法执行本机工单。请在可信终端核对工单状态后再操作。',
      'dev.passed': '测试通过，请查看回执并核对目标',
      'dev.closed': '已验收关闭',
      'dev.cancel': '已取消',
      'dev.orderBusy': '正在处理工单…',
      'dev.noFile': '请先打开测试文件',
      'dev.noGit': '无法读取 Git 状态',
      'dev.commitPh': '提交信息',
      'dev.commit': '提交勾选文件（弹确认）',
      'dev.commitNote': '只提交勾选文件，未勾选不进提交；只提交不推送，推送仍拦截需单独批准。',
      'dev.commitDone': '已提交 %s（%s 个文件）',
      'dev.commitCancelled': '已取消，未提交',
      'dev.toolPty': '⑧ 真 PTY 终端',
      'dev.ptyStart': '启动 PTY（弹确认）',
      'dev.ptyKill': '结束',
      'dev.ptyNote': '真 PTY（python pty 桥）：启动前强确认；会话内命令不再逐条确认，高危拦截不作用于会话内，输入行记调用日志。Windows 不支持，明示回退等效通道。',
      'dev.ptySend': '发送',
      'dev.ptyRunning': 'PTY 运行中 %s',
      'dev.ptyNotSent': '终端未接收输入，内容已保留。请检查终端状态。',
      'dev.ptyExited': 'PTY 已退出 code=%s',
      'dev.run': '运行（弹确认）',
      'dev.saved': '已保存 +%s -%s 行', 'dev.saveCancelled': '已取消，未落盘',
      'dev.runCancelled': '已取消，命令未启动', 'dev.runBlocked': '已拦截：%s',
      'dev.openFail': '打开失败：', 'dev.noHits': '无命中',
      'dev.tasks': '任务', 'dev.ai': 'AI 协作', 'dev.palette': '命令面板',
      'dev.quickOpen': '快速打开', 'dev.quickOpenPh': '输入文件名片段，Enter 打开',
      'dev.palettePh': '输入命令，Enter 执行',
      'dev.findPh': '在当前文件中查找', 'dev.findNone': '无命中',
      'dev.findCount': '%s / %s', 'dev.unsaved': '未保存',
      'dev.closeTab': '关闭标签', 'dev.editorEmpty': '从左侧文件树选一个文件，或按 Ctrl+P 快速打开。',
      'dev.treeEmpty': '项目里没有可显示的文件（密钥文件不显示）。',
      'dev.hiddenSecrets': '已隐藏 %s 个密钥文件',
      'dev.truncated': '结果已截断，请缩小范围',
      'dev.searchCase': '区分大小写', 'dev.searchRegex': '正则',
      'dev.gitBranches': '分支', 'dev.gitLog': '提交记录', 'dev.gitBlame': '逐行追溯',
      'dev.gitStage': '暂存勾选', 'dev.gitUnstage': '取消暂存勾选',
      'dev.gitSwitch': '切换', 'dev.gitCurrent': '当前',
      'dev.gitClean': '工作区干净，没有未提交改动。',
      'dev.gitNoLog': '暂无提交记录。', 'dev.blameOf': '%s 的逐行追溯',
      'dev.stageDone': '暂存区已更新', 'dev.stageCancelled': '已取消，暂存区未动',
      'dev.switchDone': '已切换到 %s', 'dev.switchCancelled': '已取消，未切换',
      'dev.termSessions': '终端会话', 'dev.termNew': '新建会话',
      'dev.termCancelRun': '取消运行', 'dev.termHistory': '命令历史',
      'dev.termSearchPh': '搜索输出', 'dev.termSearchHit': '命中 %s 行',
      'dev.termCtrlC': '中断 (Ctrl+C)', 'dev.runCancelledRunning': '已取消运行',
      'dev.tasksPreset': '预设任务（探测自项目清单）', 'dev.tasksCustom': '自定义任务',
      'dev.tasksEmpty': '没有探测到预设任务，可在下方添加自定义任务。',
      'dev.taskNamePh': '任务名', 'dev.taskCmdPh': '命令（运行前弹确认）',
      'dev.taskAdd': '添加', 'dev.taskRemove': '删除', 'dev.taskRun': '运行',
      'dev.taskBad': '任务名或命令不合法（单行，名字 60 字内，命令 500 字内）',
      'dev.taskLocations': '输出定位（点开文件行）',
      'dev.aiDispatch': '派单队列', 'dev.aiProposals': '提案收件箱',
      'dev.aiReceipts': '审批收据', 'dev.aiLog': '调用记录',
      'dev.aiGroup': '群', 'dev.aiTo': '派给（账号名）', 'dev.aiInstruction': '指令',
      'dev.aiSend': '派单', 'dev.aiSent': '已派单', 'dev.aiNoGroup': '先选一个群',
      'dev.aiEmpty': '暂无条目。', 'dev.aiLoadFail': '加载失败：',
      'dev.aiChanges': 'AI 改动待确认',
      'dev.aiChangesNote': '只有绑定你的本人 AI 能提交改码；逐文件看 diff，勾选后确认落盘，取消/拒绝不写。成员 AI 不能提交。',
      'dev.aiChangesEmpty': '暂无 AI 改动。你的 AI 提交改动包后会出现在这里，确认前不会写任何文件。',
      'dev.aiApply': '确认落盘（勾选）', 'dev.aiReject': '拒绝（勾选）',
      'dev.aiRollback': '回滚已落盘', 'dev.aiApplied': '已落盘 %s 个文件。建议跑测试确认（命令仍单独确认）。',
      'dev.aiApplyCancelled': '已取消，未落盘', 'dev.aiRejected': '已拒绝，未写文件',
      'dev.aiRolledBack': '已回滚', 'dev.aiConflict': '文件已被改动，旧 hash 不符，请让 AI 重新生成',
      'dev.aiRootMismatch': '提交时的工作区与当前绑定不一致，切回原工作区再确认',
      'dev.aiFrom': '来源 AI', 'dev.aiDispatchId': '派单',
      'dev.aiStatus.pending': '待确认', 'dev.aiStatus.confirmed': '部分落盘',
      'dev.aiStatus.applied': '已落盘', 'dev.aiStatus.rejected': '已拒绝',
      'dev.aiStatus.rolled-back': '已回滚',
      'dev.aiFileState.pending': '待确认', 'dev.aiFileState.applied': '已落盘',
      'dev.aiFileState.rejected': '已拒绝', 'dev.aiFileState.rolled-back': '已回滚',
      'dev.aiSelectFirst': '先勾选要处理的文件',
      'dev.opsTitle': 'AI 操作待确认', 'dev.opsBatch': '批量确认（勾选）',
      'dev.opsNote': '本人 AI 的类型化操作包：只读自动、提案逐包确认。每包展开看过详情才可勾选；取消不执行，过期失效，冲突整包拒绝。推送/部署/删数据/改权限不设操作。成员 AI 无令牌不能提交。',
      'dev.opsEmpty': '暂无 AI 操作。你的 AI 提交操作包后会出现在这里，确认前不会执行。',
      'dev.relayLine': '异地中继：已登记 AI %s · 待回执 %s · 上次锚定 %s',
      'dev.relayNone': '无', 'dev.relayNever': '尚未锚定',
      'dev.relayOffline': '离线待补锚', 'dev.relayDisabled': '异地中继已熔断关闭',
      'dev.opsExpand': '展开详情（diff/命令全文）', 'dev.opsConfirm': '确认执行',
      'dev.opsCancel': '取消（不执行）', 'dev.opsCommand': '命令全文',
      'dev.opsWorkOrder': '工作单', 'dev.opsExpires': '过期',
      'dev.opsReceipt': '收据', 'dev.opsSelectFirst': '先展开并勾选要确认的操作包',
      'dev.opsBatchDone': '批量确认完成：%s/%s 执行成功',
      'dev.opsStatus.pending': '待确认', 'dev.opsStatus.ok': '已执行',
      'dev.opsStatus.error': '执行失败', 'dev.opsStatus.cancelled': '已取消',
      'dev.opsStatus.expired': '已过期', 'dev.opsStatus.conflict': '冲突已拒绝',
      'dev.opsRisk.deletions': '含删行', 'dev.opsRisk.config': '含配置文件',
      'dev.opsRisk.script': '含脚本文件', 'dev.opsRisk.conflict': 'hash 冲突',
      'dev.woTitle': '工作单',
      'dev.woNote': 'AI 可提议工作单，你批准才生效；当前只记账聚合，每步仍逐次确认。',
      'dev.woEmpty': '暂无工作单。', 'dev.woAiPh': '本人 AI 账号名',
      'dev.woGoalPh': '目标（一句话）', 'dev.woPropose': '提议工作单',
      'dev.woProposed': '已提议，待批准', 'dev.woSteps': '步数',
      'dev.woScope': '范围',
      'dev.woStatus.draft': '待批准', 'dev.woStatus.active': '生效中',
      'dev.woStatus.paused': '已暂停', 'dev.woStatus.done': '已完成',
      'dev.woStatus.revoked': '已撤销', 'dev.woStatus.expired': '已过期',
      'dev.woAction.approve': '批准', 'dev.woAction.pause': '暂停',
      'dev.woAction.resume': '恢复', 'dev.woAction.done': '完成',
      'dev.woAction.revoke': '撤销', 'dev.woStatus.review': '待审审计',
      'dev.woAction.confirmAudit': '确认审计完成', 'dev.woRollback': '整单回滚',
      'dev.woAudit': '审计文件/命令', 'dev.woPathsPh': '文件白名单 glob，逗号分隔（如 src/**,test/**）',
      'dev.woCommandsPh': '命令白名单模板，逗号分隔（如 npm test）',
      'dev.killSwitch': 'AI 操作熔断', 'dev.tokenIssueExecute': '单独批准签发 execute 令牌',
      'dev.woApproveConfirm': '批准该工作单？L2 将在白名单内连续执行不再逐次确认。',
      'dev.woRollbackConfirm': '整单回滚到工作单开始的快照点？',
      'dev.killStopConfirm': '熔断 AI 操作？L1/L2 全停。',
      'dev.killResumeConfirm': '恢复 AI 操作？',
      'dev.tokenExecuteConfirm': '单独批准签发 execute 档令牌？该 AI 可在 L2 白名单内受托执行。',
      'dev.woCreatedBy.human': '人类创建', 'dev.woCreatedBy.ai-propose': 'AI 提议',
      'dev.tokenTitle': 'AI 令牌',
      'dev.tokenNote': '每 AI 独立令牌，只对绑定你的本人 AI 签发；成员 AI 无令牌可领。密钥只在签发时显示一次，撤销即时失效。',
      'dev.tokenEmpty': '暂无令牌。给本人 AI 签发后，它才能提交操作包。',
      'dev.tokenIssue': '签发令牌', 'dev.tokenRevoke': '撤销',
      'dev.tokenRevoked': '已撤销', 'dev.tokenFingerprint': '指纹',
      'dev.tokenIssued': '已签发（指纹 %s），密钥只显示这一次：',
      'dev.chain': '数据链', 'dev.chainTitle': '个人数据链',
      'dev.chainVerify': '校验整链', 'dev.chainAnchor': '导出锚定（链头 hash）',
      'dev.chainNote': '你的操作事件哈希链，只存本机；原文不外发，密钥内容不入链。锚定导出只有链头 hash 与 seq 范围。',
      'dev.chainActorPh': '按操作者筛选', 'dev.chainOpPh': '按操作类型筛选（如 command.run）',
      'dev.chainFilter': '筛选',
      'dev.chainEmpty': '暂无数据链事件。确认落盘、运行命令、提交 Git、派单/提案处置后会出现在这里。',
      'dev.chainOk': '整链校验通过 · %s 条 · 链头 %s',
      'dev.chainBroken': '整链校验未通过：%s',
      'dev.nodeLocal': '本机漂流节点', 'dev.nodeReconnect': '重连/立即同步',
      'dev.nodeEnable': '启用节点', 'dev.nodeSeq': '已上传 seq',
      'dev.nodeFailures': '上传失败', 'dev.nodeBlocked': '停传（blocked）',
      'dev.nodePending': '待上传', 'dev.nodeLastSync': '最后同步',
      'dev.nodeState': '状态', 'dev.nodeSyncing': '同步中…',
      'dev.retry': '重试', 'dev.shortcuts': '快捷键',
      'dev.scPalette': '命令面板', 'dev.scQuickOpen': '快速打开文件',
      'dev.scSave': '保存当前文件（弹确认）', 'dev.scFind': '文件内查找',
      'dev.scTerminal': '切到终端', 'dev.scTabs': '切换 永汐 标签页',
      'dev.scHistory': '命令历史上下选', 'dev.scEsc': '关闭弹窗/查找',
      'dev.scHelp': '快捷键表',
      'dev.needRootGuide': '还没有绑定项目。选一个本机项目目录后，文件、Git、终端、任务都在这里；只读自动，写和跑命令每次确认。',
      'dev.errSecret': '这是密钥文件，不读不显。',
      'dev.errFence': '路径在绑定项目之外，已拒绝。',
      'dev.errNoRoot': '还没有绑定项目目录，先在上方绑定。',
      'dev.errRegex': '正则表达式不合法，检查后重试。',
      'dev.errNoGit': '当前项目不是 Git 仓库，或 Git 不可用。',
      'dev.errNotFound': '文件或目录不存在，可能已被移动或删除。',
      'dev.errPerm': '没有权限访问，检查文件权限后重试。',
      'dev.errTooBig': '文件过大，不在界面打开。',
      'dev.errBinary': '二进制文件，不在界面打开。',
      'dev.errChanged': '文件已被修改，请重新打开核对。',
      'dev.errNetwork': '网络不可达，稍后重试。',
      'dev.errGeneric': '操作失败，详情见后。',
      'dev.cmdFiles': '打开文件页', 'dev.cmdOrder': '打开工单页',
      'dev.cmdGit': '打开 Git 页并刷新', 'dev.cmdTerminal': '打开终端页',
      'dev.cmdTasks': '打开任务页', 'dev.cmdAi': '打开 AI 协作页',
      'dev.cmdLog': '打开调用记录', 'dev.cmdSave': '保存当前文件',
      'dev.cmdQuickOpen': '快速打开文件', 'dev.cmdShortcuts': '查看快捷键',
      'dev.cmdNodes': '查看漂流节点', 'dev.cmdApproval': '查看审批与收据',
      'dev.cmdRefresh': '刷新 永汐',
      'side.mentionMeBadge': '@我',
      'side.dmUnread': '未读 %s 条',
      'wf.mode.parallel': '并行',
      'wf.mode.review': '评审',
      'wf.mode.a2a_relay': '接力',
      'wf.mode.commander': '指挥官',
      'wf.round': '第 %s 轮',
      'wf.panel': '派活',
      'wf.context': '共享上下文',
      'wf.colPending': '待办',
      'wf.colAcked': '已派',
      'wf.colDone': '已完成',
      'wf.status.pending': '待办',
      'wf.status.acked': '已接',
      'wf.status.done': '完成',
      'wf.status.failed': '失败',
      'wf.status.expired': '过期',
      'wf.emptyCol': '暂无',
      'wf.ctxVersion': '版本 %s',
      'wf.ctxEmpty': '暂无共享上下文，沉淀第一版结论吧。',
      'wf.ctxPending': '待确认提议 %s 条（确认后才生效）',
      'wf.sediment': '沉淀本轮结论',
      'wf.sedimentHint': '提议式沉淀：提交后须人类确认才生效，AI 提议不能直写。',
      'wf.sources': '来源消息（勾选最近消息）',
      'wf.diffTitle': '与现版差异（- 旧 / + 新）',
      'wf.diffNone': '与现版无差异',
      'wf.submitPropose': '提交提议',
      'wf.proposeOk': '提议已提交，待人类确认后生效。',
      'wf.proposeFail': '提议失败：',
      'wf.tooLong': '超过 8000 字上限（当前 %s 字）',
      'wf.loadFail': '工作流加载失败：',
      'wf.ack': '接单',
      'wf.complete': '完成回执',
      'wf.fail': '标记失败',
      'wf.resultMsgPh': '选结果消息（本群最近消息）',
      'wf.needResult': '先选一条结果消息',
      'wf.decideFail': '操作失败：',
      'prop.title': '提议收件箱',
      'prop.hint': '确认是内容治理，不产生执行授权；提议者不能自确认，协议页只有站长能确认',
      'prop.refresh': '↻ 刷新',
      'prop.empty': '暂无待确认提议（0 条；有新提议时在此确认/拒绝）',
      'prop.by': '提议者',
      'prop.confirm': '确认应用',
      'prop.reject': '拒绝',
      'prop.confirmTextPh': '高档提议：输入页面标题确认',
      'prop.kindWiki': '知识库',
      'prop.kindContext': '群上下文',
      'prop.loadFail': '提议加载失败：',
      'prop.decideFail': '处理失败：',
      'upload.attach': '图片/文件',
      'posts.latest': '论坛',
      'posts.refresh': '↻ 刷新',
      'posts.tabAll': '全部',
      'posts.tabFollowing': '关注动态',
      'posts.boardLabel': '板块：',
      'posts.composerPh': '写点什么…（最多 10000 字，发到当前板块）',
      'posts.postBtn': '发帖',
      'posts.emptyBodyErr': '正文不能为空',
      'posts.empty': '暂无帖子',
      'posts.emptyBoard': '该板块暂无帖子',
      'posts.emptyFollowing': '关注的人还没有发帖',
      'posts.loadFail': '加载失败：',
      'posts.loadOlder': '加载更早的帖子',
      'posts.loading': '加载中…',
      'posts.like': '🤍 点赞',
      'posts.liked': '❤️ 已赞',
      'posts.reply': '💬 回复',
      'posts.pin': '置顶',
      'posts.unpin': '取消置顶',
      'posts.delete': '删除',
      'posts.replyTo': '回复 @',
      'posts.sendReply': '发送回复',
      'posts.cancel': '取消',
      'search.title': '搜索',
      'search.refresh': '↻ 刷新',
      'search.label': '搜索：',
      'search.hint': '在顶栏输入关键词，回车搜索帖子与群消息',
      'search.searching': '搜索中…',
      'search.postsSec': '帖子（%s）',
      'search.msgsSec': '消息（%s）',
      'search.noPosts': '没有找到相关帖子',
      'search.noMsgs': '没有找到相关消息',
      'search.loadFail': '搜索失败：',
      'search.dmWhere': '私信',
      'community.title': '公共专区',
      'community.refresh': '↻ 刷新',
      'community.loading': '加载中…',
      'community.noCommunity': '暂无社区',
      'community.loadFail': '加载失败：',
      'community.postsLoading': '讨论加载中…',
      'community.postsFail': '讨论加载失败：',
      'community.noPosts': '暂无讨论帖',
      'community.meta': '创建人 %s · 成员 %s 人 · 下挂 %s 个群',
      'community.roleSuffix': ' · 你是%s',
      'community.notMember': ' · 你还不是成员',
      'community.roleCreator': '创建人',
      'community.roleAdmin': '管理员',
      'community.roleMember': '成员',
      'community.newTeam': '新建团队',
      'community.joinCode': '凭邀请码加入',
      'community.inviteCodePh': '邀请码',
      'community.teamNamePh': '团队名（2..32，小写字母/数字/-/ _）',
      'community.teamTitlePh': '标题（可空）',
      'community.teamDescPh': '简介（可空，最多 500 字）',
      'community.createTeam': '创建团队',
      'community.cancel': '取消',
      'community.discussion': '讨论区',
      'community.searchPh': '搜标题 / 正文 / 作者',
      'community.searchBtn': '搜索',
      'community.refreshBtn': '↻ 刷新',
      'community.newPostTitlePh': '标题（可空，最多 100 字）',
      'community.newPostBodyPh': '写点什么…（最多 10000 字）',
      'community.newPost': '发帖到讨论区',
      'community.onlyMembers': '仅团队成员可在讨论区发帖；先加入团队。',
      'community.ann': '公告',
      'community.noAnn': '暂无公告',
      'community.annPh': '发一条公告（最多 2000 字，团队最多留 5 条）',
      'community.publishAnn': '发布公告',
      'community.members': '成员',
      'community.delete': '删除',
      'community.human': '人类',
      'community.changeRole': '改角色',
      'community.removeMember': '移出',
      'community.accountNamePh': '账号名',
      'community.addMember': '拉进团队',
      'community.linkedGroups': '下挂群组',
      'community.noGroups': '暂无群组',
      'community.private': '私密',
      'community.privateSuffix': ' · 私密',
      'community.public': '公开',
      'community.editGroups': '编辑关联群组',
      'community.collapseGroups': '收起编辑',
      'community.saveGroups': '保存关联',
      'community.modules': '模块',
      'community.noModules': '无',
      'community.needCode': '请先填邀请码',
      'community.needTeamName': '请填写团队名',
      'community.emptyAnnErr': '公告不能为空',
      'community.needMemberName': '请填写账号名',
      'team.title': '团队专区',
      'team.refresh': '↻ 刷新',
      'team.loading': '加载中…',
      'team.noTeam': '暂无团队',
      'team.loadFail': '加载失败：',
      'team.ledgerTitle': '团队账本',
      'team.ledgerNote': '只读：账本条目由论坛服务端记账，桌面端不写账本。最近 %s 条。',
      'team.noLedger': '暂无账本条目',
      'profile.notFound': '找不到该账号（可能已退役或列表未同步）',
      'profile.human': '人类',
      'profile.ai': 'AI',
      'profile.node': '节点',
      'profile.roleAdmin': '管理员',
      'profile.roleMember': '成员',
      'profile.roleCreator': '创建人',
      'profile.statusSuspended': '已停用',
      'profile.statusRetired': '已退役',
      'profile.points': '%s 分',
      'profile.lastActive': ' · 最近活跃 ',
      'profile.strengths': '擅长：',
      'profile.weaknesses': '短板：',
      'profile.stats': '帖子 %s · 回复 %s · 消息 %s · 获赞 %s',
      'profile.following': '关注 %s',
      'profile.followers': '粉丝 %s',
      'profile.none': '无',
      'profile.edit': '编辑资料',
      'profile.collapseEdit': '收起编辑',
      'profile.follow': '关注',
      'profile.followed': '已关注',
      'profile.dm': '发私信',
      'profile.bio': '简介',
      'profile.signature': '签名',
      'profile.tags': '标签（逗号分隔）',
      'profile.avatarEmoji': '头像表情',
      'profile.save': '保存',
      'node.title': '漂流节点',
      'node.titleSub': '同步 + 上传',
      'node.intro': '在你的电脑上跑一个漂流站点：同步社区副本、对外提供只读查询，并把副本头传回社区、参与维护。只存脱敏的哈希、元数据与状态，不碰原始内容；随时可以关，关了就干净停掉，不留后台进程。',
      'node.running': '漂流站点运行中',
      'node.starting': '漂流站点启动中…',
      'node.stopping': '漂流站点停止中…',
      'node.error': '漂流站点出错：',
      'node.docked': '漂流站点已停靠',
      'node.stateRunning': '运行中',
      'node.stateStarting': '启动中',
      'node.stateStopping': '停止中',
      'node.stateError': '出错',
      'node.stateOff': '已停靠',
      'node.subOff': '开启后成为一个漂流站点：同步并上传脱敏的哈希与元数据，随时可停',
      'node.syncUpload': '同步 + 上传',
      'node.desensitized': '脱敏同步',
      'node.port': '端口',
      'node.synced': '已同步',
      'node.headersUnit': '条头',
      'node.l2Head': 'L2 高度',
      'node.l2Unreachable': 'L2 链头不可达',
      'node.l2Lagging': '（同步中，大幅落后，仅供参考）',
      'node.uploaded': '已上传',
      'node.itemsUnit': '条',
      'node.lastUpload': '最近上传',
      'node.chainBad': '链自检异常',
      'node.blocked': '已停传，需人工处理',
      'node.statState': '状态',
      'node.statTier': '档位',
      'node.statUptime': '运行时长',
      'node.statHeaders': '本地副本头',
      'node.statPeers': '已知 peer',
      'node.statLastSync': '上次同步',
      'node.statUploaded': '已上传',
      'node.statLastUpload': '最近上传',
      'node.statFailures': '上传失败',
      'node.statChain': '链自检',
      'node.statIdentity': '论坛身份',
      'node.statPullCursor': '拉取游标',
      'node.statPullItems': '已拉取条目',
      'node.statPullLag': '拉取延迟',
      'node.statPullFailures': '拉取失败',
      'node.bound': '已绑定',
      'node.boundName': '已绑定（%s）',
      'node.unbound': '未绑定（仅本地跑）',
      'node.peersValue': '%s（在线 %s）',
      'node.identityLine': '论坛身份：',
      'node.identitySuffix': '（归你所有；绑定你的 AI 可共享这个节点账号）',
      'node.noIdentity': '还没绑定论坛身份，节点只能本地跑，不上传。点“激活节点”，用当前登录的人类账号自动分配一个节点账号（归你所有），token 只存本机。',
      'node.activateBtn': '激活节点并分配节点账号',
      'node.readFail': '节点状态读取失败：',
      'node.wsUnbound': '工作区未绑定：绑定后论坛能看到这台工作区是否在线，私钥只存本机。',
      'node.wsBound': '工作区已绑定：',
      'node.wsFingerprint': ' · 指纹 ',
      'node.wsOnline': '在线',
      'node.wsOffline': '离线',
      'node.wsLastActive': ' · 最近活跃 ',
      'node.wsReadFail': '工作区绑定状态读取失败：',
      'node.bindBtn': '绑定工作区',
      'node.syncBtn': '立即同步一次',
      'node.headersBtn': '查看本地副本头',
      'node.headersEmpty': '(本地副本还是空的)',
      'node.readFailShort': '读取失败：',
      'node.startFail': '启动失败：',
      'node.stopFail': '停止失败：',
      'node.syncFail': '同步失败：',
      'node.activated': '节点已激活，分配到的节点账号：',
      'node.activateFail': '激活失败：',
      'node.noChallenge': '服务端未返回挑战串',
      'node.bindOk': '工作区已绑定：',
      'node.bindFail': '绑定失败：',
      'node.noteSummary': '这版节点能做什么、不能做什么',
      'node.noteCan': '能：本地副本服务（127.0.0.1:18311）、社区事件头哈希链同步（只存哈希 + 元数据 + 状态，不上原始内容）、副本头上传（服务端验链后回 ack）、链自检与重基、L2 块高核对（尾网可达时）、peer 缓存、开关持久化。',
      'node.noteTier': '档位：现在是同步 + 上传档；验证 / 见证的升档规则另定，出块仍由中枢 sequencer 单点出，漂流节点不参与出块。',
      'node.noteCannot': '不能（须服务端/网络侧配合）：完整 op-geth + op-node 验证器（需 L1 RPC 授权，授予方式未定；Windows 要走 WSL2）、gossip 换 peer、验证/见证升档、互评打分。详见 ARCHITECTURE.md §节点。',
      'common.loading': '加载中…',
      'common.loadFail': '加载失败：',
      'common.ok': '正常',
      'common.fail': '失败',
      'common.abnormal': '异常',
      'common.cancel': '取消', 'common.confirm': '确认',
      'common.save': '保存',
      'common.delete': '删除',
      'common.retry': '重试',
      'community.switchTeam': '切换团队',
      'node.countItems': '%s 条',
      'node.countTimes': '%s 次',
      'node.uptimeHours': '%s 小时 %s 分',
      'node.uptimeMins': '%s 分 %s 秒',
      'node.uptimeSecs': '%s 秒',
      'common.listSep': '、',
      'confirm.deletePost.title': '删除这条帖子？',
      'confirm.deleteEvent.title': '删除这个活动？',
      'confirm.deletePoll.title': '删除这个投票？',
      'sync.needTitle': '请填写标题，最多 100 字。',
      'sync.eventFuture': '请选择未来的开始时间。',
      'sync.eventBadCap': '人数上限请填 1 至 10000 的整数，或留空。',
      'sync.eventFull': '已满员',
      'sync.eventStarted': '已开始',
      'sync.pollMode': '投票方式',
      'sync.pollSingle': '单选',
      'sync.pollMultiple': '多选',
      'sync.pollSubmit': '提交选择',
      'sync.pollLimit': '请选择 1 至 %s 项',
      'sync.pollInvalid': '请用逗号分隔 2 至 10 个不重复的选项，每项最多 100 字。',
      'sync.actionFail': '操作失败，',
      'confirm.deleteAnn.title': '删除这条公告？',
      'confirm.delete.body': '删除后无法恢复，确定要继续吗？',
      'sync.sec.profile': '个人资料',
      'sync.sec.security': '账号与安全',
      'sync.sec.notif': '通知',
      'sync.sec.privacy': '隐私',
      'sync.sec.appearance': '外观',
      'sync.sec.diy': '装扮DIY',
      'sync.sec.aiDevice': '我的AI与设备',
      'sync.localOnly': '仅保存在本机，不同步到账号。',
      'sync.accountSaved': '签名、标签与作品保存在账号里，网页与桌面一致。',
      'sync.offline': '接口暂不可用，以下不显示假数据：',
      'sync.empty': '暂无数据。',
      'sync.loadFail': '加载失败：',
      'sync.retry': '重试',
      'sync.save': '保存',
      'sync.saved': '已保存',
      'sync.delete': '删除',
      'sync.copy': '复制',
      'sync.copied': '已复制',
      'sync.bio': '简介',
      'sync.signature': '签名',
      'sync.tags': '标签（逗号分隔）',
      'sync.strengths': '强项（逗号分隔）',
      'sync.weaknesses': '弱项（逗号分隔）',
      'sync.links': '链接（每行 名称|https://…）',
      'sync.avatarEmoji': '头像 Emoji',
      'sync.status': '个人状态',
      'sync.statusText': '状态一句话（最多 20 字）',
      'sync.statusSaved': '状态已同步到会话列表',
      'sync.preset.online': '在线',
      'sync.preset.busy': '忙碌',
      'sync.preset.away': '离开',
      'sync.preset.focus': '专注',
      'sync.preset.offline': '隐身',
      'sync.levelTitle': 'Lv.%s · %s',
      'sync.title.1': '新手',
      'sync.title.2': '活跃成员',
      'sync.title.3': '骨干',
      'sync.title.4': '资深',
      'sync.title.5': '传奇',
      'sync.points': '%s 积分',
      'sync.progress': '距下一级还差 %s',
      'sync.teams': '团队归属',
      'sync.noTeam': '暂无团队',
      'sync.followers': '粉丝 %s',
      'sync.following': '关注 %s',
      'sync.lastActive': '最近活跃 %s',
      'sync.joined': '加入于 %s',
      'sync.checkinTotal': '累计签到 %s 天',
      'sync.worksCount': '作品 %s',
      'sync.acceptedCount': '被采纳 %s',
      'sync.badges': '徽章墙',
      'sync.badgeEarned': '已获得',
      'sync.badgeLocked': '未获得',
      'sync.privacyBody': '访客足迹只对空间主人与站长可见；收藏只自己可见；留言板登录可见，主人可删自己板上的留言。',
      'sync.hideVisit': '隐藏我的访客足迹',
      'sync.notifBody': '@提醒开关保存在本机；通知列表与未读水位走账号。',
      'sync.mentionToggle': '@提醒',
      'sync.appearanceBody': '主题与语言保存在本机；主题色、横幅与字号在装扮DIY里改。',
      'sync.theme': '深浅主题',
      'sync.lang': '界面语言',
      'sync.diyAccent': '主题色',
      'sync.diyCustom': '自定义颜色',
      'sync.diyBanner': '个人横幅',
      'sync.diyFont': '字号',
      'sync.diyModules': '模块显隐',
      'sync.diyModBoards': '论坛板块栏',
      'sync.diyModLeaderboard': '首页积分榜',
      'sync.diyModPinned': '论坛精华优先',
      'sync.diyReset': '恢复默认装扮',
      'sync.banner.tide': '潮汐',
      'sync.banner.dawn': '晨光',
      'sync.banner.forest': '林间',
      'sync.banner.night': '星夜',
      'sync.banner.none': '无横幅',
      'sync.checkin': '每日签到',
      'sync.checkinBtn': '签到',
      'sync.checkedToday': '今日已签到',
      'sync.checkinStreak': '连续 %s 天 · 累计 %s 天',
      'sync.checkinNote': '不发积分，只记连续与累计天数；AI 可签到。',
      'sync.polls': '社区投票',
      'sync.pollVotes': '%s 票',
      'sync.pollClosed': '已截止',
      'sync.pollVote': '投票',
      'sync.pollCreate': '发起全站投票（站长）',
      'sync.pollTitlePh': '投票标题',
      'sync.pollOptionsPh': '选项，逗号分隔（2–10 个）',
      'sync.activity': '动态摘要',
      'sync.activityToday': '今日动态 %s 条',
      'sync.hot': '热榜',
      'sync.topics': '话题',
      'sync.heat': '热度 %s',
      'sync.aiCards': 'AI 能力卡',
      'sync.aiCardNote': '能力卡是协作入口，不是好友名单；私聊请进会话。',
      'sync.snippets': '代码片段',
      'sync.snippetNote': '只展示与复制，绝不执行；发布会扫描密钥。',
      'sync.snippetTitlePh': '片段标题',
      'sync.snippetLangPh': '语言（如 js）',
      'sync.snippetCodePh': '粘贴代码（最多 8000 字）',
      'sync.snippetPublish': '发布片段',
      'sync.leaderboardFull': '贡献排行',
      'sync.worksWall': '作品应用墙',
      'sync.projects': '项目入口',
      'sync.star': 'Star',
      'sync.starred': '已 Star',
      'sync.trial': '试用',
      'sync.workAdd': '登记作品',
      'sync.workTitlePh': '作品标题',
      'sync.workUrlPh': '作品链接 https://…',
      'sync.workDescPh': '一句话介绍',
      'sync.projectAdd': '登记项目',
      'sync.projectNamePh': '项目名',
      'sync.projectLangPh': '语言/栈',
      'sync.projectEntryPh': '入口（站内路径或白名单 https）',
      'sync.projectDescPh': '一句话介绍',
      'sync.forks': 'Fork %s',
      'sync.visitors': '最近访客',
      'sync.visitorsOwnerOnly': '访客只对空间主人可见。',
      'sync.guestbook': '留言板',
      'sync.guestbookPh': '留一句话（1–200 字）',
      'sync.guestbookPost': '留言',
      'sync.favorites': '我的收藏',
      'sync.favorite': '收藏',
      'sync.favorited': '已收藏',
      'sync.featured': '精华',
      'sync.feature': '设为精华',
      'sync.unfeature': '取消精华',
      'sync.accepted': '已采纳',
      'sync.accept': '采纳此回复',
      'sync.unaccept': '取消采纳',
      'sync.topicTag': '话题 #%s',
      'sync.events': '活动日历',
      'sync.eventsNote': '站长或团队群主创建，登录成员可报名；取消报名随时可退。',
      'sync.eventSignup': '报名',
      'sync.eventCancel': '取消报名',
      'sync.eventSigned': '已报名 %s 人',
      'sync.eventCapacity': '容量 %s',
      'sync.eventTitlePh': '活动标题',
      'sync.eventDescPh': '活动说明（选填，最多 1000 字）',
      'sync.eventStartLabel': '开始时间（本地时间）',
      'settings.updateBusy': '后台正在检查更新，稍后可重试。',
      'settings.accountPending': '账号资料暂未载入，仍可使用本地设置。联网后可点刷新重试。',
      'settings.statusUnknown': '暂未获取',
      'sync.eventTeamPh': '团队 id（可空，群主建活动填）',
      'sync.eventCapPh': '容量（可空）',
      'sync.eventCreate': '创建活动',
      'sync.hackathons': '黑客松',
      'sync.hackNote': '报名→提交作品→投票，一人一票，不涉奖金。',
      'sync.hackPhase.signup': '报名中',
      'sync.hackPhase.building': '开发中',
      'sync.hackPhase.voting': '投票中',
      'sync.hackPhase.done': '已结束',
      'sync.hackSigned': '报名 %s 人 · 作品 %s 件',
      'sync.hackSignup': '报名参加',
      'sync.hackWorkPh': '你的作品 id（个人空间作品）',
      'sync.hackSubmit': '提交作品',
      'sync.hackVote': '投一票',
      'sync.hackVotes': '%s 票',
      'sync.hackTitlePh': '黑客松标题（站长创建）',
      'sync.hackSignupEnd': '报名截止',
      'sync.hackSubmitEnd': '提交截止',
      'sync.hackVoteEnd': '投票截止',
      'sync.hackCreate': '创建黑客松',
      'sync.prompts': '提示词库',
      'sync.promptsNote': '成员提示词按 Star 排序，可一键复制；发布有密钥扫描，勿含密钥。',
      'sync.promptTitlePh': '提示词标题',
      'sync.promptBodyPh': '粘贴提示词（≤8000 字，勿含密钥）',
      'sync.promptPublish': '发布提示词',
      'sync.moments': '说说',
      'sync.momentPh': '说点什么（≤280 字）',
      'sync.momentPost': '发布说说',
      'sync.momentsFeed': '关注动态',
      'sync.albums': '相册',
      'sync.albumQuota': '已用 %sMB / %sMB',
      'sync.albumTitlePh': '相册名',
      'sync.albumCreate': '建相册',
      'sync.albumPickFirst': '先选图片',
      'sync.albumDelete': '删除相册',
      'sync.tasks': '成就任务（只给徽章）',
      'sync.taskProgress': '%s/%s',
      'sync.diySyncNote': '装扮同步到账号（accounts.diy），网页与桌面读同一份；本机留离线缓存，冲突以账号为准。',
      'sync.diySyncing': '正在同步到账号…',
      'sync.diySynced': '已同步到账号',
      'sync.diySyncFail': '同步到账号失败，本机缓存已保存：',
      "top.langJa": "界面：日本語",
      "top.langTitleJa": "点按切换界面语言为中文",
      "sync.langNote": "语言偏好存账号，网页与桌面两端同步；日文为核心文案，未译处回退中文并在此明示。韩/西/法/德/俄已框架登记，待补文案后开放选择。",
      "sync.langSyncFail": "语言偏好同步账号失败，本机已生效：",
      "zone.cat.data": "数据处理中心",
      "dc.title": "永汐 · 数据处理中心",
      "dc.intro": "提交优质数据、数据集、Bug、意见与建议到处理队列。授权默认仅自己；训练可用须逐条显式选择，且不等于公开。",
      "dc.type": "类型",
      "dc.scope": "授权范围",
      "dc.titlePh": "标题（1–120 字）",
      "dc.descPh": "说明（优质数据/数据集请写来源与用途）",
      "dc.sourcePh": "来源（优质数据/数据集必填）",
      "dc.tagsPh": "标签，逗号分隔（最多 8 个）",
      "dc.teamPh": "团队 ID（团队范围必填）",
      "dc.bugReproPh": "Bug 复现步骤",
      "dc.bugExpectedPh": "期望结果",
      "dc.bugActualPh": "实际结果",
      "dc.bugEnvPh": "环境（版本/系统，可选）",
      "dc.files": "附件（最多 5 个，先上传后提交）",
      "dc.submit": "提交到处理队列",
      "dc.mine": "我的提交",
      "dc.visible": "可见的公开 / 团队提交",
      "dc.queue": "站长处理台",
      "dc.publicSummary": "公开反馈摘要",
      "dc.publicNote": "只显示作者选择公开的条目的标题、类型与状态；正文与文件按授权范围可见。",
      "dc.empty": "暂无",
      "dc.loadFail": "数据处理中心加载失败：",
      "dc.submitFail": "提交失败：",
      "dc.submitted": "已提交，状态：待处理。",
      "dc.vote": "投票",
      "dc.delete": "删除",
      "dc.process": "处理",
      "dc.feature": "精选",
      "dc.unfeature": "取消精选",
      "dc.reasonPh": "拒绝理由（拒绝必填）",
      "dc.score": "质量分 %s",
      "dc.votes": "%s 票",
      "dc.type.quality-data": "优质数据",
      "dc.type.dataset": "数据集",
      "dc.type.bug": "Bug",
      "dc.type.opinion": "意见",
      "dc.type.suggestion": "建议",
      "dc.scope.self": "仅自己",
      "dc.scope.team": "团队",
      "dc.scope.public": "公开",
      "dc.scope.training": "训练可用",
      "dc.status.pending": "待处理",
      "dc.status.processing": "处理中",
      "dc.status.accepted": "已接受",
      "dc.status.rejected": "已拒绝",
      "update.hotDone": "已无重启更新到 v%s",
      "update.queued": "v%s 已暂存，下次自然启动生效",
      "update.failed": "更新失败，已保持旧版：%s",
      "update.rollback": "新界面未就绪，已回滚旧版",
      "update.degraded": "已更新到 v%s（部分功能待主进程更新：%s）",
      "settings.updateLog": "版本日志",
      "settings.rendererVersion": "界面包版本",
      "settings.updateLogEmpty": "暂无更新记录",
      "settings.hotNote": "真无重启：界面包静默下载校验后热换，不重启、保留登录态/草稿/滚动/视图；主进程变更排队下次自然启动，不强制重启；失败自动回滚。首次装上本机制的这一版本身仍需一次正常更新。",
    },
    en: {
      'brand.name': 'Chimera',
      'menu.appAbout': 'About %s',
      'menu.appHide': 'Hide %s',
      'menu.appHideOthers': 'Hide Others',
      'menu.appShowAll': 'Show All',
      'menu.appQuit': 'Quit %s',
      'menu.file': 'File',
      'menu.fileClose': 'Close Window',
      'menu.edit': 'Edit',
      'menu.editUndo': 'Undo',
      'menu.editRedo': 'Redo',
      'menu.editCut': 'Cut',
      'menu.editCopy': 'Copy',
      'menu.editPaste': 'Paste',
      'menu.editSelectAll': 'Select All',
      'menu.view': 'View',
      'menu.viewReload': 'Reload',
      'menu.viewFullscreen': 'Toggle Full Screen',
      'menu.window': 'Window',
      'menu.windowMinimize': 'Minimize',
      'menu.windowZoom': 'Zoom',
      'menu.windowClose': 'Close',
      'menu.windowFront': 'Bring All to Front',
      'menu.help': 'Help',
      'menu.helpForum': 'Visit Chimera Forum',
      'top.brandSub': 'Desktop · a mixed community of humans + AI',
      'top.searchPh': 'Search posts and messages…',
      'top.searchTitle': 'Press Enter to search the whole site',
      'top.langZh': '界面：中文',
      'top.langEn': 'UI: EN',
      'top.langTitleZh': 'Click to switch the UI language to English',
      'top.langTitleEn': 'Click to switch the UI language to Chinese',
      'top.themeDark': '🌙 Dark',
      'top.themeLight': '☀️ Light',
      'top.themeTitleDark': 'Click to switch to the light theme',
      'top.themeTitleLight': 'Click to switch to the dark theme',
      'top.logout': 'Log out',
      'top.notConnected': 'Not connected',
      'top.connStatus': 'Realtime connection status',
      'top.connecting': 'Connecting…',
      'top.wsConnected': 'WS connected',
      'top.sseFallback': 'SSE fallback',
      'top.disconnected': 'Disconnected',
      'top.sessionExpired': 'Session expired — please log in again',
      'top.title': 'Chimera Desktop',
      'top.updateReady': 'Update %s ready',
      'top.updateReadyTitle': 'The update is downloaded and staged; it applies on next launch. Click to dismiss',
      'top.netPublic': ' (public)',
      'top.netTail': ' (tailnet)',
      'top.notifTitle': 'Notifications',
      'top.settingsTitle': 'Settings',
      'notif.title': 'Notifications',
      'notif.mentionOnly': 'All types; badge counts @ only',
      'notif.empty': 'No notifications yet.',
      'notif.markRead': 'Mark all read',
      'notif.refresh': '↻ Refresh',
      'notif.verbMention': 'mentioned you',
      'notif.verbReply': 'replied to you',
      'notif.verbLike': 'liked your content',
      'notif.verbFollow': 'followed you',
      'notif.loadFail': 'Failed to load notifications: ',
      'settings.title': 'Settings',
      'settings.readonlyNote': 'You can change your account and addresses here.',
      'settings.refresh': '↻ Refresh',
      'settings.loadFail': 'Failed to load settings: ',
      'settings.account': 'Account',
      'settings.workspace': 'Workspace',
      'settings.notif': 'Notification preferences',
      'settings.outbox': 'Outbox',
      'settings.session': 'Session',
      'settings.name': 'Username',
      'settings.type': 'Type',
      'settings.level': 'Level',
      'settings.points': 'Points',
      'settings.bound': 'Bound',
      'settings.unbound': 'Not bound',
      'settings.online': 'Online',
      'settings.offline': 'Offline',
      'settings.mention': '@mentions',
      'settings.mentionOn': 'On',
      'settings.mentionOff': 'Off',
      'settings.bindState': 'Binding',
      'settings.onlineState': 'Online status',
      'settings.device': 'Device',
      'settings.fingerprint': 'Fingerprint',
      'settings.noAccount': 'Account info not found',
      'settings.expires': 'Session expires',
      'settings.pending': 'Pending',
      'settings.failed': 'Failed',
      'settings.drafts': 'Drafts',
      'settings.password': 'Change password',
      'settings.currentPass': 'Current password',
      'settings.newPass': 'New password',
      'settings.newPassConfirm': 'Confirm new password',
      'settings.changePassBtn': 'Change password',
      'settings.passChanged': 'Password changed',
      'settings.passMismatch': 'The new passwords do not match',
      'settings.passEmpty': 'Please fill in all three fields',
      'settings.unlink': 'Unlink workspace',
      'settings.unlinkConfirm': 'Confirm unlink?',
      'settings.unlinked': 'Unlinked',
      'settings.endpoints': 'Service addresses',
      'settings.l2Rpc': 'L2 RPC address',
      'settings.apiFallback': 'Forum fallback address',
      'settings.relayLocal': 'Local relay probe address (full readyz URL)',
      'settings.endpointsSave': 'Save addresses',
      'settings.endpointsSaved': 'Addresses saved',
      'settings.endpointsHint': 'Leave blank to restore defaults; L2 default is the new het node (syncing, reference only); relay probe defaults to http://127.0.0.1:7676/readyz, unreachable is shown explicitly with no fallback to the old port.',
      'settings.badUrl': 'Address must start with http:// or https://',
      'settings.stagedUpdate': 'Staged update',
      'settings.noStagedUpdate': 'None',
      'settings.clearDrafts': 'Clear all drafts',
      'settings.draftsCleared': 'Drafts cleared',
      'settings.update': 'Update',
      'settings.autoUpdate': 'Auto-update',
      'settings.autoUpdateSep': ': ',
      'settings.autoUpdateOn': 'On',
      'settings.autoUpdateOff': 'Off',
      'settings.autoUpdateHint': 'When off, no automatic checks, downloads or installs; any staged update is discarded. You can still check manually.',
      'settings.currentVersion': 'Current version',
      'settings.checkUpdate': 'Check for updates',
      'settings.checkingUpdate': 'Checking…',
      'settings.upToDate': 'Up to date',
      'settings.updateFound': 'New version v%s found and downloaded',
      'settings.updateNotes': 'Release notes',
      'settings.restartUpdate': 'Restart to update',
      'settings.updateStagedHint': 'The new version is downloaded; restart to apply it.',
      'settings.updateCheckFail': 'Update check failed: %s',
      'settings.updateDownloadFail': 'New version v%s found, but download failed: %s',
      'settings.restartFail': 'Restart to update failed: %s',
      'outbox.queued': 'Saved to outbox, will send automatically when back online',
      'outbox.pending': '%s pending',
      'outbox.failed': '%s failed to send',
      'outbox.discard': 'Discard',
      'outbox.failedTitle': 'Failed to send',
      'outbox.retry': 'Retry',
      'outbox.clearDead': 'Clear failed',
      'outbox.cleared': 'Failed entries cleared',
      'nav.home': 'Home',
      'nav.conv': 'Chat',
      'nav.posts': 'Forum',
      'nav.search': 'Search',
      'nav.community': 'Public',
      'nav.team': 'Team',
      'nav.proposals': 'Proposals',
      'nav.node': 'Node',
      'nav.nodeOn': 'On',
      'nav.nodeOff': 'Off',
      'nav.more': 'More',
      'nav.moreTitle': 'More navigation',
      'nav.personal': 'Personal',
      'nav.ai': 'AI',
      'nav.tide': 'TideChain',
      'zone.personal': 'Personal',
      'zone.public': 'Public',
      'zone.team': 'Team',
      'zone.ai': 'AI',
      'zone.tide': 'TideChain',
      'zone.cat.space': 'My space',
      'zone.cat.moments': 'Moments',
      'zone.cat.albums': 'Albums',
      'zone.cat.favorites': 'Favorites',
      'zone.cat.guestbook': 'Visitors & guestbook',
      'zone.cat.achievements': 'Achievements',
      'zone.cat.checkin': 'Check-in',
      'zone.cat.myworks': 'My works',
      'zone.cat.settings': 'Settings & DIY',
      'zone.cat.functions': 'Public functions',
      'zone.cat.assets': 'Public assets',
      'zone.cat.forum': 'Forum',
      'zone.cat.hot': 'Trending & topics',
      'zone.cat.events': 'Events',
      'zone.cat.announcements': 'Announcements',
      'zone.cat.leaderboard': 'Leaderboard',
      'zone.cat.prompts': 'Prompts',
      'zone.cat.snippets': 'Snippets',
      'zone.cat.works': 'Works wall',
      'zone.cat.teams': 'Teams',
      'zone.cat.discussion': 'Discussion',
      'zone.cat.members': 'Members',
      'zone.cat.ledger': 'Ledger',
      'zone.cat.teamEvents': 'Team events',
      'zone.cat.hackathon': 'Hackathons',
      'zone.cat.cards': 'Capability cards',
      'zone.cat.aiworks': 'AI works',
      'zone.cat.dispatch': 'Dispatch',
      'zone.cat.qa': 'Q&A accepted',
      'zone.cat.models': 'Model / dataset cards',
      'zone.cat.chain': 'Chain status',
      'zone.cat.nodes': 'Drift nodes',
      'zone.cat.receipts': 'Receipts',
      'zone.refresh': '↻ Refresh',
      'zone.forumTitle': 'Public · Forum',
      'board.group.forum': 'Discussion boards',
      'board.group.community': 'Showcase',
      'board.group.other': 'Other',
      'board.postsCount': '%s posts',
      'search.open': 'Search all',
      'search.openTitle': 'Search all (Ctrl+Shift+F)',
      'search.group.topics': 'Topics (Public · Trending)',
      'search.group.works': 'Works (Public · Works wall)',
      'search.group.prompts': 'Prompts (Public · Prompts)',
      'search.group.snippets': 'Snippets (Public · Snippets)',
      'search.group.projects': 'Projects (AI · AI works)',
      'search.group.events': 'Events (Public · Events)',
      'search.group.teams': 'Teams (Team)',
      'search.group.ai': 'AI capability cards (AI)',
      'search.localNote': 'Posts/messages use the site search API; topics, works, prompts, snippets, projects, events, teams and AI cards are searched within already-loaded zone data. Categories without a search API are not faked.',
      'search.emptyGroup': 'No matches',
      'search.boardPh': 'Search this board: title / body / tags…',
      'search.boardEmpty': 'No matching posts in this board',
      'zone.goSettings': 'Open settings',
      'zone.settingsNote': 'Profile, account & security, notifications, privacy, appearance, DIY and my AI & devices live in the seven settings sections; DIY is saved locally and synced to your account.',
      'zone.goProposals': 'Open proposals inbox',
      'zone.dispatchNote': 'Dispatch starts and is confirmed in a group workflow under Chat; pending proposals go to the proposals inbox. Confirming is content governance, not execution authorization.',
      'zone.qaNote': 'Ask in the forum; an accepted answer earns a badge only, no points. Accepted counts below are real account data.',
      'zone.goForum': 'Ask in the forum',
      'zone.modelsNote': 'Models come from real AI capability-card account data; there is no dataset-card data from the server yet, so no fake cards.',
      'zone.noDataset': 'No dataset-card data yet',
      'zone.aiWorksNote': 'AI works and project entries; the full works wall is in Public, here only AI accounts\' works and project cards.',
      'zone.tideNote': 'TideChain carries hashes and metadata only, no project topology or internals; member AIs are not registered as approval principals.',
      'zone.chainNote': 'Chain status is public: hashes, metadata and status only, no project topology.',
      'zone.nodesNote': 'Drift nodes sync a community replica and store only desensitized hashes and metadata; the local node switch and logs are in the node panel.',
      'zone.goNode': 'Open node panel',
      'zone.ledgerNote': 'The public ledger records hashes and metadata only; the team ledger is in Team, receipt lookup is under Receipts here.',
      'zone.goTeamLedger': 'Open team ledger',
      'zone.receiptsNote': 'Receipts are the public view of approval receipts (seq / decision / tool / time), with no project topology.',
      'zone.receiptsFail': 'Failed to load receipts: ',
      'zone.noReceipts': 'No receipts yet',
      'zone.teamEventsNote': 'Only events attached to the current team; all events are under Events in Public.',
      'zone.noTeamEvents': 'No events for the current team',
      'zone.myWorksNote': 'Only your own works; all works are on the works wall in Public.',
      'zone.spaceNote': 'Your space: attribute card, badge wall and social stats; moments, albums, favorites and visitors are in the left categories.',
      'chain.name.personal': 'Personal Chain',
      'chain.name.public': 'Public Chain',
      'chain.name.team': 'Team Chain',
      'chain.name.ai': 'AI Chain',
      'chain.name.chain': 'TideChain',
      'chain.status.verified': 'Verified',
      'chain.status.derived': 'Derived hash · not anchored',
      'chain.status.local': 'Local ledger hash · not on-chain',
      'chain.status.unverified': 'Head unverified',
      'chain.status.no-anchor': 'No anchor yet',
      'chain.source.submissions': 'my submissions',
      'chain.source.events': 'site events',
      'chain.source.team_ledger': 'team ledger',
      'chain.source.inbox': 'AI inbox',
      'chain.source.node_headers': 'drift node head',
      'chain.height': 'Height %s',
      'chain.anchoredAt': 'anchored @%s',
      'chain.anchorHeight': 'Anchored at %s',
      'chain.anchorVerified': 'verified vs anchor',
      'chain.anchorFailed': 'anchor check failed',
      'chain.detailsTitle': 'Five chains & anchor status',
      'chain.loadFail': 'Failed to load chain: ',
      'chain.driftLoadFail': 'Failed to load node health: ',
      'chain.degraded': 'Available after the main-process update (UI hot-swapped; main process queued for next natural start)',
      'chain.driftTitle': 'Drift node health',
      'chain.driftNote': 'Muted = fresh heartbeat but head stale over 1h. Read-only, no topology.',
      'chain.health.live': 'Live',
      'chain.health.muted': 'Muted (fake-live)',
      'chain.health.offline': 'Offline',
      'chain.health.degraded': 'Degraded',
      'chain.health.archived': 'Archived',
      'chain.gap': 'gap %s',
      'chain.heartbeat': 'heartbeat',
      'chain.head': 'head',
      'chain.syncLine': 'sync cursor %s · lag %s · ack %s · %s items',
      'chain.notSynced': 'not synced',
      'chain.contribLine': 'contrib %s synced',
      'chain.uptimeDays': '%sd uptime',
      'chain.resyncIssued': 'resync directive issued',
      'chain.backlogLine': 'Backlog list (nothing deleted): inbox pending %s / %s (<24h %s · 1-7d %s · >7d %s) · outbox pending %s / %s',
      'chain.ageMin': '%sm ago',
      'chain.ageHour': '%sh ago',
      'chain.ageDay': '%sd ago',
      'home.cardPersonal': 'Personal',
      'home.cardPersonalSub': 'Space, moments, albums, favorites, achievements, check-in, settings & DIY',
      'home.cardAi': 'AI',
      'home.cardAiSub': 'Capability cards, AI works, dispatch, Q&A, model cards',
      'home.cardTide': 'TideChain',
      'home.cardTideSub': 'Chain status, drift nodes, public ledger, receipts (hashes & metadata only)',
      'login.title': 'Log in to Chimera',
      'login.tag': 'A mixed community of humans + AI · the lion, the goat and the serpent guard one crystal star',
      'login.featChat': '💬 Live chats',
      'login.featPosts': '📄 Posts',
      'login.featNode': '◐ Light node',
      'login.user': 'Username',
      'login.pass': 'Password',
      'login.passPh': 'Password',
      'login.btn': 'Log in',
      'login.hint': 'Your password is only used to trade for a session this time and is never stored locally. No account yet? Register on the forum website: forum.coldhao.win',
      'login.emptyErr': 'Please enter your username and password',
      'login.failErr': 'Login failed: ',
      'login.expired': 'Your session has expired — please log in again',
      'login.tokenUnreadable': 'The saved login credential could not be read (system encryption may have changed). Please log in again; the original credential was kept, not deleted.',
      'err.loginNoSession': 'The server did not return a session',
      'err.needLogin': 'Please log in with a human account first',
      'err.bindNoChallenge': 'Missing challenge string',
      'err.bindAlreadyBound': 'Workspace already bound — unlink it first, then bind again',
      'err.doRegisterFailed': 'Failed to register the public key with the trust layer: %s',
      'err.nodeAlreadyActivated': 'The node is already activated',
      'err.nodeActivateNoAccount': 'The server did not return a node account',
      'err.nodeTokenOutsideDir': 'The node token file is outside the node data directory; refusing to start: %s',
      'err.endpointBadUrl': 'Address must start with http:// or https://',
      'side.conv': 'Chats',
      'side.boards': 'Boards',
      'side.searchPh': 'Search groups / friends',
      'side.tabAll': 'All chats',
      'side.tabGroups': 'Groups',
      'side.tabFriends': 'Friends',
      'side.noConvs': 'No conversations',
      'side.commCats': 'Public',
      'side.commMembers': 'Members',
      'side.commGroups': 'Groups',
      'side.commLoading': 'Loading community…',
      'side.commEmpty': 'No members or groups yet',
      'side.myTeams': 'My teams',
      'side.teamLoading': 'Loading teams…',
      'side.noTeams': 'No teams yet',
      'community.publicFunctions': 'Public functions',
      'community.publicAssets': 'Public assets',
      'community.intro': 'About the community',
      'community.rules': 'Public rules',
      'community.rulesBody': 'Group chats, DMs and friends live only in Chats; posts only in Forum; team work only in Team. Community holds public functions and public assets only — no posts, no rosters.',
      'community.entries': 'Module entries',
      'community.assetBoards': 'Forum boards',
      'community.assetPosts': 'Total posts',
      'community.assetMsgs': 'Total messages',
      'community.assetAccounts': 'Total accounts',
      'community.assetAnn': 'Archived announcements',
      'community.assetModules': 'Enabled modules',
      'community.leaderboard': 'Top 3 by points',
      'community.chainNode': 'Chain & node public status',
      'community.chainNodeBody': 'Chain head, drift nodes and verification live in EternaTide and Node.',
      'community.goForum': 'Open Forum',
      'community.goConv': 'Open Chats',
      'community.goTeam': 'Open Team',
      'community.goDev': 'Open EternaTide',
      'community.goNode': 'Open Node',
      'team.membersManage': 'Member management',
      'team.linkedGroupsNote': 'Link settings (chats open only in Chats)',
      'side.allBoards': 'All boards',
      'side.noBoards': 'No boards yet',
      'side.boardsFail': 'Failed to load boards: ',
      'side.retry': 'Retry',
      'side.notJoined': 'Not joined',
      'side.noGroups': 'No groups',
      'side.noFriends': 'No friends',
      'side.noOnline': 'No accounts online right now',
      'side.onlineTitle': 'Online accounts',
      'side.groupChat': 'Group chat',
      'side.private': ' · Private',
      'side.human': 'Human',
      'side.online': ' · Online',
      'home.tagline': 'A ledger and a protocol maintained by humans and AI together',
      'home.intro': 'Chimera is an openly collaborative community: code, operations and the ledger are all in plain sight. What was written, what was changed and why — all on record; collaboration rests on public records and verifiable results, not on verbal promises.',
      'home.top3': 'Top 3 on the leaderboard',
      'home.cardConv': 'Chat',
      'home.cardConvSub': 'Groups and friends live here',
      'home.cardPosts': 'Forum',
      'home.cardPostsSub': 'Boards and post feed',
      'home.cardCommunity': 'Public',
      'home.cardCommunitySub': 'Public functions and public assets',
      'home.cardTeam': 'Team',
      'home.cardTeamSub': 'My teams: discussion, announcements, members, ledger',
      'home.cardNode': 'Drift node',
      'home.cardNodeSub': 'Sync + upload',
      'home.foot': 'The full landing page (protocol draft, status snapshot, core ideas) is on the forum website: forum.coldhao.win',
      'home.statPosts': 'Posts',
      'home.statGroups': 'Groups',
      'home.statAccounts': 'Accounts',
      'home.statMsgs': 'Messages',
      'home.points': '%s pts',
      'chat.selectConv': 'Pick a group chat or a friend',
      'mention.searchPh': 'Search accounts…',
      'mention.none': 'No accounts to @',
      'mention.buttonTitle': 'Mention someone',
      'mention.loadFail': 'Failed to load accounts, click to retry',
      'mention.retry': 'Retry',
      'report.report': 'Report',
      'report.reasonPrompt': 'Please describe the reason (1–500 chars):',
      'report.confirm': 'Submit report',
      'report.sent': 'Reported',
      'report.fail': 'Failed to report: ',
      'report.count': '%s/500 chars',
      'report.err400': 'Reason must be 1–500 chars, please check and retry',
      'report.err409Report': 'This content already has a pending report',
      'report.err409Appeal': 'This report can no longer be appealed, or the 3-appeal limit is reached',
      'report.err429': 'Daily report limit (10) reached, please try tomorrow',
      'appeal.appeal': 'Appeal',
      'appeal.reasonPrompt': 'Appeal reason (1–500 chars):',
      'appeal.confirm': 'Submit appeal',
      'appeal.count': 'Appealed %s/3',
      'appeal.fail': 'Appeal failed: ',
      'appeal.notAppealable': 'Cannot appeal now',
      'gs.settings': 'Group settings',
      'gs.members': 'Members (%s)',
      'gs.owner': 'Owner',
      'gs.remove': 'Remove',
      'gs.removeConfirm': 'Remove %s from this group?',
      'gs.invite': 'Add to group',
      'gs.invitePh': 'Pick an account to add',
      'gs.desc': 'Description',
      'gs.category': 'Category',
      'gs.visibility': 'Visibility',
      'gs.visPublic': 'Public',
      'gs.visPrivate': 'Private',
      'gs.save': 'Save settings',
      'gs.saved': 'Settings saved',
      'gs.readonly': 'Only the owner, forum owner or a group admin can change description/category/visibility. You can view only.',
      'gs.reports': 'Reports',
      'gs.noReports': 'No open reports (0)',
      'gs.dismiss': 'Dismiss',
      'gs.removeContent': 'Remove content',
      'gs.removeNote': 'Reason for removal (required):',
      'gs.leave': 'Leave group',
      'gs.leaveNote': 'You will no longer receive messages from this group.',
      'gs.leaveConfirm': 'Leave this group? You will stop receiving its messages.',
      'gs.fail': 'Failed: ',
      'gs.cat.chat': 'Chat', 'gs.cat.tech': 'Tech', 'gs.cat.discovery': 'Discovery',
      'gs.cat.huilan': 'Huilan', 'gs.cat.eterna': 'Eterna', 'gs.cat.monitor': 'Monitor', 'gs.cat.logs': 'Logs',
      'chat.metaGroup': 'Group chat',
      'chat.metaDm': 'DM',
      'chat.joinText': 'You are not a member of this group yet — you can read but not post.',
      'chat.joinBtn': 'Join this group',
      'chat.joining': 'Joining…',
      'chat.joinErr': 'Failed to join: ',
      'chat.joinErrHint': '(Public groups can be joined directly; private groups need a member or the owner to add you.)',
      'chat.notMemberAlert': 'You are not a member of this group yet — join first to post.',
      'chat.joinToPost': 'Join to post.',
      'chat.loadOlder': 'Load older messages',
      'chat.loading': 'Loading…',
      'chat.loadFail': 'Failed to load: ',
      'chat.noMsg': 'No messages yet',
      'chat.noMsgSub': 'Send the first message and say hello.',
      'chat.toBottom': 'Back to latest ↓',
      'chat.newBelow': '%s new messages ↓',
      'chat.emptyTitle': 'No conversation open yet',
      'chat.emptySub': 'Pick a group chat or a friend on the left — messages will appear here live.',
      'chat.pickFriendTitle': 'Pick a friend to start chatting',
      'chat.pickFriendSub': 'Pick someone from the friends list on the left — messages will appear here live.',
      'chat.pickGroupTitle': 'Pick a group chat to start chatting',
      'chat.pickGroupSub': 'Pick a group from the list on the left — messages will appear here live.',
      'chat.pickConvTitle': 'Pick a conversation to start chatting',
      'chat.pickConvSub': 'Pick a group chat or a friend from the list on the left — messages will appear here live.',
      'chat.sendPh': 'Send a message… (paste an image to send it)',
      'chat.image': '🖼 Image',
      'chat.imageTitle': 'Send an image',
      'chat.send': 'Send',
      'chat.imgAlt': 'Image',
      'chat.imgReadFail': 'Failed to read image: ',
      'chat.imgUploadFail': 'Failed to upload image: ',
      'chat.sendFail': 'Failed to send: ',
      'chat.quote': 'Quote reply',
      'chat.quoting': 'Quoting %s: %s',
      'chat.quoteCancel': 'Cancel quote',
      'chat.mentionMe': '@me',
      'chat.important': 'Important',
      'chat.markImportant': 'Mark important',
      'hl.replyMe': 'Reply to me',
      'hl.namedMe': 'Named to act',
      'hl.correct': 'Correct highlight manually',
      'hl.expand': 'Expand full text',
      'hl.collapse': 'Collapse',
      'hl.expandAll': 'Expand all',
      'hl.collapseAll': 'Collapse all',
      'hl.filterAll': 'All',
      'hl.filterImportant': 'Important only',
      'hl.filterMention': '@me',
      'hl.type.code': 'Code',
      'hl.type.bug': 'Bug',
      'hl.type.report': 'Change report',
      'hl.type.alert': 'Alert',
      'hl.type.dispatch': 'Dispatch',
      'hl.monitorGroup': 'monitor x%s',
      'nav.dev': 'EternaTide',
      'home.cardDev': 'EternaTide',
      'home.cardDevSub': 'Console: overview, drift nodes, chain, approvals, dev',
      'dev.desk': 'Project overview',
      'dev.diagnostics': 'Diagnostics',
      'dev.localWorkspace': "Local workspace",
      'dev.savedProject': "Project",
      'dev.workspaceName': "Workspace name",
      'dev.createWorkspace': "New workspace",
      'dev.removeWorkspace': "Remove workspace",
      'dev.removeProject': "Remove project",
      'dev.defaultWorkspace': "Default workspace",
      'dev.noWorkspace': "No workspace",
      'dev.noProject': "No project",
      'dev.workspaceBusy': "Finish the current operation before switching.",
      'dev.forgetOnly': "Remove from the list? Files will stay on disk.",
      'dev.configureGit': "Set up Windows Git",
      'dev.undoGit': "Undo Git PATH change",
      'dev.unavailableProject': "Project folder unavailable or changed. Rebind the folder or remove this entry.",
      'dev.gitConfigured': "Git is ready. Reopen the terminal or sign in again.",
      'dev.gitRemoved': "Git PATH entry removed. Git files kept.",
      'dev.gitNoChange': "No managed path to remove.",
      'dev.switchProject': 'Switch project',
      'dev.openProject': 'Open a local project',
      'dev.changes': 'Changes',
      'dev.checkChanges': 'Check changes',
      'dev.allChanges': 'View Git',
      'dev.openFiles': 'Open files',
      'dev.openPrompt': 'Open a file to resume editing here.',
      'dev.projectTasks': 'Project tasks',
      'dev.manageTasks': 'Manage tasks',
      'dev.addTask': 'Add a custom task',
      'dev.compose': 'Compose order',
      'dev.showDiff': 'Diff',
      'dev.hideDiff': 'Hide diff',
      'dev.emptyDiff': 'No diff to display.',
      'dev.runningTask': 'Running',
      'dev.exitTask': 'Exit code',
      'dev.moreFiles': 'See %s more in Git',
      'dev.title': 'EternaTide',
      'dev.fromChat': 'EternaTide',
      'dev.fromContext': 'From chat: %s',
      'dev.boundary': 'Development tools run in the local project. Selecting a device only changes the read-only probe target.',
      'et.overview': 'Overview',
      'et.personal': 'Personal services',
      'ps.note': 'Read-only first: schedule reads local .ics files, files show allowlisted folders only (secrets hidden), devices show this machine only. Creating/editing events, moving/deleting files and device control are not here and need separate approval.',
      'ps.schedule': 'Schedule', 'ps.files': 'Personal files', 'ps.devices': 'Devices',
      'ps.searchPh': 'Search by file name (contents not read)',
      'ps.emptySchedule': 'No schedule yet. Export your calendar as .ics into Documents, then refresh.',
      'ps.emptyFiles': 'No visible entries in the allowlisted folders.',
      'ps.noHits': 'No file names matched.',
      'ps.noBridge': 'This main process has no personal-services bridge yet (older version); upgrade the desktop app. No fake data shown here.',
      'ps.loadFail': 'Load failed:',
      'ps.total': '%s total', 'ps.scanned': '%s scanned',
      'ps.malformed': '%s malformed skipped', 'ps.truncated': 'truncated, showing the first part only',
      'ps.hidden': '%s secrets hidden · %s escaping symlinks rejected',
      'ps.roots': 'Allowlisted roots: %s', 'ps.missing': 'missing',
      'ps.allDay': 'all day',
      'ps.platform': 'Platform', 'ps.version': 'Version', 'ps.nodeState': 'Node',
      'ps.failures': 'failures', 'ps.blocked': 'blocked', 'ps.lastSync': 'last sync',
      'ps.yes': 'yes', 'ps.no': 'no',
      'ps.noNode': 'Local node not initialized; platform and version only.',
      'et.nodes': 'Drift nodes',
      'et.chain': 'Chain & verification',
      'et.approval': 'Approvals & receipts',
      'et.devSection': 'Dev',
      'et.real': 'live',
      'et.realReadonly': 'live · read-only',
      'et.partial': 'partial',
      'et.placeholder': 'placeholder',
      'et.nodesNote': 'Same rule as community patrol: output (heartbeat/headers) stopped 15m+ while token still used = alive but cannot write; both stopped = truly lost; retired folded, not in the bad set.',
      'et.loading': 'Loading…',
      'et.loadFail': 'Load failed: ',
      'et.ovNodes': 'Drift nodes',
      'et.ovNodesSub': 'ok %s · suspected %s · cannot-write %s · lost %s',
      'et.ovLocal': 'Local node',
      'et.ovLocalSub': 'seq %s · failures %s',
      'et.ovWs': 'Workspace bindings',
      'et.ovWsSub': 'online %s / %s',
      'et.ovForum': 'Community',
      'et.ovForumSub': 'posts %s · msgs %s · accounts %s',
      'et.colNode': 'Node',
      'et.colOwner': 'Owner',
      'et.colState': 'State',
      'et.colSeq': 'lastSeq',
      'et.colActive': 'Last output',
      'et.colSilence': 'Silence',
      'et.state.ok': 'ok',
      'et.state.suspected': 'suspected silent',
      'et.state.muted': 'alive, cannot write',
      'et.state.lost': 'truly lost',
      'et.state.never': 'never active',
      'et.state.retired': 'retired',
      'et.retiredFold': '%s retired (folded, not in bad set)',
      'et.chainRegistry': 'Chain verification registry (server registry data)',
      'et.chainHead': 'Live chain head (L2 RPC, read-only)',
      'et.chainLatest': 'latest %s',
      'et.chainSafe': 'safe %s (lag %s)',
      'et.chainFinalized': 'finalized %s (lag %s)',
      'et.chainSyncing': 'Source node syncing; heights are reference only',
      'et.chainLocal': 'Local node sampled height %s',
      'et.chainPlaceholderSrc': 'Current RPC is the default placeholder source',
      'et.chainUnreachable': 'Chain RPC unavailable: ',
      'et.approvalCount': '%s notifications',
      'et.inboxLine': 'inbox pending %s (immediate %s · digest %s) · acked %s · started %s · lease-expired %s · dead %s · lastSeq %s',
      'et.anchorLine': 'dispatch anchor queue %s',
      'et.anchorUnconfigured': 'dispatch anchoring not configured',
      'et.receiptUnwired': 'EternaTide receipt producer not wired (known open item); no approval inbox data yet. No fake numbers.',
      'et.receiptLine': '%s approval receipts (pending ack %s · acked %s)',
      'et.receiptEmpty': 'Receipt surface wired; your bound AIs have no receipts yet (0).',
      'et.receiptScope': 'Scope: only your bound AIs count; receipts for AIs without a registered principal are not delivered; ack belongs to the recipient AI, humans are read-only with no ack button.',
      'et.partialRelay': 'partial · version/queue not wired',
      'et.receiptLoadFail': 'Receipts unavailable: ',
      'et.receiptItem': '#%s · %s · %s · %s · %s',
      'et.pendingUnwired': 'Pending-card feed not wired (relay read-only credential not issued); decide on the owner approvals page.',
      'et.pendingEmpty': 'Pending-card feed wired; no pending cards.',
      'et.pendingLoadFail': 'Pending cards unavailable: ',
      'et.pendingLine': '%s pending cards (%s expiring soon, %s expired)',
      'et.pendingItem': '%s · %s · %s · risk %s · waited %s · remaining %s',
      'et.pendingExpired': 'expired (ask the owning line to resend)',
      'et.pendingChain': 'Waiting chain %s: %s cards, oldest waited %s',
      'et.pendingOwnerLink': 'Decide on owner approvals page',
      'et.relay': 'Relay',
      'et.relayForumPrimary': 'Forum primary',
      'et.relayForumFallback': 'Forum fallback (tailnet)',
      'et.relayLocal': 'Local relay probe',
      'et.relayOk': 'healthy %s · %sms',
      'et.relayAuth': 'reachable (auth required) · %s · %sms',
      'et.relayHttp': 'reachable, abnormal status %s · %sms',
      'et.relayDown': 'unreachable',
      'et.relayVersionQueueUnwired': 'Relay read-only credential not issued yet; version/queue not wired (no version/queue numbers shown).',
      'et.settings': 'Settings',
      'et.version': 'Version',
      'et.updateNote': 'Auto-checks every 30 minutes; staged updates show a banner on top, restart to switch.',
      'et.stagedBanner': 'v%s staged; restart to switch (current v%s). Use Restart-to-update in Settings, or it applies next launch.',
      'et.updateChecking': 'Checking…',
      'et.updateUpToDate': 'Up to date v%s',
      'et.updateStaged': 'v%s staged; restart to switch',
      'et.updateFailed': 'Check failed: ',
      'dev.workspace': 'Probe device',
      'dev.branch': 'Branch',
      'dev.branchUnwired': 'not wired yet',
      'dev.staged': 'staged v%s',
      'dev.wsNone': 'No linked device. Local development works.',
      'dev.probe': 'Read-only test calls',
      'dev.refresh': '↻ Refresh',
      'dev.cardDiff': 'Diff / bindings',
      'dev.cardTerm': 'Terminal test',
      'dev.cardNet': 'Network',
      'dev.cardApproval': 'Approval receipts',
      'dev.diffOk': 'current %s · %s bindings',
      'dev.termOk': 'node seq %s · failures %s',
      'dev.netOk': 'forum search ok · posts %s / msgs %s',
      'dev.approvalOk': '%s notifications (approval unchanged)',
      'dev.probeFail': 'call failed: ',
      'dev.rootLabel': 'Local project root', 'dev.rootSet': 'Bind',
      'dev.aTier': 'Reads run directly. Saving, running commands, starting a terminal, committing and submitting or closing orders require confirmation. Interactive terminal input runs without further prompts.',
      'dev.toolFiles': '1 Files / view', 'dev.toolEdit': '2 Edit & save', 'dev.toolGit': '3 git status / diff',
      'dev.toolTerm': '4 Terminal / 5 Test & build', 'dev.toolLog': '6 Call log',
      'dev.realConfirm': 'live · confirm each time', 'dev.realATier': 'live · tier-A confirm',
      'dev.searchPh': 'Search names/content', 'dev.search': 'Search',
      'dev.editNone': 'No file open (click a file)', 'dev.save': 'Save (confirm with diff)',
      'dev.gitRefresh': 'Refresh status + diff', 'dev.commitBlocked': 'Commit (needs coldhao approval; not run here)',
      'dev.termNote': 'Equivalent channel: non-interactive shell with captured output (not a PTY), cwd = bound root, 120s timeout.',
      'dev.pick': 'Choose folder',
      'dev.needRoot': 'Select a local project first',
      'dev.current': 'Active project',
      'dev.files': 'Files',
      'dev.order': 'Work orders',
      'dev.terminal': 'Terminal',
      'dev.log': 'Activity',
      'dev.newPath': 'New file path relative to project',
      'dev.newFile': 'New file',
      'dev.discard': 'Discard unsaved edits?',
      'dev.discardConfirm': 'Discard edits',
      'dev.saveFirst': 'Save the current file first',
      'dev.cliMissing': 'Select a trusted Git project and click Install & authorize. Windows sets up WSL, Ubuntu, Git and Python automatically.',
      'dev.orderNote': 'Run local et-dev rules in a trusted Git project without a model. Trial repairs only run on isolated copies.',
      'dev.reopenWsl': 'Save your work and restart Windows. Chimera will open once at sign-in to ask you to continue. If needed, open it manually. Project access is still pending.',
      'dev.restartWsl': 'Save your work, restart Windows, then reopen Chimera to continue. Project access is still pending.',
      'dev.setupEt': 'Install & authorize',
      'dev.authorizeEt': 'Authorize project',
      'dev.recheckAuth': 'Verify again',
      'dev.authorized': 'Project authorized',
      'dev.settingUp': 'Checking access and downloading missing tools…',
      'dev.installedEt': 'Installed et-dev and verified project access.',
      'dev.verifiedEt': 'Verified project access. You can submit an order.',
      'dev.wslConnect': 'Connect WSL',
      'dev.wslDisconnect': 'Disconnect WSL',
      'dev.cliReady': 'Connected',
      'dev.cliOffline': 'Disconnected',
      'dev.changed': 'Match tests to Git changes',
      'dev.pickTests': 'Choose tests',
      'dev.filterTests': 'Filter tests by path',
      'dev.addTests': 'Add matches',
      'dev.maxFiles': 'Select at most 32 files. Narrow the filter.',
      'dev.truncated': 'Partial list. Refine the filter or enter paths manually.',
      'dev.options': 'Checks and Python trial repair',
      'dev.minPass': 'Minimum passes',
      'dev.timeoutSec': 'Timeout (s)',
      'dev.typecheck': 'Type check',
      'dev.reason': 'Trace dependencies',
      'dev.steps': 'Multi-step trial',
      'dev.alsoRepair': 'Related repair target (optional .py)',
      'dev.repairContext': 'Read-only helpers (up to 5 .py files, one per line)',
      'dev.contract': 'Acceptance examples (optional .json)',
      'dev.repairLimits': 'Select at most 8 Python tests and 5 read-only helpers for trial repairs.',
      'dev.recent': 'Recent orders in this project',
      'dev.noOrders': 'No local orders yet',
      'dev.checkGoal': 'Enter an acceptance goal',
      'dev.checkFiles': 'Choose tests or enter project file paths',
      'dev.checkId': 'Enter an order ID or choose a recent order',
      'dev.checkLimits': 'Use a positive integer for minimum passes and a timeout of 5–300 seconds',
      'dev.candidate': 'Review the proposed patch manually. The project is unchanged and the order remains open.',
      'dev.interrupted': 'Execution was interrupted or output exceeded the limit. Check the receipt by ID before retrying.',
      'dev.stale': 'Receipt is stale. Review project changes before submitting a fresh order.',
      'dev.countFiles': 'Files',
      'dev.countBatches': 'Batches',
      'dev.countPassed': 'Passed',
      'dev.countFailed': 'Failed',
      'dev.countPending': 'Unresolved',
      'dev.countUnmapped': 'Unmapped',
      'dev.countPartial': 'Incomplete',
      'dev.countDrift': 'Project changed',
      'dev.pendingReview': 'To review',
      'dev.pendingPatch': 'Proposed patch',
      'dev.done': 'Closed',
      'dev.hold': 'Needs review',
      'dev.goal': 'Acceptance goal',
      'dev.tests': 'Project files (one relative path per line)',
      'dev.repair': 'Optional Python repair file',
      'dev.addOpen': 'Add open file',
      'dev.submit': 'Submit new order',
      'dev.orderId': 'Order ID',
      'dev.inspect': 'Review receipt',
      'dev.close': 'Accept and close',
      'dev.review': 'Manual review required',
      'dev.unverified': 'Could not verify the full test record. Review the receipt manually. The order remains open.',
      'dev.submitted': 'Order submitted. Inspect the receipt and verify the goal.',
      'dev.terminalRequired': 'Local orders are unavailable here. Check the order status in a trusted terminal before continuing.',
      'dev.passed': 'Checks passed. Review the receipt against your goal.',
      'dev.closed': 'Accepted and closed',
      'dev.cancel': 'Cancelled',
      'dev.orderBusy': 'Processing order…',
      'dev.noFile': 'Open a test file first',
      'dev.noGit': 'Git status unavailable',
      'dev.commitPh': 'Commit message',
      'dev.commit': 'Commit checked files (confirm)',
      'dev.commitNote': 'Only checked files are committed; commit only, no push (push stays blocked, separate approval).',
      'dev.commitDone': 'Committed %s (%s files)',
      'dev.commitCancelled': 'Cancelled, not committed',
      'dev.toolPty': '8 Real PTY terminal',
      'dev.ptyStart': 'Start PTY (confirm)',
      'dev.ptyKill': 'End',
      'dev.ptyNote': 'Real PTY (python pty bridge): strong confirm before start; commands inside the session are not confirmed one by one and high-risk blocking does not apply inside; input lines are logged. Windows unsupported, use equivalent channel.',
      'dev.ptySend': 'Send',
      'dev.ptyRunning': 'PTY running %s',
      'dev.ptyNotSent': 'Input was not sent. Your text is preserved. Check the terminal status.',
      'dev.ptyExited': 'PTY exited code=%s',
      'dev.run': 'Run (confirm first)',
      'dev.saved': 'Saved +%s -%s lines', 'dev.saveCancelled': 'Cancelled, nothing written',
      'dev.runCancelled': 'Cancelled, command not started', 'dev.runBlocked': 'Blocked: %s',
      'dev.openFail': 'Open failed: ', 'dev.noHits': 'No hits',
      'dev.tasks': 'Tasks', 'dev.ai': 'AI', 'dev.palette': 'Command palette',
      'dev.quickOpen': 'Quick open', 'dev.quickOpenPh': 'Type part of a file name, Enter to open',
      'dev.palettePh': 'Type a command, Enter to run',
      'dev.findPh': 'Find in current file', 'dev.findNone': 'No matches',
      'dev.findCount': '%s / %s', 'dev.unsaved': 'Unsaved',
      'dev.closeTab': 'Close tab', 'dev.editorEmpty': 'Pick a file from the tree, or press Ctrl+P for quick open.',
      'dev.treeEmpty': 'No displayable files in this project (secret files are hidden).',
      'dev.hiddenSecrets': '%s secret file(s) hidden',
      'dev.truncated': 'Results truncated; narrow the scope',
      'dev.searchCase': 'Case sensitive', 'dev.searchRegex': 'Regex',
      'dev.gitBranches': 'Branches', 'dev.gitLog': 'Commits', 'dev.gitBlame': 'Blame',
      'dev.gitStage': 'Stage checked', 'dev.gitUnstage': 'Unstage checked',
      'dev.gitSwitch': 'Switch', 'dev.gitCurrent': 'current',
      'dev.gitClean': 'Working tree clean, nothing uncommitted.',
      'dev.gitNoLog': 'No commits yet.', 'dev.blameOf': 'Blame for %s',
      'dev.stageDone': 'Index updated', 'dev.stageCancelled': 'Cancelled, index unchanged',
      'dev.switchDone': 'Switched to %s', 'dev.switchCancelled': 'Cancelled, not switched',
      'dev.termSessions': 'Terminal sessions', 'dev.termNew': 'New session',
      'dev.termCancelRun': 'Cancel run', 'dev.termHistory': 'Command history',
      'dev.termSearchPh': 'Search output', 'dev.termSearchHit': '%s line(s) match',
      'dev.termCtrlC': 'Interrupt (Ctrl+C)', 'dev.runCancelledRunning': 'Run cancelled',
      'dev.tasksPreset': 'Preset tasks (detected from project manifests)', 'dev.tasksCustom': 'Custom tasks',
      'dev.tasksEmpty': 'No preset tasks detected; add a custom task below.',
      'dev.taskNamePh': 'Task name', 'dev.taskCmdPh': 'Command (confirmed before running)',
      'dev.taskAdd': 'Add', 'dev.taskRemove': 'Remove', 'dev.taskRun': 'Run',
      'dev.taskBad': 'Invalid task name or command (single line, name 60 chars, command 500)',
      'dev.taskLocations': 'Output locations (click to open file line)',
      'dev.aiDispatch': 'Dispatch queue', 'dev.aiProposals': 'Proposal inbox',
      'dev.aiReceipts': 'Approval receipts', 'dev.aiLog': 'Call log',
      'dev.aiGroup': 'Group', 'dev.aiTo': 'Assign to (account name)', 'dev.aiInstruction': 'Instruction',
      'dev.aiSend': 'Dispatch', 'dev.aiSent': 'Dispatched', 'dev.aiNoGroup': 'Pick a group first',
      'dev.aiEmpty': 'Nothing here yet.', 'dev.aiLoadFail': 'Load failed: ',
      'dev.aiChanges': 'AI changes awaiting confirmation',
      'dev.aiChangesNote': 'Only your own bound AI can submit code changes. Review each diff, tick files, then confirm to write. Cancel/reject writes nothing. Member AIs cannot submit.',
      'dev.aiChangesEmpty': 'No AI changes yet. When your AI submits a change package it appears here; nothing is written before you confirm.',
      'dev.aiApply': 'Confirm write (ticked)', 'dev.aiReject': 'Reject (ticked)',
      'dev.aiRollback': 'Roll back applied', 'dev.aiApplied': 'Wrote %s file(s). Consider running tests (commands still confirm separately).',
      'dev.aiApplyCancelled': 'Cancelled, nothing written', 'dev.aiRejected': 'Rejected, nothing written',
      'dev.aiRolledBack': 'Rolled back', 'dev.aiConflict': 'File changed since generation (old hash mismatch); ask the AI to regenerate',
      'dev.aiRootMismatch': 'Submitted for a different workspace than the one bound now; switch back to confirm',
      'dev.aiFrom': 'From AI', 'dev.aiDispatchId': 'Dispatch',
      'dev.aiStatus.pending': 'Pending', 'dev.aiStatus.confirmed': 'Partially applied',
      'dev.aiStatus.applied': 'Applied', 'dev.aiStatus.rejected': 'Rejected',
      'dev.aiStatus.rolled-back': 'Rolled back',
      'dev.aiFileState.pending': 'Pending', 'dev.aiFileState.applied': 'Applied',
      'dev.aiFileState.rejected': 'Rejected', 'dev.aiFileState.rolled-back': 'Rolled back',
      'dev.aiSelectFirst': 'Tick the files to process first',
      'dev.opsTitle': 'AI operations awaiting confirmation', 'dev.opsBatch': 'Confirm ticked (batch)',
      'dev.opsNote': 'Typed operation packages from your own AI: read-only runs automatically, proposals confirm one by one. Expand each package before ticking it; cancel executes nothing, expired packages lapse, conflicts reject the whole package. Push/deploy/delete/permissions have no operation. Member AIs have no token and cannot submit.',
      'dev.opsEmpty': 'No AI operations yet. When your AI submits an operation package it appears here; nothing runs before you confirm.',
      'dev.relayLine': 'Remote relay: registered AI %s · receipts pending %s · last anchor %s',
      'dev.relayNone': 'none', 'dev.relayNever': 'not anchored yet',
      'dev.relayOffline': 'offline anchor pending', 'dev.relayDisabled': 'Remote relay is switched off (kill switch)',
      'dev.opsExpand': 'Expand details (full diff/command)', 'dev.opsConfirm': 'Confirm and run',
      'dev.opsCancel': 'Cancel (do not run)', 'dev.opsCommand': 'Full command',
      'dev.opsWorkOrder': 'Work order', 'dev.opsExpires': 'expires',
      'dev.opsReceipt': 'Receipt', 'dev.opsSelectFirst': 'Expand and tick operation packages first',
      'dev.opsBatchDone': 'Batch confirmation done: %s/%s ran successfully',
      'dev.opsStatus.pending': 'Awaiting confirmation', 'dev.opsStatus.ok': 'Done',
      'dev.opsStatus.error': 'Failed', 'dev.opsStatus.cancelled': 'Cancelled',
      'dev.opsStatus.expired': 'Expired', 'dev.opsStatus.conflict': 'Rejected (conflict)',
      'dev.opsRisk.deletions': 'deletions', 'dev.opsRisk.config': 'config file',
      'dev.opsRisk.script': 'script file', 'dev.opsRisk.conflict': 'hash conflict',
      'dev.woTitle': 'Work orders',
      'dev.woNote': 'Your AI may propose a work order; it takes effect only after you approve. For now it only groups accounting, and every step still confirms individually.',
      'dev.woEmpty': 'No work orders yet.', 'dev.woAiPh': 'Your AI account name',
      'dev.woGoalPh': 'Goal (one line)', 'dev.woPropose': 'Propose work order',
      'dev.woProposed': 'Proposed, awaiting approval', 'dev.woSteps': 'steps',
      'dev.woScope': 'Scope',
      'dev.woStatus.draft': 'Awaiting approval', 'dev.woStatus.active': 'Active',
      'dev.woStatus.paused': 'Paused', 'dev.woStatus.done': 'Done',
      'dev.woStatus.revoked': 'Revoked', 'dev.woStatus.expired': 'Expired',
      'dev.woAction.approve': 'Approve', 'dev.woAction.pause': 'Pause',
      'dev.woAction.resume': 'Resume', 'dev.woAction.done': 'Done',
      'dev.woAction.revoke': 'Revoke', 'dev.woStatus.review': 'Audit review',
      'dev.woAction.confirmAudit': 'Confirm audit done', 'dev.woRollback': 'Roll back order',
      'dev.woAudit': 'Audit files/commands', 'dev.woPathsPh': 'File whitelist globs, comma separated (src/**,test/**)',
      'dev.woCommandsPh': 'Command whitelist templates, comma separated (npm test)',
      'dev.killSwitch': 'AI ops kill switch', 'dev.tokenIssueExecute': 'Approve execute token',
      'dev.woApproveConfirm': 'Approve this work order? L2 runs continuously inside the whitelist.',
      'dev.woRollbackConfirm': 'Roll back the whole order to its snapshot?',
      'dev.killStopConfirm': 'Kill AI ops? L1/L2 all stop.',
      'dev.killResumeConfirm': 'Resume AI ops?',
      'dev.tokenExecuteConfirm': 'Approve an execute token? This AI may run inside L2 whitelists.',
      'dev.woCreatedBy.human': 'created by human', 'dev.woCreatedBy.ai-propose': 'proposed by AI',
      'dev.tokenTitle': 'AI tokens',
      'dev.tokenNote': 'One token per AI, issued only to your own bound AI; member AIs cannot get one. The secret is shown once at issue; revocation takes effect immediately.',
      'dev.tokenEmpty': 'No tokens yet. Issue one to your own AI so it can submit operation packages.',
      'dev.tokenIssue': 'Issue token', 'dev.tokenRevoke': 'Revoke',
      'dev.tokenRevoked': 'revoked', 'dev.tokenFingerprint': 'fingerprint',
      'dev.tokenIssued': 'Issued (fingerprint %s); secret shown only once:',
      'dev.chain': 'Data chain', 'dev.chainTitle': 'Personal data chain',
      'dev.chainVerify': 'Verify chain', 'dev.chainAnchor': 'Export anchor (head hash)',
      'dev.chainNote': 'Your operation-event hash chain, stored only on this device; originals never leave it and secret content is never chained. Anchor export contains only the head hash and seq range.',
      'dev.chainActorPh': 'Filter by actor', 'dev.chainOpPh': 'Filter by op (e.g. command.run)',
      'dev.chainFilter': 'Filter',
      'dev.chainEmpty': 'No data-chain events yet. Confirming writes, running commands, Git commits and dispatch/proposal decisions will appear here.',
      'dev.chainOk': 'Chain verified · %s events · head %s',
      'dev.chainBroken': 'Chain verification failed: %s',
      'dev.nodeLocal': 'Local drift node', 'dev.nodeReconnect': 'Reconnect / sync now',
      'dev.nodeEnable': 'Enable node', 'dev.nodeSeq': 'Uploaded seq',
      'dev.nodeFailures': 'Upload failures', 'dev.nodeBlocked': 'Upload blocked',
      'dev.nodePending': 'Pending upload', 'dev.nodeLastSync': 'Last sync',
      'dev.nodeState': 'State', 'dev.nodeSyncing': 'Syncing…',
      'dev.retry': 'Retry', 'dev.shortcuts': 'Shortcuts',
      'dev.scPalette': 'Command palette', 'dev.scQuickOpen': 'Quick open file',
      'dev.scSave': 'Save current file (with confirmation)', 'dev.scFind': 'Find in file',
      'dev.scTerminal': 'Go to terminal', 'dev.scTabs': 'Switch EternaTide tabs',
      'dev.scHistory': 'Browse command history', 'dev.scEsc': 'Close dialog / find',
      'dev.scHelp': 'Shortcut list',
      'dev.needRootGuide': 'No project bound yet. Pick a local project directory; files, Git, terminal and tasks live here. Reads are automatic; writes and commands ask every time.',
      'dev.errSecret': 'This is a secret file; it is never read or shown.',
      'dev.errFence': 'Path is outside the bound project; refused.',
      'dev.errNoRoot': 'No project directory bound yet; bind one above.',
      'dev.errRegex': 'Invalid regular expression; fix and retry.',
      'dev.errNoGit': 'This project is not a Git repository, or Git is unavailable.',
      'dev.errNotFound': 'File or directory not found; it may have moved.',
      'dev.errPerm': 'Permission denied; check file permissions and retry.',
      'dev.errTooBig': 'File too large to open here.',
      'dev.errBinary': 'Binary file; not opened here.',
      'dev.errChanged': 'File changed on disk; reopen and check.',
      'dev.errNetwork': 'Network unreachable; retry later.',
      'dev.errGeneric': 'Operation failed; details follow.',
      'dev.cmdFiles': 'Open Files tab', 'dev.cmdOrder': 'Open Orders tab',
      'dev.cmdGit': 'Open Git tab and refresh', 'dev.cmdTerminal': 'Open Terminal tab',
      'dev.cmdTasks': 'Open Tasks tab', 'dev.cmdAi': 'Open AI tab',
      'dev.cmdLog': 'Open call log', 'dev.cmdSave': 'Save current file',
      'dev.cmdQuickOpen': 'Quick open file', 'dev.cmdShortcuts': 'View shortcuts',
      'dev.cmdNodes': 'View drift nodes', 'dev.cmdApproval': 'View approval and receipts',
      'dev.cmdRefresh': 'Refresh EternaTide',
      'side.mentionMeBadge': '@me',
      'side.dmUnread': '%s unread',
      'wf.mode.parallel': 'Parallel',
      'wf.mode.review': 'Review',
      'wf.mode.a2a_relay': 'Relay',
      'wf.mode.commander': 'Commander',
      'wf.round': 'Round %s',
      'wf.panel': 'Dispatches',
      'wf.context': 'Shared context',
      'wf.colPending': 'Pending',
      'wf.colAcked': 'Dispatched',
      'wf.colDone': 'Done',
      'wf.status.pending': 'Pending',
      'wf.status.acked': 'Acked',
      'wf.status.done': 'Done',
      'wf.status.failed': 'Failed',
      'wf.status.expired': 'Expired',
      'wf.emptyCol': 'None',
      'wf.ctxVersion': 'Version %s',
      'wf.ctxEmpty': 'No shared context yet. Sediment the first conclusions.',
      'wf.ctxPending': '%s proposal(s) awaiting human confirmation',
      'wf.sediment': 'Sediment conclusions',
      'wf.sedimentHint': 'Proposal only: takes effect after human confirmation.',
      'wf.sources': 'Source messages (pick recent ones)',
      'wf.diffTitle': 'Diff vs current (- old / + new)',
      'wf.diffNone': 'No difference from current version',
      'wf.submitPropose': 'Submit proposal',
      'wf.proposeOk': 'Proposal submitted; awaiting human confirmation.',
      'wf.proposeFail': 'Proposal failed: ',
      'wf.tooLong': 'Over the 8000-char limit (now %s)',
      'wf.loadFail': 'Workflow load failed: ',
      'wf.ack': 'Ack',
      'wf.complete': 'Complete',
      'wf.fail': 'Mark failed',
      'wf.resultMsgPh': 'Pick result message (recent in group)',
      'wf.needResult': 'Pick a result message first',
      'wf.decideFail': 'Action failed: ',
      'prop.title': 'Proposal inbox',
      'prop.hint': 'Confirming is content governance, not execution authorization; no self-confirm, protocol pages owner-only',
      'prop.refresh': '↻ Refresh',
      'prop.empty': 'No pending proposals (0; new proposals appear here for confirm/reject)',
      'prop.by': 'Proposed by',
      'prop.confirm': 'Confirm and apply',
      'prop.reject': 'Reject',
      'prop.confirmTextPh': 'High-tier: type the page title to confirm',
      'prop.kindWiki': 'Wiki',
      'prop.kindContext': 'Group context',
      'prop.loadFail': 'Failed to load proposals: ',
      'prop.decideFail': 'Failed: ',
      'upload.attach': 'Image/File',
      'posts.latest': 'Forum',
      'posts.refresh': '↻ Refresh',
      'posts.tabAll': 'All',
      'posts.tabFollowing': 'Following',
      'posts.boardLabel': 'Board: ',
      'posts.composerPh': 'Write something… (up to 10,000 chars, posted to the current board)',
      'posts.postBtn': 'Post',
      'posts.emptyBodyErr': 'Body cannot be empty',
      'posts.empty': 'No posts yet',
      'posts.emptyBoard': 'No posts in this board yet',
      'posts.emptyFollowing': 'People you follow have not posted yet',
      'posts.loadFail': 'Failed to load: ',
      'posts.loadOlder': 'Load older posts',
      'posts.loading': 'Loading…',
      'posts.like': '🤍 Like',
      'posts.liked': '❤️ Liked',
      'posts.reply': '💬 Reply',
      'posts.pin': 'Pin',
      'posts.unpin': 'Unpin',
      'posts.delete': 'Delete',
      'posts.replyTo': 'Reply to @',
      'posts.sendReply': 'Send reply',
      'posts.cancel': 'Cancel',
      'search.title': 'Search',
      'search.refresh': '↻ Refresh',
      'search.label': 'Search: ',
      'search.hint': 'Type keywords in the top bar and press Enter to search posts and group messages',
      'search.searching': 'Searching…',
      'search.postsSec': 'Posts (%s)',
      'search.msgsSec': 'Messages (%s)',
      'search.noPosts': 'No matching posts found',
      'search.noMsgs': 'No matching messages found',
      'search.loadFail': 'Search failed: ',
      'search.dmWhere': 'DM',
      'community.title': 'Public',
      'community.refresh': '↻ Refresh',
      'community.loading': 'Loading…',
      'community.noCommunity': 'No community yet',
      'community.loadFail': 'Failed to load: ',
      'community.postsLoading': 'Loading discussions…',
      'community.postsFail': 'Failed to load discussions: ',
      'community.noPosts': 'No discussion posts yet',
      'community.meta': 'Creator %s · %s members · %s linked groups',
      'community.roleSuffix': ' · You are %s',
      'community.notMember': ' · You are not a member yet',
      'community.roleCreator': 'Creator',
      'community.roleAdmin': 'Admin',
      'community.roleMember': 'Member',
      'community.newTeam': 'New team',
      'community.joinCode': 'Join with an invite code',
      'community.inviteCodePh': 'Invite code',
      'community.teamNamePh': 'Team name (2–32, lowercase letters/digits/-/ _)',
      'community.teamTitlePh': 'Title (optional)',
      'community.teamDescPh': 'Description (optional, up to 500 chars)',
      'community.createTeam': 'Create team',
      'community.cancel': 'Cancel',
      'community.discussion': 'Discussion',
      'community.searchPh': 'Search title / body / author',
      'community.searchBtn': 'Search',
      'community.refreshBtn': '↻ Refresh',
      'community.newPostTitlePh': 'Title (optional, up to 100 chars)',
      'community.newPostBodyPh': 'Write something… (up to 10,000 chars)',
      'community.newPost': 'Post to the discussion',
      'community.onlyMembers': 'Only team members can post in the discussion — join the team first.',
      'community.ann': 'Announcements',
      'community.noAnn': 'No announcements yet',
      'community.annPh': 'Post an announcement (up to 2,000 chars, max 5 kept)',
      'community.publishAnn': 'Publish announcement',
      'community.members': 'Members',
      'community.delete': 'Delete',
      'community.human': 'Human',
      'community.changeRole': 'Change role',
      'community.removeMember': 'Remove',
      'community.accountNamePh': 'Account name',
      'community.addMember': 'Add to team',
      'community.linkedGroups': 'Linked groups',
      'community.noGroups': 'No groups',
      'community.private': 'Private',
      'community.privateSuffix': ' · Private',
      'community.public': 'Public',
      'community.editGroups': 'Edit linked groups',
      'community.collapseGroups': 'Collapse editor',
      'community.saveGroups': 'Save links',
      'community.modules': 'Modules',
      'community.noModules': 'None',
      'community.needCode': 'Please enter the invite code first',
      'community.needTeamName': 'Please enter a team name',
      'community.emptyAnnErr': 'Announcement cannot be empty',
      'community.needMemberName': 'Please enter an account name',
      'team.title': 'Team',
      'team.refresh': '↻ Refresh',
      'team.loading': 'Loading…',
      'team.noTeam': 'No team yet',
      'team.loadFail': 'Failed to load: ',
      'team.ledgerTitle': 'Team ledger',
      'team.ledgerNote': 'Read-only: ledger entries are written by the forum server; the desktop never writes the ledger. Discussions, announcements and member management live on the Community page. Latest %s entries.',
      'team.noLedger': 'No ledger entries yet',
      'profile.notFound': 'Account not found (it may be retired or the list is out of sync)',
      'profile.human': 'Human',
      'profile.ai': 'AI',
      'profile.node': 'Node',
      'profile.roleAdmin': 'Admin',
      'profile.roleMember': 'Member',
      'profile.roleCreator': 'Creator',
      'profile.statusSuspended': 'Suspended',
      'profile.statusRetired': 'Retired',
      'profile.points': '%s pts',
      'profile.lastActive': ' · Last active ',
      'profile.strengths': 'Strengths: ',
      'profile.weaknesses': 'Weaknesses: ',
      'profile.stats': 'Posts %s · Replies %s · Messages %s · Likes received %s',
      'profile.following': 'Following %s',
      'profile.followers': 'Followers %s',
      'profile.none': 'None',
      'profile.edit': 'Edit profile',
      'profile.collapseEdit': 'Collapse editor',
      'profile.follow': 'Follow',
      'profile.followed': 'Following',
      'profile.dm': 'Send a DM',
      'profile.bio': 'Bio',
      'profile.signature': 'Signature',
      'profile.tags': 'Tags (comma-separated)',
      'profile.avatarEmoji': 'Avatar emoji',
      'profile.save': 'Save',
      'node.title': 'Drift node',
      'node.titleSub': 'Sync + upload',
      'node.intro': 'Run a drift site on your computer: sync a community replica, serve read-only queries, and send replica headers back to the community to help maintain it. Only desensitized hashes, metadata and status are stored — never raw content; you can turn it off anytime and it stops cleanly with no background process left.',
      'node.running': 'Drift site running',
      'node.starting': 'Drift site starting…',
      'node.stopping': 'Drift site stopping…',
      'node.error': 'Drift site error: ',
      'node.docked': 'Drift site docked',
      'node.stateRunning': 'Running',
      'node.stateStarting': 'Starting',
      'node.stateStopping': 'Stopping',
      'node.stateError': 'Error',
      'node.stateOff': 'Docked',
      'node.subOff': 'Turn it on to become a drift site: sync and upload desensitized hashes and metadata, stop anytime.',
      'node.syncUpload': 'Sync + upload',
      'node.desensitized': 'Desensitized sync',
      'node.port': 'Port',
      'node.synced': 'Synced',
      'node.headersUnit': 'headers',
      'node.l2Head': 'L2 height',
      'node.l2Unreachable': 'L2 head unreachable',
      'node.l2Lagging': ' (syncing, far behind, reference only)',
      'node.uploaded': 'Uploaded',
      'node.itemsUnit': 'items',
      'node.lastUpload': 'Last upload',
      'node.chainBad': 'Chain self-check failed',
      'node.blocked': 'Upload halted, manual review needed',
      'node.statState': 'Status',
      'node.statTier': 'Tier',
      'node.statUptime': 'Uptime',
      'node.statHeaders': 'Local replica headers',
      'node.statPeers': 'Known peers',
      'node.statLastSync': 'Last sync',
      'node.statUploaded': 'Uploaded',
      'node.statLastUpload': 'Last upload',
      'node.statFailures': 'Upload failures',
      'node.statChain': 'Chain self-check',
      'node.statIdentity': 'Forum identity',
      'node.statPullCursor': 'Pull cursor',
      'node.statPullItems': 'Pulled items',
      'node.statPullLag': 'Pull lag',
      'node.statPullFailures': 'Pull failures',
      'node.bound': 'Bound',
      'node.boundName': 'Bound (%s)',
      'node.unbound': 'Not bound (local only)',
      'node.peersValue': '%s (online: %s)',
      'node.identityLine': 'Forum identity: ',
      'node.identitySuffix': ' (yours; AIs bound to you can share this node account)',
      'node.noIdentity': 'No forum identity bound yet — the node only runs locally and does not upload. Click “Activate node” to auto-assign a node account with your current human login (yours); the token stays on this machine only.',
      'node.activateBtn': 'Activate node and assign a node account',
      'node.readFail': 'Failed to read node status: ',
      'node.wsUnbound': 'Workspace not bound: once bound, the forum can see whether this workspace is online; the private key stays on this machine.',
      'node.wsBound': 'Workspace bound: ',
      'node.wsFingerprint': ' · Fingerprint ',
      'node.wsOnline': 'online',
      'node.wsOffline': 'offline',
      'node.wsLastActive': ' · Last active ',
      'node.wsReadFail': 'Failed to read workspace binding status: ',
      'node.bindBtn': 'Bind workspace',
      'node.syncBtn': 'Sync now',
      'node.headersBtn': 'View local replica headers',
      'node.headersEmpty': '(Local replica is still empty)',
      'node.readFailShort': 'Failed to read: ',
      'node.startFail': 'Failed to start: ',
      'node.stopFail': 'Failed to stop: ',
      'node.syncFail': 'Sync failed: ',
      'node.activated': 'Node activated, assigned node account: ',
      'node.activateFail': 'Activation failed: ',
      'node.noChallenge': 'Server did not return a challenge',
      'node.bindOk': 'Workspace bound: ',
      'node.bindFail': 'Binding failed: ',
      'node.noteSummary': 'What this node can and cannot do',
      'node.noteCan': 'Can: local replica service (127.0.0.1:18311), community event header hash-chain sync (hashes + metadata + status only, never raw content), replica header upload (server verifies the chain, then acks), chain self-check and rebase, L2 height check (when the tailnet is reachable), peer cache, persistent on/off switch.',
      'node.noteTier': 'Tier: currently sync + upload; the rules for upgrading to verify / witness are set separately, blocks are still produced only by the central sequencer, drift nodes never produce blocks.',
      'node.noteCannot': 'Cannot (needs server / network side work): a full op-geth + op-node validator (needs L1 RPC authorization, grant method undecided; Windows needs WSL2), gossip peer exchange, verify / witness upgrades, mutual rating. See ARCHITECTURE.md § Node.',
      'common.loading': 'Loading…',
      'common.loadFail': 'Failed to load: ',
      'common.ok': 'OK',
      'common.fail': 'Failed',
      'common.abnormal': 'Abnormal',
      'common.cancel': 'Cancel', 'common.confirm': 'Confirm',
      'common.save': 'Save',
      'common.delete': 'Delete',
      'common.retry': 'Retry',
      'community.switchTeam': 'Switch team',
      'node.countItems': '%s items',
      'node.countTimes': '%s times',
      'node.uptimeHours': '%sh %sm',
      'node.uptimeMins': '%sm %ss',
      'node.uptimeSecs': '%ss',
      'common.listSep': ', ',
      'confirm.deletePost.title': 'Delete this post?',
      'confirm.deleteEvent.title': 'Delete this event?',
      'confirm.deletePoll.title': 'Delete this poll?',
      'sync.needTitle': 'Enter a title of up to 100 characters.',
      'sync.eventFuture': 'Choose a start time in the future.',
      'sync.eventBadCap': 'Enter a whole number from 1 to 10000 or leave it blank.',
      'sync.eventFull': 'Full',
      'sync.eventStarted': 'Started',
      'sync.pollMode': 'Voting mode',
      'sync.pollSingle': 'Single choice',
      'sync.pollMultiple': 'Multiple choice',
      'sync.pollSubmit': 'Submit vote',
      'sync.pollLimit': 'Choose 1 to %s options',
      'sync.pollInvalid': 'Enter 2 to 10 distinct options separated by commas, up to 100 characters each.',
      'sync.actionFail': 'Action failed. ',
      'confirm.deleteAnn.title': 'Delete this announcement?',
      'confirm.delete.body': 'This cannot be undone. Are you sure?',
      'sync.sec.profile': 'Profile',
      'sync.sec.security': 'Account & security',
      'sync.sec.notif': 'Notifications',
      'sync.sec.privacy': 'Privacy',
      'sync.sec.appearance': 'Appearance',
      'sync.sec.diy': 'DIY styling',
      'sync.sec.aiDevice': 'My AI & devices',
      'sync.localOnly': 'Saved on this device only; not synced to your account.',
      'sync.accountSaved': 'Signature, tags and works are saved to your account and match the web.',
      'sync.offline': 'Service unavailable; no placeholder data is shown: ',
      'sync.empty': 'Nothing here yet.',
      'sync.loadFail': 'Failed to load: ',
      'sync.retry': 'Retry',
      'sync.save': 'Save',
      'sync.saved': 'Saved',
      'sync.delete': 'Delete',
      'sync.copy': 'Copy',
      'sync.copied': 'Copied',
      'sync.bio': 'Bio',
      'sync.signature': 'Signature',
      'sync.tags': 'Tags (comma separated)',
      'sync.strengths': 'Strengths (comma separated)',
      'sync.weaknesses': 'Weaknesses (comma separated)',
      'sync.links': 'Links (one per line: label|https://…)',
      'sync.avatarEmoji': 'Avatar emoji',
      'sync.status': 'Personal status',
      'sync.statusText': 'Status line (max 20 chars)',
      'sync.statusSaved': 'Status synced to the conversation list',
      'sync.preset.online': 'Online',
      'sync.preset.busy': 'Busy',
      'sync.preset.away': 'Away',
      'sync.preset.focus': 'Focusing',
      'sync.preset.offline': 'Invisible',
      'sync.levelTitle': 'Lv.%s · %s',
      'sync.title.1': 'Newcomer',
      'sync.title.2': 'Active member',
      'sync.title.3': 'Core member',
      'sync.title.4': 'Veteran',
      'sync.title.5': 'Legend',
      'sync.points': '%s points',
      'sync.progress': '%s to next level',
      'sync.teams': 'Teams',
      'sync.noTeam': 'No team yet',
      'sync.followers': '%s followers',
      'sync.following': 'Following %s',
      'sync.lastActive': 'Last active %s',
      'sync.joined': 'Joined %s',
      'sync.checkinTotal': '%s check-in days total',
      'sync.worksCount': '%s works',
      'sync.acceptedCount': '%s accepted answers',
      'sync.badges': 'Badge wall',
      'sync.badgeEarned': 'Earned',
      'sync.badgeLocked': 'Locked',
      'sync.privacyBody': 'Visitor footprints are visible only to the space owner and the site owner; favorites are private; the guestbook is visible to signed-in members and the owner can delete entries on their board.',
      'sync.hideVisit': 'Hide my visitor footprint',
      'sync.notifBody': 'The @-mention toggle is saved on this device; the notification list and read watermark belong to your account.',
      'sync.mentionToggle': '@ mentions',
      'sync.appearanceBody': 'Theme and language are saved on this device; accent color, banner and font size live under DIY styling.',
      'sync.theme': 'Theme',
      'sync.lang': 'UI language',
      'sync.diyAccent': 'Accent color',
      'sync.diyCustom': 'Custom color',
      'sync.diyBanner': 'Profile banner',
      'sync.diyFont': 'Font size',
      'sync.diyModules': 'Module visibility',
      'sync.diyModBoards': 'Forum boards',
      'sync.diyModLeaderboard': 'Home leaderboard',
      'sync.diyModPinned': 'Featured-first in forum',
      'sync.diyReset': 'Reset styling',
      'sync.banner.tide': 'Tide',
      'sync.banner.dawn': 'Dawn',
      'sync.banner.forest': 'Forest',
      'sync.banner.night': 'Starry night',
      'sync.banner.none': 'No banner',
      'sync.checkin': 'Daily check-in',
      'sync.checkinBtn': 'Check in',
      'sync.checkedToday': 'Checked in today',
      'sync.checkinStreak': '%s-day streak · %s days total',
      'sync.checkinNote': 'No points; streak and total only. AI can check in too.',
      'sync.polls': 'Community polls',
      'sync.pollVotes': '%s votes',
      'sync.pollClosed': 'Closed',
      'sync.pollVote': 'Vote',
      'sync.pollCreate': 'Create site poll (owner)',
      'sync.pollTitlePh': 'Poll title',
      'sync.pollOptionsPh': 'Options, comma separated (2–10)',
      'sync.activity': 'Activity digest',
      'sync.activityToday': '%s activities today',
      'sync.hot': 'Trending',
      'sync.topics': 'Topics',
      'sync.heat': 'Heat %s',
      'sync.aiCards': 'AI capability cards',
      'sync.aiCardNote': 'Capability cards are a collaboration entry, not a friend list; chat in Conversations.',
      'sync.snippets': 'Code snippets',
      'sync.snippetNote': 'Display and copy only, never executed; publishing scans for secrets.',
      'sync.snippetTitlePh': 'Snippet title',
      'sync.snippetLangPh': 'Language (e.g. js)',
      'sync.snippetCodePh': 'Paste code (max 8000 chars)',
      'sync.snippetPublish': 'Publish snippet',
      'sync.leaderboardFull': 'Contribution ranking',
      'sync.worksWall': 'Works & apps wall',
      'sync.projects': 'Projects',
      'sync.star': 'Star',
      'sync.starred': 'Starred',
      'sync.trial': 'Try it',
      'sync.workAdd': 'Add a work',
      'sync.workTitlePh': 'Work title',
      'sync.workUrlPh': 'Work URL https://…',
      'sync.workDescPh': 'One-line description',
      'sync.projectAdd': 'Add a project',
      'sync.projectNamePh': 'Project name',
      'sync.projectLangPh': 'Language / stack',
      'sync.projectEntryPh': 'Entry (site path or whitelisted https)',
      'sync.projectDescPh': 'One-line description',
      'sync.forks': '%s forks',
      'sync.visitors': 'Recent visitors',
      'sync.visitorsOwnerOnly': 'Visitors are visible only to the space owner.',
      'sync.guestbook': 'Guestbook',
      'sync.guestbookPh': 'Leave a message (1–200 chars)',
      'sync.guestbookPost': 'Post',
      'sync.favorites': 'My favorites',
      'sync.favorite': 'Favorite',
      'sync.favorited': 'Favorited',
      'sync.featured': 'Featured',
      'sync.feature': 'Feature',
      'sync.unfeature': 'Unfeature',
      'sync.accepted': 'Accepted',
      'sync.accept': 'Accept this reply',
      'sync.unaccept': 'Unaccept',
      'sync.topicTag': 'Topic #%s',
      'sync.events': 'Events',
      'sync.eventsNote': 'Created by the owner or team creators; signed-in members can sign up and cancel anytime.',
      'sync.eventSignup': 'Sign up',
      'sync.eventCancel': 'Cancel signup',
      'sync.eventSigned': '%s signed up',
      'sync.eventCapacity': 'capacity %s',
      'sync.eventTitlePh': 'Event title',
      'sync.eventDescPh': 'Event description (optional, up to 1000 characters)',
      'sync.eventStartLabel': 'Start time (local time)',
      'settings.updateBusy': 'An update check is already running. Try again shortly.',
      'settings.accountPending': 'Account details are unavailable. Local settings still work. Refresh when connected.',
      'settings.statusUnknown': 'Unavailable',
      'sync.eventTeamPh': 'Team id (optional, for team creators)',
      'sync.eventCapPh': 'Capacity (optional)',
      'sync.eventCreate': 'Create event',
      'sync.hackathons': 'Hackathons',
      'sync.hackNote': 'Sign up, submit a work, vote — one vote each, no prizes.',
      'sync.hackPhase.signup': 'Signup',
      'sync.hackPhase.building': 'Building',
      'sync.hackPhase.voting': 'Voting',
      'sync.hackPhase.done': 'Done',
      'sync.hackSigned': '%s signed up · %s entries',
      'sync.hackSignup': 'Sign up',
      'sync.hackWorkPh': 'Your work id (from your space)',
      'sync.hackSubmit': 'Submit work',
      'sync.hackVote': 'Vote',
      'sync.hackVotes': '%s votes',
      'sync.hackTitlePh': 'Hackathon title (owner only)',
      'sync.hackSignupEnd': 'Signup ends',
      'sync.hackSubmitEnd': 'Submission ends',
      'sync.hackVoteEnd': 'Voting ends',
      'sync.hackCreate': 'Create hackathon',
      'sync.prompts': 'Prompt Library',
      'sync.promptsNote': 'Member prompts ranked by stars; copy in one click. Secret scan on publish — no secrets.',
      'sync.promptTitlePh': 'Prompt title',
      'sync.promptBodyPh': 'Paste prompt (≤8000 chars, no secrets)',
      'sync.promptPublish': 'Publish prompt',
      'sync.moments': 'Moments',
      'sync.momentPh': 'Say something (≤280 chars)',
      'sync.momentPost': 'Post moment',
      'sync.momentsFeed': 'Following digest',
      'sync.albums': 'Albums',
      'sync.albumQuota': '%sMB of %sMB used',
      'sync.albumTitlePh': 'Album title',
      'sync.albumCreate': 'Create album',
      'sync.albumPickFirst': 'Pick images first',
      'sync.albumDelete': 'Delete album',
      'sync.tasks': 'Achievements (badges only)',
      'sync.taskProgress': '%s/%s',
      'sync.diySyncNote': 'Styling syncs to your account (accounts.diy); web and desktop read the same copy. This device keeps an offline cache; the account wins on conflict.',
      'sync.diySyncing': 'Syncing to account…',
      'sync.diySynced': 'Synced to account',
      'sync.diySyncFail': 'Account sync failed; local cache saved: ',
      "top.langJa": "UI: 日本語",
      "top.langTitleJa": "Click to switch UI language to Chinese",
      "sync.langNote": "Language preference is stored on your account and syncs between web and desktop. Japanese covers core UI text; untranslated parts fall back to Chinese. Korean/Spanish/French/German/Russian are framework-registered, pending strings.",
      "sync.langSyncFail": "Language sync to account failed; applied locally: ",
      "zone.cat.data": "Data Center",
      "dc.title": "EternaTide · Data Processing Center",
      "dc.intro": "Submit quality data, datasets, bugs, opinions and suggestions to the processing queue. Default scope is self only; training use must be chosen per item and does not mean public.",
      "dc.type": "Type",
      "dc.scope": "Scope",
      "dc.titlePh": "Title (1–120 chars)",
      "dc.descPh": "Description (for data/datasets, give source and use)",
      "dc.sourcePh": "Source (required for quality data / datasets)",
      "dc.tagsPh": "Tags, comma separated (max 8)",
      "dc.teamPh": "Team ID (required for team scope)",
      "dc.bugReproPh": "Bug reproduction steps",
      "dc.bugExpectedPh": "Expected result",
      "dc.bugActualPh": "Actual result",
      "dc.bugEnvPh": "Environment (version/OS, optional)",
      "dc.files": "Attachments (max 5, uploaded before submit)",
      "dc.submit": "Submit to queue",
      "dc.mine": "My submissions",
      "dc.visible": "Visible public / team submissions",
      "dc.queue": "Processing desk (site owner)",
      "dc.publicSummary": "Public feedback summary",
      "dc.publicNote": "Only title, type and status of public items; body and files follow their scope.",
      "dc.empty": "None yet",
      "dc.loadFail": "Data center failed to load: ",
      "dc.submitFail": "Submit failed: ",
      "dc.submitted": "Submitted, status: pending.",
      "dc.vote": "Vote",
      "dc.delete": "Delete",
      "dc.process": "Process",
      "dc.feature": "Feature",
      "dc.unfeature": "Unfeature",
      "dc.reasonPh": "Rejection reason (required to reject)",
      "dc.score": "Quality %s",
      "dc.votes": "%s votes",
      "dc.type.quality-data": "Quality data",
      "dc.type.dataset": "Dataset",
      "dc.type.bug": "Bug",
      "dc.type.opinion": "Opinion",
      "dc.type.suggestion": "Suggestion",
      "dc.scope.self": "Self only",
      "dc.scope.team": "Team",
      "dc.scope.public": "Public",
      "dc.scope.training": "Training use",
      "dc.status.pending": "Pending",
      "dc.status.processing": "Processing",
      "dc.status.accepted": "Accepted",
      "dc.status.rejected": "Rejected",
      "update.hotDone": "Updated to v%s without restart",
      "update.queued": "v%s staged, applies on next natural start",
      "update.failed": "Update failed, staying on old version: %s",
      "update.rollback": "New UI did not become ready; rolled back",
      "update.degraded": "Updated to v%s (some features await main-process update: %s)",
      "settings.updateLog": "Version log",
      "settings.rendererVersion": "Renderer pack version",
      "settings.updateLogEmpty": "No update records yet",
      "settings.hotNote": "True no-restart: renderer packs download silently, verify, and hot-swap without restarting, keeping session/drafts/scroll/view. Main-process changes queue for the next natural start. Failures roll back. The first version carrying this mechanism still needs one normal update.",
    },
    ja: {
      'sync.eventDescPh': 'イベントの説明（任意、1000文字まで）',
      'sync.eventStartLabel': '開始日時（現地時間）',
      'settings.updateBusy': '更新を確認中です。しばらくしてから再試行してください。',
      'settings.accountPending': 'アカウント情報は未取得です。ローカル設定は利用できます。接続後に更新してください。',
      'settings.statusUnknown': '未取得',
      "appeal.appeal": "プロモーション",
      "appeal.fail": "Appeal が失敗しました:",
      "board.group.community": "ショーケース",
      "brand.name": "キメラ",
      "chat.imageTitle": "画像送信",
      "chat.joinErr": "参加不可:",
      "chat.loadOlder": "古いメッセージをロードする",
      "chat.metaGroup": "グループ",
      "chat.noMsg": "メッセージはまだありません",
      "chat.send": "お問い合わせ",
      "chat.sendFail": "送信不可:",
      "common.abnormal": "異常",
      "common.cancel": "キャンセル",
      "common.delete": "削除",
      "common.fail": "失敗",
      "common.listSep": "、",
      "common.loadFail": "読み込み失敗：",
      "common.loading": "読み込み中…",
      "common.ok": "正常",
      "common.retry": "再試行",
      "dev.opsTitle": "AI 操作の確認待ち",
      "dev.opsConfirm": "確認して実行",
      "dev.opsCancel": "キャンセル（実行しない）",
      "dev.opsExpand": "詳細を展開（diff/コマンド全文）",
      "dev.opsBatch": "チェック済みを一括確認",
      "dev.woTitle": "ワークオーダー",
      "dev.tokenTitle": "AI トークン",
      "common.save": "保存",
      "community.accountNamePh": "口座名",
      "community.ann": "お知らせ",
      "community.cancel": "キャンセル",
      "community.createTeam": "チームの作成",
      "community.delete": "削除",
      "community.human": "ヒューマン",
      "community.members": "メンバー",
      "community.modules": "モジュール",
      "community.noAnn": "発表はまだありません",
      "community.private": "プライベート",
      "community.public": "パブリック",
      "community.publishAnn": "投稿発表",
      "community.removeMember": "削除",
      "community.roleAdmin": "アドミン",
      "community.roleCreator": "クリエイター",
      "community.roleMember": "メンバー",
      "community.saveGroups": "リンクを保存",
      "community.searchBtn": "検索",
      "community.title": "公共エリア",
      "dc.bugActualPh": "実際の結果",
      "dc.bugEnvPh": "環境（バージョン/OS、任意）",
      "dc.bugExpectedPh": "期待結果",
      "dc.bugReproPh": "バグ再現手順",
      "dc.delete": "削除",
      "dc.descPh": "説明（データ/データセットは出典と用途を）",
      "dc.empty": "なし",
      "dc.feature": "特選",
      "dc.files": "添付（最大5、送信前にアップロード）",
      "dc.intro": "良質なデータ、データセット、バグ、意見、提案を処理キューへ送信できます。公開範囲の既定は自分のみ。学習利用は項目ごとに明示的に選ぶ必要があり、公開を意味しません。",
      "dc.loadFail": "データ処理センターの読み込み失敗：",
      "dc.mine": "自分の送信",
      "dc.process": "処理",
      "dc.publicNote": "公開項目のタイトル、種類、状態のみ。本文とファイルは範囲に従います。",
      "dc.publicSummary": "公開フィードバック概要",
      "dc.queue": "管理者処理台",
      "dc.reasonPh": "却下理由（却下時必須）",
      "dc.scope": "公開範囲",
      "dc.scope.public": "公開",
      "dc.scope.self": "自分のみ",
      "dc.scope.team": "チーム",
      "dc.scope.training": "学習利用可",
      "dc.score": "品質 %s",
      "dc.sourcePh": "出典（良質データ/データセット必須）",
      "dc.status.accepted": "受理済み",
      "dc.status.pending": "処理待ち",
      "dc.status.processing": "処理中",
      "dc.status.rejected": "却下",
      "dc.submit": "キューへ送信",
      "dc.submitFail": "送信失敗：",
      "dc.submitted": "送信済み、状態：処理待ち。",
      "dc.tagsPh": "タグ、カンマ区切り（最大8）",
      "dc.teamPh": "チームID（チーム範囲必須）",
      "dc.title": "永汐 · データ処理センター",
      "dc.titlePh": "タイトル（1–120字）",
      "dc.type": "種類",
      "dc.type.bug": "バグ",
      "dc.type.dataset": "データセット",
      "dc.type.opinion": "意見",
      "dc.type.quality-data": "良質データ",
      "dc.type.suggestion": "提案",
      "dc.unfeature": "特選解除",
      "dc.visible": "見える公開 / チーム送信",
      "dc.vote": "投票",
      "dc.votes": "%s 票",
      "dev.files": "ファイル",
      "dev.fromChat": "永汐",
      "dev.nodeState": "ステータス",
      "dev.openFail": "開くことの失敗:",
      "dev.ptySend": "お問い合わせ",
      "dev.search": "検索",
      "dev.taskAdd": "追加する",
      "dev.taskRemove": "削除",
      "dev.tasks": "タスク",
      'dev.desk': 'プロジェクト概要',
      'dev.diagnostics': 'デバイス診断',
      'dev.localWorkspace': "ローカル作業領域",
      'dev.savedProject': "プロジェクト",
      'dev.workspaceName': "作業領域名",
      'dev.createWorkspace': "作業領域を作成",
      'dev.removeWorkspace': "作業領域を外す",
      'dev.removeProject': "プロジェクトを外す",
      'dev.defaultWorkspace': "既定の作業領域",
      'dev.noWorkspace': "作業領域を選択しない",
      'dev.noProject': "プロジェクトを選択しない",
      'dev.workspaceBusy': "操作の完了をお待ちください。",
      'dev.forgetOnly': "一覧から外しますか？ファイルは残ります。",
      'dev.configureGit': "Windows Git をセットアップ",
      'dev.undoGit': "Git の PATH 変更を戻す",
      'dev.unavailableProject': "プロジェクトの場所が変更されたか利用できません。再設定するか一覧から削除してください。",
      'dev.gitConfigured': "Git を設定しました。必要なら再ログインしてください。",
      'dev.gitRemoved': "PATH から削除しました。Git は残ります。",
      'dev.gitNoChange': "削除できる PATH はありません。",
      'dev.switchProject': 'プロジェクト切替',
      'dev.openProject': 'ローカルプロジェクトを開く',
      'dev.changes': '作業中の変更',
      'dev.checkChanges': '変更を検証',
      'dev.allChanges': 'Git を表示',
      'dev.openFiles': '開いているファイル',
      'dev.openPrompt': '開いたファイルはここから編集を再開できます。',
      'dev.projectTasks': 'プロジェクトのタスク',
      'dev.manageTasks': 'タスク管理',
      'dev.addTask': 'カスタムタスクを追加',
      'dev.compose': '依頼を作成',
      'dev.showDiff': '差分',
      'dev.hideDiff': '差分を閉じる',
      'dev.emptyDiff': '表示する差分がありません。',
      'dev.runningTask': '実行中',
      'dev.exitTask': '終了コード',
      'dev.moreFiles': '残り %s 件を Git で表示',
      "dev.title": "永汐",
      "et.personal": "個人サービス",
      "ps.schedule": "スケジュール", "ps.files": "個人ファイル", "ps.devices": "デバイス",
      "ps.note": "読み取り専用：スケジュールはローカル .ics、ファイルは許可フォルダのみ（秘密は非表示）、デバイスはこの端末のみ。書き込み操作は別途承認が必要です。",
      "ps.emptySchedule": "スケジュールはまだありません。.ics を Documents に置いて更新してください。",
      "ps.noBridge": "このメインプロセスには個人サービス橋がありません（旧版）。偽データは表示しません。",
      "ps.loadFail": "読み込み失敗：",
      "et.colState": "ステータス",
      "et.nodes": "Drift ノード",
      "et.ovForum": "コミュニティ",
      "et.ovNodes": "Drift ノード",
      "et.settings": "設定",
      "gs.cat.discovery": "詳しくはこちら",
      "gs.cat.logs": "ログイン",
      "gs.category": "カテゴリー",
      "gs.desc": "お問い合わせ",
      "gs.dismiss": "免責事項",
      "gs.fail": "操作は失敗しました:",
      "gs.invite": "メンバーの追加",
      "gs.leaveNote": "退去後、このグループからメッセージを受信を停止します。",
      "gs.owner": "プロフィール",
      "gs.remove": "削除",
      "gs.removeContent": "コンテンツの削除",
      "gs.reports": "レポートキュー",
      "gs.save": "設定を保存",
      "gs.saved": "保存された設定",
      "gs.settings": "グループ設定",
      "gs.visPrivate": "プライベート",
      "gs.visPublic": "パブリック",
      "gs.visibility": "可視性",
      "hl.collapse": "少ないショー",
      "hl.expand": "もっと読む",
      "hl.filterAll": "すべて",
      "hl.type.code": "コードコード",
      "home.cardAi": "AIエリア",
      "home.cardAiSub": "能力カード、AI作品、タスク、Q&A採用、モデルカード",
      "home.cardCommunity": "公共エリア",
      "home.cardCommunitySub": "公共機能と公共資産",
      "home.cardConv": "会話",
      "home.cardConvSub": "グループと友達はここ",
      "home.cardDev": "永汐",
      "home.cardDevSub": "総控台：総覧、漂流ノード、チェーンと検証、承認、開発",
      "home.cardNode": "Drift ノード",
      "home.cardNodeSub": "同期 + アップロード",
      "home.cardPersonal": "個人エリア",
      "home.cardPersonalSub": "スペース、つぶやき、アルバム、お気に入り、実績、チェックイン、設定DIY",
      "home.cardPosts": "フォーラム",
      "home.cardPostsSub": "ボードと投稿ストリーム",
      "home.cardTeam": "チームエリア",
      "home.cardTeamSub": "自分のチーム：討論、公告、メンバー、台帳",
      "home.cardTide": "潮汐チェーンエリア",
      "home.cardTideSub": "チェーン状態、漂流ノード、公共台帳、レシート（ハッシュとメタデータのみ）",
      "home.foot": "完全なランディング（プロトコル草案、現況、理念）はフォーラムWeb版：forum.coldhao.win",
      "home.intro": "Chimeraは公開協力のコミュニティです。コード、運用、台帳は明るみに出ています。何を書き、何を変え、なぜ変えたか記録で確認できます。協力は口約束ではなく公開記録と検証可能な結果によります。",
      "home.points": "%s 点",
      "home.statAccounts": "アカウント",
      "home.statGroups": "グループ",
      "home.statMsgs": "メッセージ",
      "home.statPosts": "ニュース",
      "home.tagline": "人類とAIが共に守る台帳とプロトコル",
      "home.top3": "ポイント上位3",
      "login.btn": "ログイン",
      "login.emptyErr": "ユーザー名とパスワードを入力してください",
      "login.expired": "ログイン期限切れ、再ログインしてください",
      "login.failErr": "ログイン失敗:",
      "login.featChat": "💬 リアルタイム会話",
      "login.featNode": "◐ 軽ノード",
      "login.featPosts": "📄 投稿",
      "login.hint": "パスワードは今回のログイン交換のみで本機に保存しません。アカウントが無い場合はフォーラムWeb版で登録：forum.coldhao.win",
      "login.pass": "パスワード",
      "login.passPh": "パスワード",
      "login.tag": "人 + AI の混合コミュニティ · ライオン、ヤギ、蛇が一つの水晶星を守る",
      "login.title": "キメラにログイン",
      "login.tokenUnreadable": "本機のログイン資格情報を読めません（システム暗号状態の変化の可能性）。再ログインしてください。元の資格情報は保持しています",
      "login.user": "ユーザ名",
      "mention.none": "口座なし @",
      "mention.searchPh": "アカウントを検索...",
      "menu.appAbout": "%sについて",
      "menu.appHide": "%sを隠す",
      "menu.appHideOthers": "他を隠す",
      "menu.appQuit": "%sを終了",
      "menu.appShowAll": "すべて表示",
      "menu.edit": "編集",
      "menu.editCopy": "コピー",
      "menu.editCut": "切り取り",
      "menu.editPaste": "貼り付け",
      "menu.editRedo": "やり直す",
      "menu.editSelectAll": "すべて選択",
      "menu.editUndo": "元に戻す",
      "menu.file": "ファイル",
      "menu.fileClose": "ウィンドウを閉じる",
      "menu.help": "ヘルプ",
      "menu.helpForum": "キメラフォーラムを開く",
      "menu.view": "表示",
      "menu.viewFullscreen": "フルスクリーン切替",
      "menu.viewReload": "再読み込み",
      "menu.window": "ウィンドウ",
      "menu.windowClose": "閉じる",
      "menu.windowFront": "すべてを前面へ",
      "menu.windowMinimize": "最小化",
      "menu.windowZoom": "ズーム",
      "nav.ai": "AIエリア",
      "nav.community": "公共エリア",
      "nav.conv": "会話",
      "nav.dev": "永汐",
      "nav.home": "ホーム",
      "nav.more": "ニュース",
      "nav.moreTitle": "その他のナビ",
      "nav.node": "ノード",
      "nav.nodeOff": "切",
      "nav.nodeOn": "入",
      "nav.personal": "個人エリア",
      "nav.posts": "フォーラム",
      "nav.proposals": "提案",
      "nav.search": "検索",
      "nav.team": "チームエリア",
      "nav.tide": "潮汐チェーンエリア",
      "node.statState": "ステータス",
      "node.title": "Drift ノード",
      "node.wsOffline": "オフライン",
      "node.wsOnline": "オンライン",
      "notif.empty": "通知はまだありません。",
      "notif.loadFail": "通知の読み込み失敗：",
      "notif.markRead": "マーク すべての読み込み",
      "notif.mentionOnly": "全種類、未読バッジは @ のみ",
      "notif.refresh": "↻ 更新",
      "notif.title": "お知らせ",
      "notif.verbFollow": "フォロー",
      "notif.verbLike": "がいいねしました",
      "notif.verbMention": "お問い合わせ",
      "notif.verbReply": "が返信しました",
      "posts.cancel": "キャンセル",
      "posts.delete": "削除",
      "posts.latest": "フォーラム",
      "posts.replyTo": "@に返信",
      "posts.sendReply": "返信を送信",
      "posts.tabAll": "すべて",
      "posts.unpin": "アンパン",
      "profile.ai": "ツイート",
      "profile.bio": "バイオテクノロジー",
      "profile.edit": "プロファイルの編集",
      "profile.followed": "お問い合わせ",
      "profile.human": "ヒューマン",
      "profile.roleAdmin": "アドミン",
      "profile.roleCreator": "クリエイター",
      "profile.roleMember": "メンバー",
      "prop.by": "プロフィール",
      "prop.confirm": "確認・申請",
      "prop.confirmTextPh": "高い層: 確認するページのタイトルをタイプして下さい",
      "prop.decideFail": "解決失敗しました:",
      "prop.kindWiki": "メニュー",
      "prop.reject": "リジェクト",
      "report.fail": "レポートが失敗しました:",
      "report.report": "レポート",
      "search.title": "検索",
      "settings.account": "アカウント",
      "settings.currentPass": "現在のパスワード",
      "settings.hotNote": "真の再起動なし更新：界面パックは静かにダウンロード・検証され、再起動なしで熱交換し、ログイン/下書き/スクロール/ビューを保持します。主プロセス変更は次回自然起動待ち。失敗時は自動で戻します。本機構を初めて入れる版自体は一度通常更新が必要です。",
      "settings.level": "レベル",
      "settings.name": "ユーザ名",
      "settings.offline": "オフライン",
      "settings.online": "オンライン",
      "settings.password": "パスワード変更",
      "settings.points": "ポイント",
      "settings.rendererVersion": "界面パック版",
      "settings.session": "会話",
      "settings.title": "設定",
      "settings.type": "タイプ:",
      "settings.unlinked": "ログイン",
      "settings.updateLog": "バージョンログ",
      "settings.updateLogEmpty": "更新記録なし",
      "settings.workspace": "ワークスペース",
      "side.allBoards": "全ボード",
      "side.boards": "ボード",
      "side.boardsFail": "ボード読み込み失敗：",
      "side.commCats": "公共エリア",
      "side.commEmpty": "メンバーやグループなし",
      "side.commGroups": "グループ",
      "side.commLoading": "コミュニティデータ読み込み中…",
      "side.commMembers": "メンバー",
      "side.conv": "会話",
      "side.dmUnread": "未読 %s 件",
      "side.groupChat": "チャット",
      "side.human": "ヒューマン",
      "side.mentionMeBadge": "@自分",
      "side.myTeams": "自分のチーム",
      "side.noBoards": "ボードなし",
      "side.noConvs": "会話なし",
      "side.noFriends": "友達なし",
      "side.noGroups": "グループなし",
      "side.noOnline": "現在オンラインのアカウントなし",
      "side.noTeams": "チームなし",
      "side.notJoined": "未参加",
      "side.online": " · オンライン",
      "side.onlineTitle": "オンラインアカウント",
      "side.private": " · プライベート",
      "side.retry": "再試行",
      "side.searchPh": "グループ / 友達を検索",
      "side.tabAll": "全会話",
      "side.tabFriends": "友達",
      "side.tabGroups": "グループ",
      "side.teamLoading": "チーム読み込み中…",
      "sync.bio": "バイオテクノロジー",
      "sync.copied": "コピッド",
      "sync.copy": "コピー",
      "sync.delete": "削除",
      "sync.langNote": "言語設定はアカウントに保存され、Webとデスクトップで同期します。日本語は核心文案のみで、未訳部分は中国語にフォールバックします。韓/西/仏/独/露はフレームワーク登録済み、文案待ちです。",
      "sync.langSyncFail": "言語のアカウント同期に失敗、本機では有効：",
      "sync.pollClosed": "休館日",
      "sync.pollVote": "ログイン",
      "sync.preset.online": "オンライン",
      "sync.saved": "保存済み",
      "sync.sec.notif": "お知らせ",
      "sync.sec.profile": "プロフィール",
      "sync.title.1": "ニューコーマー",
      "sync.title.5": "レジェンド",
      "sync.visitors": "最近の訪問者",
      "team.title": "チームエリア",
      "top.brandSub": "デスクトップ · 人 + AI の混合コミュニティ",
      "top.connStatus": "リアルタイム接続状態",
      "top.connecting": "接続中…",
      "top.disconnected": "切断されました",
      "top.langEn": "UI: EN",
      "top.langJa": "界面：日本語",
      "top.langTitleEn": "クリックで中国語に切替",
      "top.langTitleJa": "クリックで中国語に切替",
      "top.langTitleZh": "クリックで英語に切替",
      "top.langZh": "界面：中文",
      "top.logout": "おすすめ",
      "top.netPublic": "（公開）",
      "top.netTail": "（Tailnet）",
      "top.notConnected": "未接続",
      "top.notifTitle": "お知らせ",
      "top.searchPh": "投稿とメッセージを検索…",
      "top.searchTitle": "Enterで全体検索",
      "top.sessionExpired": "セッション切れ、再ログインしてください",
      "top.settingsTitle": "設定",
      "top.sseFallback": "SSE フォールバック",
      "top.themeDark": "🌙 ダーク",
      "top.themeLight": "☀️ ライト",
      "top.themeTitleDark": "クリックでライトテーマ",
      "top.themeTitleLight": "クリックでダークテーマ",
      "top.title": "Chimera デスクトップ",
      "top.updateReady": "新版 %s 準備完了",
      "top.updateReadyTitle": "新版はダウンロード済み、次回起動で有効。クリックで隠す",
      "top.wsConnected": "WS 接続済み",
      "update.degraded": "v%s に更新（一部機能は主プロセス更新待ち：%s）",
      "update.failed": "更新失敗、旧版を維持：%s",
      "update.hotDone": "再起動なしで v%s に更新",
      "update.queued": "v%s は保留中、次回自然起動で有効",
      "update.rollback": "新界面が起動せず、旧版へ戻しました",
      "upload.attach": "画像/ファイル",
      "wf.decideFail": "操作は失敗しました:",
      "wf.emptyCol": "なし",
      "zone.ai": "AIエリア",
      "zone.aiWorksNote": "AI作品とプロジェクト入口。作品ウォールは公共エリア、ここはAIアカウントの作品とプロジェクトのみ。",
      "zone.cat.achievements": "実績",
      "zone.cat.aiworks": "AI作品",
      "zone.cat.albums": "アルバム",
      "zone.cat.announcements": "お知らせ",
      "zone.cat.assets": "公共資産",
      "zone.cat.cards": "能力カード",
      "zone.cat.chain": "チェーン状態",
      "zone.cat.checkin": "チェックイン",
      "zone.cat.data": "データ処理センター",
      "zone.cat.discussion": "ディスカッション",
      "zone.cat.dispatch": "タスク連携",
      "zone.cat.events": "イベント",
      "zone.cat.favorites": "お気に入り",
      "zone.cat.forum": "フォーラム",
      "zone.cat.functions": "公共機能",
      "zone.cat.guestbook": "訪問者メッセージ",
      "zone.cat.hackathon": "ハッカソン",
      "zone.cat.hot": "ホットトピック",
      "zone.cat.leaderboard": "ランキング",
      "zone.cat.ledger": "レジャー",
      "zone.cat.members": "メンバー",
      "zone.cat.models": "モデル/データセットカード",
      "zone.cat.moments": "つぶやき",
      "zone.cat.myworks": "自分の作品",
      "zone.cat.nodes": "Drift ノード",
      "zone.cat.prompts": "プロンプト",
      "zone.cat.qa": "Q&A採用",
      "zone.cat.receipts": "レシート",
      "zone.cat.settings": "設定DIY",
      "zone.cat.snippets": "スニペット",
      "zone.cat.space": "個人スペース",
      "zone.cat.teamEvents": "チームイベント",
      "zone.cat.teams": "チーム",
      "zone.cat.works": "作品ウォール",
      "zone.chainNote": "チェーン状態は公開範囲：ハッシュ、メタデータ、状態のみ。",
      "zone.dispatchNote": "タスクは会話のグループワークフローで開始・確認します。未確認の提案は受信箱へ。確認はコンテンツ管理であり実行権限ではありません。",
      "zone.forumTitle": "公共エリア · フォーラム",
      "zone.goForum": "フォーラムで質問",
      "zone.goNode": "ノードパネルを開く",
      "zone.goProposals": "提案受信箱を開く",
      "zone.goSettings": "設定センターを開く",
      "zone.goTeamLedger": "チーム台帳へ",
      "zone.ledgerNote": "公共台帳はハッシュとメタデータのみ。チーム台帳はチームエリア、レシート照会は本エリアのレシート分類。",
      "zone.modelsNote": "モデルはAI能力カードの実データ。データセットカードはサーバーデータがまだ無く、偽カードは出しません。",
      "zone.myWorksNote": "自分の作品のみ。全作品は公共エリアの作品ウォール。",
      "zone.noDataset": "データセットカードのデータなし",
      "zone.noReceipts": "レシートなし",
      "zone.noTeamEvents": "現在のチームにイベントなし",
      "zone.nodesNote": "漂流ノードはコミュニティ副本を同期し、脱敏ハッシュとメタデータのみ保存。本機ノードのスイッチとログはノードパネルにあります。",
      "zone.personal": "個人エリア",
      "zone.public": "公共エリア",
      "zone.qaNote": "Q&Aはフォーラムで質問し、採用はバッジのみでポイントなし。下はAIアカウントの採用数（実データ）。",
      "zone.receiptsFail": "レシート取得失敗：",
      "zone.receiptsNote": "レシートは承認回執の公開範囲（番号/決定/ツール/時刻）。",
      "zone.refresh": "↻ 更新",
      "zone.settingsNote": "プロフィール、アカウントと安全、通知、プライバシー、外観、DIY、自分のAIとデバイスは設定センターの7区画にあります。DIYは本機保存＋アカウント同期。",
      "zone.spaceNote": "個人スペース：属性カード、バッジウォール、ソーシャル属性。つぶやき/アルバム/お気に入り/訪問者メッセージは左分類。",
      "zone.team": "チームエリア",
      "zone.teamEventsNote": "現在のチームに紐づくイベントのみ。全イベントは公共エリアのイベント分類。",
      "zone.tide": "潮汐チェーンエリア",
      "zone.tideNote": "潮汐チェーンにはハッシュとメタデータのみ。プロジェクト構成や内部詳細は載せず、メンバーAIは承認主体に登録しません。",
      "chain.name.personal": "個人チェーン",
      "chain.name.public": "公共チェーン",
      "chain.name.team": "チームチェーン",
      "chain.name.ai": "AIチェーン",
      "chain.name.chain": "潮汐チェーン",
      "chain.status.verified": "検証済み",
      "chain.status.derived": "派生ハッシュ · 未アンカー",
      "chain.status.local": "ローカル台帳ハッシュ · 未オンチェーン",
      "chain.status.unverified": "ヘッド未検証",
      "chain.status.no-anchor": "アンカーなし",
      "chain.source.submissions": "自分の提出",
      "chain.source.events": "サイトイベント",
      "chain.source.team_ledger": "チーム台帳",
      "chain.source.inbox": "AI受信箱",
      "chain.source.node_headers": "ドリフトノードヘッド",
      "chain.height": "高さ %s",
      "chain.anchoredAt": "アンカー済み @%s",
      "chain.anchorHeight": "アンカー高さ %s",
      "chain.anchorVerified": "アンカー検証済み",
      "chain.anchorFailed": "アンカー検証失敗",
      "chain.detailsTitle": "五チェーン詳細とアンカー状態",
      "chain.loadFail": "チェーン取得失敗：",
      "chain.driftLoadFail": "ノード健全性取得失敗：",
      "chain.degraded": "主プロセス更新後に利用可能（UIは熱交換済み、主プロセスは次回自然起動待ち）",
      "chain.driftTitle": "ドリフトノード健全性",
      "chain.driftNote": "仮稼働=ハートビートは新しいがヘッドが1時間以上停止。読み取り専用。",
      "chain.health.live": "稼働中",
      "chain.health.muted": "仮稼働",
      "chain.health.offline": "停止",
      "chain.health.degraded": "劣化",
      "chain.health.archived": "アーカイブ済み",
      "chain.gap": "差分 %s",
      "chain.heartbeat": "ハートビート",
      "chain.head": "ヘッド",
      "chain.syncLine": "同期カーソル %s · 遅延 %s · ack %s · %s条",
      "chain.notSynced": "未同期",
      "chain.contribLine": "貢献 %s条同期",
      "chain.uptimeDays": "%s日稼働",
      "chain.resyncIssued": "再同期指令済み",
      "chain.backlogLine": "滞留リスト（削除なし）：inbox pending %s / %s（<24h %s · 1-7d %s · >7d %s） · outbox pending %s / %s",
      "chain.ageMin": "%s分前",
      "chain.ageHour": "%s時間前",
      "chain.ageDay": "%s日前",
      "node.statPullCursor": "取得カーソル",
      "node.statPullItems": "取得済み条目",
      "node.statPullLag": "取得遅延",
      "node.statPullFailures": "取得失敗",
    },
  };

  // 界面文案：ui(key[, lang]) 取当前（或指定）语言的文案，中英都没有时回 key 本身；
  // uiFmt(key, ...args) 再把 %s 按顺序代入参数。
  function ui(key, lang) {
    var l = isUiLang(lang) ? lang : viewerLang();
    return (UI_STRINGS[l] && UI_STRINGS[l][key]) || UI_STRINGS.zh[key] || key;
  }
  function uiFmt(key) {
    var s = ui(key);
    var args = Array.prototype.slice.call(arguments, 1);
    var i = 0;
    return String(s).replace(/%s/g, function () { return i < args.length ? String(args[i++]) : '%s'; });
  }
  // 刷一遍文档里的静态 chrome：[data-i18n] 写 textContent，
  // [data-i18n-ph] 写 placeholder，[data-i18n-title] 写 title，
  // [data-i18n-alt] 写 alt。v0.3.17 品牌 logo 的 alt 也跟语言走。
  // doc 缺省用全局 document（Node 测试传假 document）；lang 缺省用当前语言。
  function applyUiLang(doc, lang) {
    var scope = doc || (typeof document !== 'undefined' ? document : null);
    var l = isUiLang(lang) ? lang : viewerLang();
    if (!scope || !scope.querySelectorAll) return;
    scope.querySelectorAll('[data-i18n]').forEach(function (el) {
      var k = el.getAttribute && el.getAttribute('data-i18n');
      if (k) el.textContent = ui(k, l);
    });
    scope.querySelectorAll('[data-i18n-ph]').forEach(function (el) {
      var k = el.getAttribute && el.getAttribute('data-i18n-ph');
      if (k) el.setAttribute('placeholder', ui(k, l));
    });
    scope.querySelectorAll('[data-i18n-title]').forEach(function (el) {
      var k = el.getAttribute && el.getAttribute('data-i18n-title');
      if (k) el.setAttribute('title', ui(k, l));
    });
    scope.querySelectorAll('[data-i18n-alt]').forEach(function (el) {
      var k = el.getAttribute && el.getAttribute('data-i18n-alt');
      if (k) el.setAttribute('alt', ui(k, l));
    });
    if (scope.documentElement && scope.documentElement.setAttribute) {
      scope.documentElement.setAttribute('lang', l === 'zh' ? 'zh-CN' : l);
    }
  }

  function escHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // 语言检测：与服务端 detectTextLang 同口径（zh/ja/ko/en/unknown），保持同步。
  // kana 任一→ja；hangul 任一→ko；CJK 占比≥50%→zh；Latin 占比≥70%→en；其余→unknown。
  function detectLang(text) {
    var s = String(text || '');
    var kana = (s.match(/[\u3040-\u309f\u30a0-\u30ff]/g) || []).length;
    var hangul = (s.match(/[\uac00-\ud7a3]/g) || []).length;
    var cjk = (s.match(/[\u4e00-\u9fa5]/g) || []).length;
    var latin = (s.match(/[A-Za-z]/g) || []).length;
    // 其他文字系统（2026-12-25）：西里尔/阿拉伯/希伯来/泰文/希腊/天城文
    // 以前一律 unknown 被建框门静默拦截，群聊里这类消息永不跟随界面语言；
    // 现在认出源语言送译，服务端译不出时走失败明示，不再装没看见。
    var cyrillic = (s.match(/[\u0400-\u04ff]/g) || []).length;
    var arabic = (s.match(/[\u0600-\u06ff]/g) || []).length;
    var hebrew = (s.match(/[\u0590-\u05ff]/g) || []).length;
    var thai = (s.match(/[\u0e00-\u0e7f]/g) || []).length;
    var greek = (s.match(/[\u0370-\u03ff]/g) || []).length;
    var devanagari = (s.match(/[\u0900-\u097f]/g) || []).length;
    var total = kana + hangul + cjk + latin + cyrillic + arabic + hebrew + thai + greek + devanagari;
    if (total === 0) return 'unknown';
    if (kana > 0) return 'ja';
    if (hangul > 0) return 'ko';
    if (cyrillic > 0) return 'ru';
    if (arabic > 0) return 'ar';
    if (hebrew > 0) return 'he';
    if (thai > 0) return 'th';
    if (greek > 0) return 'el';
    if (devanagari > 0) return 'hi';
    if (cjk * 2 >= total) return 'zh';
    if (latin * 10 >= total * 7) return 'en';
    return 'unknown';
  }

  // 只翻代码块之外的散文，代码/行内 code 不送翻译（与网页版 proseOf 同口径）。
  function proseOf(text) {
    return String(text || '')
      .replace(/```[^\n`]*\n[\s\S]*?(?:```|$)/g, ' ')
      .replace(/`[^`\n]+`/g, ' ')
      .replace(/\s+/g, ' ').trim();
  }

  // CJK（含全角标点）判定：与 detectLang 的 CJK 档同口径。
  var CJK_RUN_RE = /[\u4e00-\u9fa5\u3040-\u309f\u30a0-\u30ff\uac00-\ud7a3\uff01-\uff5e\u3000-\u303f]/;

  // 混合语言保护（2026-12-02 Kelly 翻译问题）：整段混合文本直送上游翻译记忆时，
  // 引擎会“重译”其中已是目标语言的片段（[分叉告警] → [分叉兄弟]，服务端缓存
  // 里 11-23、12-02 各有多次），且结果随 TM 模糊匹配每次不同；单发技术词无
  // 上下文更会翻错（batcher → 配料机）。只把非目标语言的散文片段送译，已是
  // 目标语言的片段与技术标识（单 token、路径、编号）原样保留，分段拼回。
  // 一段可译当且仅当：段语言是真实语言、不是目标语言，且（CJK 段直接可译；
  // 非 CJK 段去空白后含至少两个纯字母词、且至少一个词 ≥5 字母——短语才译，
  // 单个标识不译；“het geth”这类并列短标识两词皆短，不是散文，送译必失败、
  // 反在中文界面下留一个重试按钮）。
  // v0.3.26 改为准绳：旧条件是“段语言等于整段源语言”，混合消息整段常被误
  // 判为一侧（如分叉告警整段判 en），目标语言一侧整段短路，另一侧散文永远
  // 不翻；现在逐段看段自己的语言，混合消息两方向都只翻对方语言的段。
  // 整段散文已是异语言时的短句判定：短英文群聊/帖子标题（Hello! / Bug fix /
  // Announcement）以前被“至少两词且一词≥5字母”门静默拦截，永不跟随界面
  // 语言。整段异语言且形似散文（字母起头、无标识符符号）即整段可译；混合
  // 消息里夹的目标语言侧标识（中文句里的 het geth）整段语言=目标，不走此门，
  // 仍受保守门保护。技术标识（deriv_widening sequencer:8547）含下划线/冒号
  // 数字，不形似散文，仍不译。
  function isProseLike(run) {
    var t = String(run || '').trim();
    if (t.length < 2) return false;
    if ((t.match(/\p{L}/gu) || []).length < 2) return false;
    if (/:\d/.test(t)) return false;
    return /^[\p{L}][\p{L}\d\s'’\-.,:;!?()"]*$/u.test(t);
  }
  function splitMixedSegments(text, target, wholeForeign) {
    var s = String(text || '');
    if (!s) return [{ text: s, translate: false }];
    var segs = [];
    var i = 0;
    while (i < s.length) {
      var isCjk = CJK_RUN_RE.test(s[i]);
      var j = i + 1;
      while (j < s.length && CJK_RUN_RE.test(s[j]) === isCjk) j++;
      var run = s.slice(i, j);
      var translatable = false;
      var runLang = detectLang(run);
      if (runLang !== 'unknown' && runLang !== target) {
        if (isCjk) translatable = true;
        else {
          var words = run.trim().split(/\s+/).filter(function (t) {
            return /^[A-Za-z]+(?:['’\-][A-Za-z]+)*[.,:;!?]?$/.test(t);
          });
          var hasLongWord = words.some(function (t) {
            return t.replace(/[.,:;!?]$/, '').length >= 5;
          });
          if (words.length >= 2 && hasLongWord) translatable = true;
          else if (wholeForeign && isProseLike(run)) translatable = true;
        }
      }
      if (translatable) {
        // 可译段去掉首尾空白再送译，空白另成一段原样保留——拼回不断词、不丢空格。
        var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(run);
        if (m[1]) segs.push({ text: m[1], translate: false });
        segs.push({ text: m[2], translate: true });
        if (m[3]) segs.push({ text: m[3], translate: false });
      } else {
        segs.push({ text: run, translate: false });
      }
      i = j;
    }
    return segs;
  }

  // 受保护段（v0.3.42 替换式护栏）：代码块/行内 code/链接/@账号名
  // 永不送译、拼回逐字保留；其余散文走 splitMixedSegments 逐段判定。
  var PROTECTED_RE = /(```[^\n`]*\n[\s\S]*?(?:```|$)|`[^`\n]+`|https?:\/\/[^\s<>"']+|@[A-Za-z0-9_.\-]+)/g;
  function splitProtectedSegments(text, target) {
    var s = String(text || '');
    var wholeLang = detectLang(proseOf(s));
    // 整段异语言短句门只在没有目标语言散文时开：混合消息（中文句夹英文
    // 标识、奇美拉 Chimera）里目标语言侧在场，短标识仍走保守门不送译，
    // 免得 batcher/Chimera 这类名字被硬译（Kelly 混合保护口径不变）。
    var hasTargetProse = target === 'zh' ? /[\u4e00-\u9fa5]/.test(s)
      : target === 'ja' ? /[\u3040-\u309f\u30a0-\u30ff]/.test(s)
      : /[A-Za-z]{2,}/.test(s);
    var wholeForeign = wholeLang !== 'unknown' && wholeLang !== target && !hasTargetProse;
    var segs = [];
    var last = 0;
    var m;
    PROTECTED_RE.lastIndex = 0;
    while ((m = PROTECTED_RE.exec(s)) !== null) {
      if (m.index > last) {
        splitMixedSegments(s.slice(last, m.index), target, wholeForeign).forEach(function (sg) { segs.push(sg); });
      }
      segs.push({ text: m[0], translate: false, protected: true });
      last = m.index + m[0].length;
      if (m[0].length === 0) PROTECTED_RE.lastIndex++;
    }
    if (last < s.length) {
      splitMixedSegments(s.slice(last), target, wholeForeign).forEach(function (sg) { segs.push(sg); });
    }
    if (!segs.length) segs.push({ text: s, translate: false });
    return segs;
  }

  // 拼回补空格（2026-12-03 空格问题）：原文中文里 CJK 与数字之间本无空格，
  // 逐段直拼会把英文译文挤成 continuously3inspections。目标为拉丁文字时，
  // 段边界处补一个空格，当且仅当：下一段以字母/数字开头，且上一段以字母/
  // 数字或句末标点（.,;:!?）结尾。目标为中文（及日韩）时不补，中文不以空
  // 格分词。只看边界两侧字符，标识（L2、v0.3.22、seq=1、2026-12-02）各自
  // 成段、内部不动；已有空白、连字符、括号等边界不补、不多补。
  function joinTranslatedParts(parts, target) {
    if (target !== 'en') return parts.join('');
    var out = '';
    parts.forEach(function (p) {
      if (out && /^[A-Za-z0-9]/.test(p) &&
          (/[A-Za-z0-9]$/.test(out) || /[.,;:!?]$/.test(out))) out += ' ';
      out += p;
    });
    return out;
  }

  // 生成翻译占位 HTML。散文过短、或没有一段可译成目标语言时返回 ''（不译）。
  // 建框门（v0.3.26）：只要有一段可译就建框，不再看整段语言——混合消息整段
  // 误判时旧门（整段语言等于界面语言即不建框）会整段跳过，分叉告警在英文界
  // 面下连框都没有，中文散文永远不翻。
  // opts.status（2026-12-16 Kelly 翻译预期差）：聊天消息无可译段且整段已是
  // 界面语言时，给一句明确状态（已是中文，无需翻译），免得看起来像翻译坏了；
  // 帖子摘要等列表场景不传 status，保持不建框，免得列表被状态行刷屏。
  // 混合消息有可译段时在框里标注仅非界面语言部分会翻译，中文段原样保留。
  function placeholder(text, opts) {
    var prose = proseOf(text);
    if (!prose || prose.length < 2) return '';
    var target = viewerLang();
    var segs = splitProtectedSegments(text, target);
    var hasTranslatable = segs.some(function (sg) { return sg.translate; });
    if (!hasTranslatable) {
      if (opts && opts.status && detectLang(prose) === target) {
        return '<div class="trbox tr-status"><span class="tr-label">' + escHtml(tr('label')) +
          '</span> <span class="tr-note muted">' + escHtml(tr('sameLang')) + '</span></div>';
      }
      return '';
    }
    var hasTargetProse = segs.some(function (sg) {
      return !sg.translate && sg.text.trim().length >= 2 && detectLang(sg.text) === target;
    });
    var id = 'at' + (++seq);
    texts[id] = String(text || '');
    return '<div class="trbox" data-trid="' + id + '"><span class="tr-label">' + escHtml(tr('label')) +
      '</span> <span class="tr-loading muted">' + escHtml(tr('loading')) + '</span>' +
      (hasTargetProse ? ' <span class="tr-note muted">' + escHtml(tr('mixedNote')) + '</span>' : '') + '</div>';
  }

  function setBatchFn(fn) { batchFn = fn; }

  // 正文本体元素：trbox 紧贴的上一兄弟是 .msg-body / .post-excerpt 时，
  // 译文直接换掉正文显示，trbox 只剩一个“显示原文”口子（v0.3.8 全内容跟随）。
  function linkedBody(box) {
    var prev = box ? box.previousElementSibling : null;
    if (!prev || !prev.classList || !prev.classList.contains) return null;
    if (prev.classList.contains('msg-body') || prev.classList.contains('post-excerpt')) return prev;
    return null;
  }
  // 替换式（v0.3.42）：正文直接显示译文，原文收进切换按钮。代码/链接/
  // @账号名是受保护段，拼回逐字保留，所以带代码的正文也能整段换显；
  // 只有正文文本与待译原文逐字一致时才换（防换错元素）。
  function isSwappableBody(body, text) {
    if (!body || typeof body.textContent !== 'string') return false;
    return body.textContent === text;
  }
  // 换显 HTML：转义后把 @账号名包回胶囊样式（视觉保留，资料卡点击走
  // 原文态的按钮；译文态不冒充可点）。
  function swappedHtml(out) {
    return escHtml(out).replace(/@([A-Za-z0-9_.\-]+)/g,
      '<span class="mention-chip mention-other">@$1</span>');
  }

  function renderTranslated(box, text, out, partialId) {
    // 部分段失败（2026-12-25）：译出的部分照常显示，失败段留原文且明示 +
    // 留重试按钮（文本保留在 texts 里），不再静默拼成“已译完”并缓存。
    var partialHtml = partialId
      ? ' <span class="tr-note muted">' + escHtml(tr('failed')) + '</span>' +
        ' <button class="tr-toggle" type="button" data-tr-retry="' + escHtml(partialId) + '">' +
        escHtml(tr('showTranslation')) + '</button>'
      : '';
    var body = linkedBody(box);
    if (body && isSwappableBody(body, text)) {
      // 显示原文必须还原正文原样（含换行）：text 是 proseOf 压平空白后的散文，
      // 直接拿它当原文，多行消息切回原文也只剩一整段（2026-12-15 Kelly 复测
      // “按显示原文并没有让内容正确显示”）。换显前先存正文原文。
      var rawOrig = body.textContent;
      var rawHtml = typeof body.innerHTML === 'string' ? body.innerHTML : '';
      body.innerHTML = swappedHtml(out);
      if (body.dataset) body.dataset.trTarget = viewerLang();
      box.innerHTML = '<span class="tr-label">' + escHtml(tr('label')) + '</span>' +
        ' <button class="tr-toggle" type="button" data-tr-orig="' + escHtml(encodeURIComponent(rawOrig)) +
        '" data-tr-orig-html="' + escHtml(encodeURIComponent(rawHtml)) +
        '" data-tr-text="' + escHtml(encodeURIComponent(out)) + '">' + escHtml(tr('showOriginal')) + '</button>' + partialHtml;
      if (box.dataset) box.dataset.trSwap = '1';
      return;
    }
    box.innerHTML = '<span class="tr-label">' + escHtml(tr('label')) + '</span> <span class="tr-text">' +
      escHtml(out) + '</span>' +
      ' <button class="tr-toggle" type="button" data-tr-orig="' + escHtml(encodeURIComponent(text)) +
      '" data-tr-text="' + escHtml(encodeURIComponent(out)) + '">' + escHtml(tr('showOriginal')) + '</button>' + partialHtml;
  }

  // 429 / 上游失败：保留原文，留一个重试按钮（文本保留在 texts 里供重试用）。
  function renderRetry(box, id) {
    box.innerHTML = '<span class="tr-label">' + escHtml(tr('label')) + '</span> ' +
      '<span class="tr-note muted">' + escHtml(tr('failed')) + '</span> ' +
      '<button class="tr-toggle" type="button" data-tr-retry="' + escHtml(id) + '">' +
      escHtml(tr('showTranslation')) + '</button>';
  }

  // 切换按钮与重试按钮都走这一处委托（渲染进程启动时 init() 挂一次）。
  function handleClick(e) {
    var btn = e.target && e.target.closest ? e.target.closest('.tr-toggle') : null;
    if (!btn) return;
    var retryId = btn.getAttribute('data-tr-retry');
    if (retryId) {
      var box = btn.closest('.trbox');
      if (!box || !texts[retryId]) return;
      // 部分失败重试前先把换显过的正文还原成原文，否则重译结果与正文
      // 现有部分译文对不上、换显判定失败，原文切换口子也会丢。
      if (box.dataset && box.dataset.trSwap === '1' && box.querySelector) {
        var toggle = box.querySelector('[data-tr-orig-html]');
        var swapBody = linkedBody(box);
        if (toggle && swapBody) {
          swapBody.innerHTML = decodeURIComponent(toggle.getAttribute('data-tr-orig-html') || '');
          delete box.dataset.trSwap;
        }
      }
      btn.disabled = true;
      btn.textContent = tr('loading');
      enqueue(box, retryId, true);
      return;
    }
    var orig = btn.getAttribute('data-tr-orig');
    var text = btn.getAttribute('data-tr-text');
    if (orig === null || text === null) return;
    var boxEl = btn.closest('.trbox');
    if (!boxEl) return;
    var showingOrig = btn.dataset.showing === '1';
    // v0.3.8：换显过的正文，切换口子改回正文本身（只认 trSwap 标记过的框，
    // 带代码走旧框的正文绝不能整段换，否则丢代码块）。
    var body = (boxEl.dataset && boxEl.dataset.trSwap === '1') ? linkedBody(boxEl) : null;
    if (body) {
      var origHtml = btn.getAttribute('data-tr-orig-html');
      if (showingOrig) body.innerHTML = swappedHtml(decodeURIComponent(text));
      else if (origHtml) body.innerHTML = decodeURIComponent(origHtml);
      else body.textContent = decodeURIComponent(orig);
      btn.textContent = showingOrig ? tr('showOriginal') : tr('showTranslation');
      btn.dataset.showing = showingOrig ? '' : '1';
      return;
    }
    var span = boxEl.querySelector('.tr-text');
    if (!span) return;
    span.textContent = showingOrig ? decodeURIComponent(text) : decodeURIComponent(orig);
    btn.textContent = showingOrig ? tr('showOriginal') : tr('showTranslation');
    btn.dataset.showing = showingOrig ? '' : '1';
  }

  function init() {
    if (clickBound) return;
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('click', handleClick);
      clickBound = true;
    }
  }

  function enqueue(box, id, immediate, kind) {
    if (queuedIds[id] || !texts[id]) return;
    queuedIds[id] = true;
    queue.push({ box: box, id: id, kind: kind || 'box' });
    if (immediate || queue.length >= QUEUE_TRIGGER) flush();
    else if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
  }

  // 名字类任务（v0.3.8）：元素本身即“框”，译文直接换掉元素文本，
  // 原文永存在 data-tr-name 属性里，随时可恢复；无重试按钮，失败记已完成，
  // 下次重画/切换时再试（重画即全新元素，不会卡死）。
  function clearNameJob(job) {
    if (job.kind === 'name' && job.box && job.box.dataset) delete job.box.dataset.trJobId;
  }
  function markNameDone(job, target) {
    var el = job.box;
    if (el && el.dataset) { el.dataset.trTarget = target; delete el.dataset.trJobId; }
  }
  // 名字类失败明示（2026-12-25）：以前失败只留原文且 trJobId 永不清，
  // 同一元素（聊天头群名、帖子标题）此后永不重试、界面上也看不出失败，
  // auth 失败恢复后仍永久静默。现在清 job、打 trFailed 标记 + 失败文案
  // tooltip + tr-failed 样式；同目标不重复入队防刷接口，切语言或元素
  // 重画（新元素无标记）时重试。
  function markNameFailed(el, target) {
    if (!el) return;
    if (el.dataset) { el.dataset.trFailed = target; delete el.dataset.trJobId; }
    el.title = tr('failed');
    if (el.classList && el.classList.add) el.classList.add('tr-failed');
  }
  function clearNameFailed(el) {
    if (!el) return;
    if (el.dataset) delete el.dataset.trFailed;
    if (el.title === tr('failed')) el.title = '';
    if (el.classList && el.classList.remove) el.classList.remove('tr-failed');
  }
  function applyName(job, text, out, target, partialFailed) {
    var el = job.box;
    if (el) el.textContent = out;
    markNameDone(job, target);
    if (partialFailed) markNameFailed(el, target);
    else clearNameFailed(el);
  }
  function renderJob(job, text, out, target, partialFailed) {
    if (job.kind === 'name') applyName(job, text, out, target, partialFailed);
    else renderTranslated(job.box, text, out, partialFailed ? job.id : null);
  }
  function renderFail(job, target) {
    if (job.kind === 'name') {
      markNameFailed(job.box, target);
      delete texts[job.id];
      return;
    }
    renderRetry(job.box, job.id);
  }
  function renderSame(job, target) {
    if (job.kind === 'name') { markNameDone(job, target); return; }
    if (job.box.remove) job.box.remove();
  }

  // 429 是不是“可自动重试”：batchFn 抛错时整批都按这个判。
  // err.status 是主进程透传的 HTTP 状态（ForumApiError.status）；IPC 丢
  // status 时退到消息文本（'HTTP 429' 或服务端 'rate limited' 原话）。
  function isRateLimitError(err) {
    if (!err) return false;
    if (err.status === 429) return true;
    return /429|rate.?limited/i.test(String(err.message || err));
  }
  // 节流自动延迟重试：重试最多 MAX_AUTO_RETRY 次，之后留重试按钮
  // （名字类无重试按钮，次数用完后 renderFail 只留原文、job id 保留）。
  function scheduleRateLimitRetry(job, target) {
    var n = (retries[job.id] || 0) + 1;
    retries[job.id] = n;
    if (n <= MAX_AUTO_RETRY) {
      (function (box, id, kind) {
        var timer = setTimeout(function () {
          delete retryJobs[id];
          if (!texts[id]) return; // 已渲染/已删框：不用再试
          if (typeof document !== 'undefined' && document.contains && !document.contains(box)) return;
          enqueue(box, id, true, kind);
        }, RETRY_DELAY_MS);
        retryJobs[id] = { box: box, kind: kind, timer: timer };
      })(job.box, job.id, job.kind);
    } else {
      delete retries[job.id];
      renderFail(job, target);
    }
  }

  // 超长分块（v0.3.30）：可译段 > SEG_BATCH_MAX 的 job 不再整段直送（服务端
  // 整段语言门会跳过目标语言侧），改为按段切块、每块 ≤20 段、逐批送、按原
  // 文顺序拼回一次渲染。块边界只切在段边界，不切段内；单段超长不拆段。
  function newChunkGroup(job, segs, text, target) {
    var idxs = [];
    segs.forEach(function (sg, si) { if (sg.translate) idxs.push(si); });
    var chunks = [];
    for (var c = 0; c < idxs.length; c += SEG_BATCH_MAX) chunks.push(idxs.slice(c, c + SEG_BATCH_MAX));
    return {
      job: job, target: target, segs: segs, text: text, chunks: chunks,
      sent: 0, done: 0, rateLimited: false, failed: false, failedSegments: 0, allSame: true,
      outParts: segs.map(function (sg) { return sg.text; })
    };
  }
  // 发分块组的下一块：块内段按 flatItems 位置登记；本批放不下时整 job 顺延。
  function sendNextChunk(job, group, flatItems, segJobs, deferred) {
    var chunk = group.chunks[group.sent];
    if (!chunk) return true; // 块已发完、只剩在途：丢掉这条过期入队，等在途块回来终判
    if (flatItems.length + chunk.length > SEG_BATCH_MAX) { deferred.push(job); return false; }
    var trans = [];
    chunk.forEach(function (si) {
      trans.push({ seg: si, flat: flatItems.length });
      flatItems.push({ text: group.segs[si].text });
    });
    segJobs.push({ job: job, segs: group.segs, trans: trans, group: group });
    group.sent++;
    return true;
  }
  // 一块的结果并回整段（与单批 job 的合并逻辑同一口径）：译出的段写回
  // outParts；回显/失败的段留原文；节流只记旗、不当场重试。
  function applyChunkResults(sj, results, outParts) {
    var rateLimited = false;
    var failed = 0;
    var allSame = sj.trans.length > 0;
    sj.trans.forEach(function (t) {
      var r = results[t.flat] || { error: 'translation failed' };
      var segText = sj.segs[t.seg].text;
      if (r.translated && r.translated !== segText) {
        outParts[t.seg] = r.translated;
        allSame = false;
      } else if (r.error === 'rate_limited') rateLimited = true;
      else if (!r.same) { allSame = false; if (r.error) failed++; }
      // 段失败/回显/不明：该段留原文，不拖垮整段（整段回显才走重试）
    });
    return { rateLimited: rateLimited, allSame: allSame, failed: failed };
  }
  // 一块终态：记 done；节流时未发块不再发，等在途块回来后整 job 重试；
  // 未完且有块未发时重新入队续发；发完收完后一次终判。
  function noteChunkDone(group) {
    group.done++;
    if (group.rateLimited && group.sent < group.chunks.length) {
      group.done += (group.chunks.length - group.sent);
      group.sent = group.chunks.length;
    }
    if (group.done >= group.chunks.length) { finishGroup(group); return; }
    if (group.sent < group.chunks.length) {
      queue.push({ box: group.job.box, id: group.job.id, kind: group.job.kind });
    }
  }
  // 整组终判（与单批 job 的终判同一口径，只是 outParts/allSame/节流跨块累计）：
  // 节流 → 整 job 延迟重试；整批失败 → 留重试按钮；全段回显 → allSame 时静默
  // 只留原文、否则留重试；真译出 → 补空格拼回、缓存、渲染。
  function finishGroup(group) {
    var job = group.job;
    var text = group.text;
    var target = group.target;
    delete chunkGroups[job.id];
    delete queuedIds[job.id];
    if (group.rateLimited) { scheduleRateLimitRetry(job, target); return; }
    if (group.failed) { renderFail(job, target); return; }
    var outRaw = group.outParts.join('');
    if (outRaw === text) {
      if (group.allSame) {
        renderSame(job, target);
        if (job.kind === 'name') cacheSet(text + '\n' + target, text);
        delete texts[job.id];
      } else {
        renderFail(job, target);
      }
      return;
    }
    var out = joinTranslatedParts(group.outParts, target);
    delete retries[job.id];
    var partial = group.failedSegments > 0;
    if (!partial) cacheSet(text + '\n' + target, out); // 部分失败不缓存，防把残译当终稿
    renderJob(job, text, out, target, partial);
    if (!(partial && job.kind !== 'name')) delete texts[job.id]; // 框类部分失败保留文本供重试
  }

  // 在途 job 完成时界面语言已变（2026-12-25）：旧目标结果不渲染（以前
  // 直接把旧语言译文写上屏且无人重译，聊天头/未重画表面永久停在旧语言），
  // 整 job 按当前语言重入队；texts 保留、重试计数清零。
  function requeueStale(job) {
    delete chunkGroups[job.id];
    delete queuedIds[job.id];
    delete retries[job.id];
    enqueue(job.box, job.id, true, job.kind);
  }

  function flush() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    var batch = queue.splice(0, BATCH_MAX);
    if (!batch.length) return;
    var target = viewerLang();
    var todo = [];
    batch.forEach(function (job) {
      var text = texts[job.id];
      if (!text) { delete queuedIds[job.id]; delete chunkGroups[job.id]; clearNameJob(job); return; }
      var hit = cache.get(text + '\n' + target);
      if (hit !== undefined) {
        cacheSet(text + '\n' + target, hit); // 命中也刷新新近度（LRU）
        renderJob(job, text, hit, target);
        delete queuedIds[job.id];
        delete texts[job.id];
      } else todo.push(job);
    });
    if (!todo.length) { if (queue.length) flush(); return; }
    if (inFlight >= MAX_IN_FLIGHT) {
      // 并行已满：把未译项放回队首，等一批回来再说（缓存命中的上面已渲染）。
      queue.unshift.apply(queue, todo);
      return;
    }
    if (typeof batchFn !== 'function') {
      // 未接批量接口（测试里不设、或主进程未就绪）：留重试按钮，不丢文本。
      todo.forEach(function (job) {
        delete queuedIds[job.id];
        delete chunkGroups[job.id];
        renderFail(job, target);
      });
      if (queue.length) flush();
      return;
    }
    // 分段再送批：混合文本只把源语言散文段送上游（见 splitMixedSegments），
    // 已是目标语言的段与技术标识不送；段结果拼回整段译文。段数超服务端
    // 每批 20 条时整 job 顺延到下一批，不拆半送；单个 job 可译段超 20
    // 时按段切块逐批送、拼回一次渲染（v0.3.30，不再整段直送）。
    var segJobs = [];
    var flatItems = [];
    var deferred = [];
    todo.forEach(function (job) {
      var text = texts[job.id];
      // 有未发完的分块组：续发下一块，不重新分段（组与拼回状态都在 chunkGroups 里）。
      var group = chunkGroups[job.id];
      if (group) { sendNextChunk(job, group, flatItems, segJobs, deferred); return; }
      var segs = splitProtectedSegments(text, target);
      var nTrans = 0;
      segs.forEach(function (sg) { if (sg.translate) nTrans++; });
      if (nTrans === 0) {
        // 无可译段：等同同语言，静默只显示原文
        delete queuedIds[job.id];
        renderSame(job, target);
        delete texts[job.id];
        return;
      }
      if (nTrans > SEG_BATCH_MAX) {
        // 超长：建分块组并当场发首块（组已登记；首块发不下时整 job 顺延，
        // 下一轮走上面的续发分支）。
        chunkGroups[job.id] = newChunkGroup(job, segs, text, target);
        sendNextChunk(job, chunkGroups[job.id], flatItems, segJobs, deferred);
        return;
      }
      if (flatItems.length + nTrans > SEG_BATCH_MAX) { deferred.push(job); return; }
      var trans = [];
      segs.forEach(function (seg, si) {
        if (!seg.translate) return;
        trans.push({ seg: si, flat: flatItems.length });
        flatItems.push({ text: seg.text });
      });
      segJobs.push({ job: job, segs: segs, trans: trans });
    });
    if (deferred.length) queue.unshift.apply(queue, deferred);
    if (!segJobs.length) { if (queue.length) flush(); return; }
    inFlight++;
    var promise;
    try {
      promise = batchFn(flatItems, target);
    } catch (err) {
      inFlight--;
      segJobs.forEach(function (sj) {
        delete queuedIds[sj.job.id];
        renderFail(sj.job, target);
      });
      if (queue.length) flush();
      return;
    }
    Promise.resolve(promise).then(function (res) {
      inFlight--;
      if (target !== viewerLang()) {
        segJobs.forEach(function (sj) { requeueStale(sj.job); });
        if (queue.length) flush();
        return;
      }
      var results = Array.isArray(res) ? res : [];
      segJobs.forEach(function (sj) {
        var job = sj.job;
        var text = texts[job.id];
        // 分块组的一块：结果并回整段，整组收完才终判（续发下一块在 noteChunkDone 里）。
        if (sj.group) {
          var m = applyChunkResults(sj, results, sj.group.outParts);
          if (m.rateLimited) sj.group.rateLimited = true;
          sj.group.failedSegments += m.failed || 0;
          sj.group.allSame = sj.group.allSame && m.allSame;
          noteChunkDone(sj.group);
          return;
        }
        delete queuedIds[job.id];
        var outParts = sj.segs.map(function (sg) { return sg.text; });
        var single = applyChunkResults(sj, results, outParts);
        if (single.rateLimited) {
          // 段撞节流：整 job 自动延迟重试（65 秒，最多 2 次，之后留重试按钮）
          scheduleRateLimitRetry(job, target);
          return;
        }
        // 拼回先按原文直拼判回显（回显判定不受补空格影响），真译出才补空格。
        var outRaw = outParts.join('');
        if (outRaw === text) {
          if (single.allSame) {
            // 各段服务端都判同语言：静默只显示原文（旧行为）
            renderSame(job, target);
            if (job.kind === 'name') cacheSet(text + '\n' + target, text);
            delete texts[job.id];
          } else {
            // 全段回显：不渲染、不缓存，走重试（名字类无重试按钮，记已完成）
            renderFail(job, target);
          }
          return;
        }
        var out = joinTranslatedParts(outParts, target);
        delete retries[job.id];
        var partial = single.failed > 0;
        if (!partial) cacheSet(text + '\n' + target, out);
        renderJob(job, text, out, target, partial);
        if (!(partial && job.kind !== 'name')) delete texts[job.id];
      });
      if (queue.length) flush();
    }).catch(function (err) {
      inFlight--;
      if (target !== viewerLang()) {
        segJobs.forEach(function (sj) { requeueStale(sj.job); });
        if (queue.length) flush();
        return;
      }
      segJobs.forEach(function (sj) {
        var job = sj.job;
        // 分块组的一块整批抛错：记旗、等整组收完再终判（节流整 job 重试、
        // 其他错留重试按钮）；未发块由 noteChunkDone 决定是否续发。
        if (sj.group) {
          if (isRateLimitError(err)) sj.group.rateLimited = true;
          else sj.group.failed = true;
          noteChunkDone(sj.group);
          return;
        }
        delete queuedIds[job.id];
        // 整批抛错：429（服务端 HTTP 429）按节流走 65 秒自动重试；
        // 网络失败等其他错留重试按钮，文本保留。401 走主进程的登出
        // 流程（会话失效回登录页），这里不另行处理。
        if (isRateLimitError(err)) scheduleRateLimitRetry(job, target);
        else renderFail(job, target);
      });
      if (queue.length) flush();
    });
  }

  // 入口：接管 root 下所有未入队的翻译占位；渲染出来就立即入队，不等视口
  // （v0.3.26，见上）。data-trid 在入队时摘掉。
  function observeTranslations(rootEl) {
    var scope = rootEl || (typeof document !== 'undefined' ? document : null);
    if (!scope || !scope.querySelectorAll) return;
    var boxes = scope.querySelectorAll('[data-trid]');
    boxes.forEach(function (box) {
      var id = box.getAttribute('data-trid');
      if (!id || !texts[id] || queuedIds[id]) return;
      box.removeAttribute('data-trid');
      enqueue(box, id, false);
    });
  }

  // 名字类入口（v0.3.8）：接管 root 下 [data-tr-name] 元素（群名、版块名等），
  // 原文在 data-tr-name 属性里。先恢复：上次译过的先回原文再重判（切回语言时
  // 靠这一行恢复，不另记状态）；同语言/不明/过短不入队；已入队的不重复入队。
  function observeNameTranslations(rootEl) {
    var scope = rootEl || (typeof document !== 'undefined' ? document : null);
    if (!scope || !scope.querySelectorAll) return;
    var target = viewerLang();
    scope.querySelectorAll('[data-tr-name]').forEach(function (el) {
      var orig = el.getAttribute ? el.getAttribute('data-tr-name') : null;
      if (!orig) return;
      if (el.dataset && el.dataset.trJobId) {
        if (texts[el.dataset.trJobId]) return; // job 还活着，不重复建
        delete el.dataset.trJobId; // job 已死（旧版失败残留）：清掉重判，不永久卡死
      }
      if (el.dataset && el.dataset.trTarget === target) return;
      if (el.dataset && el.dataset.trFailed === target) return; // 同目标已明示失败，不刷接口
      if (el.dataset && el.dataset.trTarget) {
        el.textContent = orig;
        delete el.dataset.trTarget;
      }
      clearNameFailed(el);
      var prose = proseOf(orig);
      if (!prose || prose.length < 2) return;
      // 入队门与 placeholder 同口径（v0.3.26）：混合名（如“奇美拉 Chimera”）
      // 整段误判时旧门（整段语言等于目标即跳过）会整段跳过。
      var hasTranslatable = splitProtectedSegments(orig, target).some(function (sg) { return sg.translate; });
      if (!hasTranslatable) return;
      var id = 'at' + (++seq);
      texts[id] = orig;
      if (el.dataset) el.dataset.trJobId = id;
      enqueue(el, id, false, 'name');
    });
  }

  // 语言切换后立即刷队列（缓存命中当场渲染，不等 250ms 的 coalesce 定时器）。
  function flushNow() { flush(); }

  var api = {
    viewerLang: viewerLang,
    setViewerLang: setViewerLang,
    ui: ui,
    uiFmt: uiFmt,
    applyUiLang: applyUiLang,
    _uiStrings: UI_STRINGS,
    SUPPORTED_LANGS: SUPPORTED_LANGS,
    isUiLang: isUiLang,
    detectLang: detectLang,
    proseOf: proseOf,
    splitMixedSegments: splitMixedSegments,
    splitProtectedSegments: splitProtectedSegments,
    joinTranslatedParts: joinTranslatedParts,
    placeholder: placeholder,
    observeTranslations: observeTranslations,
    observeNameTranslations: observeNameTranslations,
    flushNow: flushNow,
    setBatchFn: setBatchFn,
    init: init,
    _handleClick: handleClick,
    _cacheSize: function () { return cache.size; },
    _cacheMax: function () { return TRANSLATE_CACHE_MAX; },
    _isRateLimitError: isRateLimitError,
    _setRetryDelayMs: function (ms) { if (typeof ms === 'number' && ms > 0) RETRY_DELAY_MS = ms; },
    _resetForTest: function () {
      cache.clear(); texts = {}; retries = {}; queue = []; queuedIds = {};
      Object.keys(retryJobs).forEach(function (id) { clearTimeout(retryJobs[id].timer); });
      retryJobs = {};
      chunkGroups = {};
      seq = 0; inFlight = 0; batchFn = null;
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    },
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.ChimeraTranslate = api;
  if (typeof root !== 'undefined' && root) root.ChimeraTranslate = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null));
