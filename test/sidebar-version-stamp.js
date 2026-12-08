'use strict';
/* Sidebar version stamp reads the runtime version (v0.3.33, root fix for the
 * v0.3.32 Driver A catch: index.html:76 hardcoded "v0.3.31", the bump only
 * touched package.json). No login, no messages, no live writes.
 * Static + dynamic (runs the shipped fillSidebarVersion source in a vm):
 *  1. sidebar-foot div in index.html holds no hardcoded version text.
 *  2. preload exposes chimera.app.getVersion -> ipc 'app:get-version'.
 *  3. main registers ipcMain.handle('app:get-version') returning app.getVersion().
 *  4. renderer defines fillSidebarVersion from window.chimera.app.getVersion(),
 *     sets .sidebar-foot to 'v' + version, and calls it at startup.
 *  5. getVersion returns package version -> renders 'v<package version>'.
 *  6. getVersion returns a hypothetical next version '9.9.9' -> 'v9.9.9'.
 *  7. getVersion rejects (IPC down) -> stamp stays blank, no throw, no wrong version.
 *  8. getVersion returns '' / a non-string -> stamp stays blank.
 *  9. fillSidebarVersion source itself contains no hardcoded version literal.
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PKG_VERSION = require('../package.json').version;
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const rendererSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');

// 1. No hardcoded version inside the sidebar-foot div.
const foot = html.match(/<div class="sidebar-foot[^"]*">([\s\S]*?)<\/div>/);
ok(foot, 'sidebar-foot div exists in index.html');
ok(foot[1].trim() === '', 'sidebar-foot div holds no hardcoded version text');
ok(!/sidebar-foot[^>]*>v?\d+\.\d+\.\d+</.test(html), 'no hardcoded version stamp anywhere near sidebar-foot');

// 2. preload exposes getVersion in the app: namespace.
ok(/app:\s*\{[\s\S]*?getVersion:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('app:get-version'\)/.test(preload),
  'preload exposes chimera.app.getVersion -> app:get-version');

// 3. main registers the handler returning app.getVersion().
ok(/ipcMain\.handle\('app:get-version',\s*\(\)\s*=>\s*app\.getVersion\(\)\)/.test(mainSrc),
  "main registers ipcMain.handle('app:get-version') returning app.getVersion()");

// 4. renderer defines + calls fillSidebarVersion, wiring .sidebar-foot to 'v' + v.
const fnMatch = rendererSrc.match(/async function fillSidebarVersion\(\) \{[\s\S]*?\n\}/);
ok(fnMatch, 'renderer defines fillSidebarVersion');
const fnSrc = fnMatch[0];
ok(/window\.chimera\.app\.getVersion\(\)/.test(fnSrc), 'fillSidebarVersion reads window.chimera.app.getVersion()');
ok(/querySelector\('\.sidebar-foot'\)/.test(fnSrc), 'fillSidebarVersion targets .sidebar-foot');
ok(/textContent\s*=\s*'v'\s*\+\s*v/.test(fnSrc), "fillSidebarVersion sets textContent to 'v' + v");
ok(/fillSidebarVersion\(\);/.test(rendererSrc), 'fillSidebarVersion is called at startup');

// 9. No hardcoded version literal inside the shipped function.
ok(!/v\d+\.\d+\.\d+/.test(fnSrc), 'fillSidebarVersion source has no hardcoded version literal');

async function runFill(stubValue, shouldThrow) {
  const el = { textContent: '' };
  const sandbox = {
    window: {
      chimera: {
        app: {
          getVersion: async () => {
            if (shouldThrow) throw new Error('ipc down');
            return stubValue;
          },
        },
      },
    },
    document: { querySelector: (sel) => (sel === '.sidebar-foot' ? el : null) },
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSrc + '\nfillSidebarVersion();', sandbox);
  await new Promise((r) => setTimeout(r, 50));
  return el.textContent;
}

(async () => {
  // 5. Package version renders as v<package version>.
  ok((await runFill(PKG_VERSION, false)) === 'v' + PKG_VERSION,
    'renders v' + PKG_VERSION + ' when getVersion returns the package version');
  // 6. A hypothetical next version renders as-is.
  ok((await runFill('9.9.9', false)) === 'v9.9.9',
    "renders v9.9.9 when getVersion returns a hypothetical next version");
  // 7. IPC failure leaves it blank, no throw.
  ok((await runFill(null, true)) === '', 'IPC failure leaves the stamp blank');
  // 8. Empty / non-string values leave it blank.
  ok((await runFill('', false)) === '', 'empty version leaves the stamp blank');
  ok((await runFill(123, false)) === '', 'non-string version leaves the stamp blank');
  console.log(`sidebar-version-stamp: ${passed} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
