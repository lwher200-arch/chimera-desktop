'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const theme = require('../renderer/theme');
const translate = require('../renderer/translate');

test('侧栏偏好写入失败时仍可反复切换，恢复写入后保存新值', (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else delete globalThis.localStorage;
  });
  const saved = { chimera_theme: 'light', chimera_lang: 'zh' };
  let full = true;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => saved[key],
    setItem(key, value) {
      if (full) throw Error('quota');
      saved[key] = value;
    },
  } });
  for (const [mode, lang] of [['dark', 'en'], ['light', 'ja'], ['dark', 'zh']]) {
    theme.saveTheme(null, mode);
    translate.setViewerLang(lang);
    assert.equal(theme.currentTheme(), mode);
    assert.equal(translate.viewerLang(), lang);
  }
  assert.deepEqual(saved, { chimera_theme: 'light', chimera_lang: 'zh' });
  full = false;
  theme.saveTheme(null, 'dark');
  translate.setViewerLang('ja');
  assert.deepEqual(saved, { chimera_theme: 'dark', chimera_lang: 'ja' });
  assert.equal(translate.viewerLang(), 'ja');
  assert.equal(theme.currentTheme(), 'dark');
});
