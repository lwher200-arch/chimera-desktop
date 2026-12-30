'use strict';
/* renderer/theme.js — 深浅主题（v0.3.4）。
 * 纯数据 + 纯函数，方便 Node 里直接测：
 *   themeVars(name) 只回变量表；applyTheme(doc, name) 把 data-theme 写到
 *   <html> 并逐个写变量；currentTheme()/saveTheme() 读写 localStorage。
 * QQ 风格 token（2026-12-24）：浅色白面板 + 主蓝 #0099ff，深色对照表；
 * 品牌金/紫保留作点缀。
 * styles.css 里 :root 与 [data-theme="light"] 各有一份同名变量表，
 * 这里的表与之同值，测试断言两边一致（防改一处漏一处）。 */
const THEME_KEY = 'chimera_theme';
const THEMES = {
  dark: {
    '--bg0': '#111214',
    '--bg1': '#1e1f22',
    '--bg2': '#26272b',
    '--surface': '#1e1f22',
    '--surface-2': '#26272b',
    '--surface-3': '#2b2c30',
    '--border': '#33353a',
    '--border-strong': '#45484f',
    '--text': '#ececec',
    '--text-2': '#a8b0bc',
    '--muted': '#8a94a6',
    '--muted-2': '#7a8699',
    '--gold': '#eab543',
    '--gold-2': '#e2703f',
    '--orange': '#ff8a00',
    '--violet': '#7b6cf0',
    '--teal': '#2fbf9b',
    '--cyan': '#0099ff',
    '--green': '#12b76a',
    '--red': '#fa5151',
    '--brand-grad': 'linear-gradient(90deg, #f6d47e, #e2703f 55%, #9d8cff)',
    '--glow-violet': 'rgba(123, 108, 240, 0.20)',
    '--glow-teal': 'rgba(47, 191, 155, 0.14)',
    '--glow-gold': 'rgba(234, 181, 67, 0.12)',
    '--active-bg': '#0f2f4a',
    '--nav-active-text': '#ffffff',
    '--input-bg': '#26272b',
    '--panel-bg': '#1e1f22',
    '--topbar-bg': '#17181a',
    '--chat-bg': '#1a1b1e',
    '--post-card-bg': '#1e1f22',
    '--login-card-bg': '#1e1f22',
    '--log-bg': '#111214',
    '--log-text': '#c6d2ea',
    '--switch-off': '#5a6478',
    '--scrollbar': '#3a3d44',
    '--scrollbar-hover': '#4a4e57',
    '--author': '#a8b0bc',
  },
  light: {
    '--bg0': '#e9ebee',
    '--bg1': '#ffffff',
    '--bg2': '#f5f6f7',
    '--surface': '#ffffff',
    '--surface-2': '#f5f6f7',
    '--surface-3': '#f0f2f5',
    '--border': '#e4e7ed',
    '--border-strong': '#d5dae2',
    '--text': '#191919',
    '--text-2': '#5e6d82',
    '--muted': '#6b7c94',
    '--muted-2': '#8a9bb0',
    '--gold': '#8a5a00',
    '--gold-2': '#c25e2e',
    '--orange': '#ff8a00',
    '--violet': '#6a5ae0',
    '--teal': '#0f8a6c',
    '--cyan': '#0099ff',
    '--green': '#12b76a',
    '--red': '#fa5151',
    '--brand-grad': 'linear-gradient(90deg, #b8860b, #c25e2e 55%, #6a5ae0)',
    '--glow-violet': 'rgba(123, 108, 240, 0.10)',
    '--glow-teal': 'rgba(47, 191, 155, 0.08)',
    '--glow-gold': 'rgba(234, 181, 67, 0.16)',
    '--active-bg': '#e8f4ff',
    '--nav-active-text': '#ffffff',
    '--input-bg': '#f5f6f7',
    '--panel-bg': '#ffffff',
    '--topbar-bg': '#2e2e2e',
    '--chat-bg': '#f5f7fa',
    '--post-card-bg': '#ffffff',
    '--login-card-bg': '#ffffff',
    '--log-bg': '#1a2233',
    '--log-text': '#c6d2ea',
    '--switch-off': '#c2c9d1',
    '--scrollbar': '#c9d2dd',
    '--scrollbar-hover': '#aebacd',
    '--author': '#5e6d82',
  },
};

function themeVars(name) {
  const t = THEMES[name] || THEMES.dark;
  return { ...t };
}

function normalizeTheme(v) {
  return v === 'light' ? 'light' : 'dark';
}

// 写入失败后，本窗口的按钮、设置页和配色仍使用同一个值。
let unsavedTheme = null;
function currentTheme(storage) {
  if (!storage && unsavedTheme) return unsavedTheme;
  try {
    const s = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    return normalizeTheme(s && s.getItem ? s.getItem(THEME_KEY) : null);
  } catch { return 'dark'; }
}

function saveTheme(storage, name) {
  const next = normalizeTheme(name);
  if (!storage) unsavedTheme = next;
  try {
    const s = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!s || !s.setItem) return;
    s.setItem(THEME_KEY, next);
    if (!storage) unsavedTheme = null;
  } catch { /* 本次窗口继续沿用手动选择 */ }
}

function applyTheme(doc, name) {
  const n = normalizeTheme(name);
  const el = doc && doc.documentElement;
  if (!el) return n;
  el.setAttribute('data-theme', n);
  const vars = themeVars(n);
  if (el.style && typeof el.style.setProperty === 'function') {
    for (const [k, v] of Object.entries(vars)) el.style.setProperty(k, v);
  }
  return n;
}

if (typeof window !== 'undefined') window.ChimeraTheme = { THEME_KEY, THEMES, themeVars, normalizeTheme, currentTheme, saveTheme, applyTheme };
if (typeof module !== 'undefined' && module.exports) module.exports = { THEME_KEY, THEMES, themeVars, normalizeTheme, currentTheme, saveTheme, applyTheme };
