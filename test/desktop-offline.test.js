'use strict';

// Exercise the real preload, renderer and DOM with isolated IPC and no outgoing requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.join(__dirname, '..');

if (!process.versions.electron) {
  const { test } = require('node:test');
  const { spawnSync } = require('node:child_process');
  const noDisplay = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  test('isolated desktop window: offline settings, staged update, event forms and development orders', {
    skip: noDisplay && 'requires an Electron display',
  }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-ui-test-'));
    try {
      const result = spawnSync(require('electron'), ['--user-data-dir=' + dir, __filename], {
        timeout: 35000, encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
      });
      if (result.status !== 0) {
        const failure = result.stderr.split('UI failure: ').at(-1).replace(/\s+/g, ' ');
        throw Error(String(result.error || '') + result.stdout.slice(-160).trim().replace(/\s+/g,' ') + ' ' + failure.slice(-560));
      }
      assert.match(result.stdout, /desktop window passed/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
} else {
  const { app, BrowserWindow, ipcMain, session } = require('electron');
  app.disableHardwareAcceleration();
  app.whenReady().then(run).then(() => {
    console.log('desktop window passed');
    app.exit(0);
  }).catch((err) => {
    console.error('UI failure: ' + err.stack);
    app.exit(1);
  });

  async function run() {
    session.defaultSession.webRequest.onBeforeRequest((req, done) => {
      done({ cancel: /^(https?|wss?):/.test(req.url) });
    });
    session.defaultSession.enableNetworkEmulation({ offline: true });
    const team = { id: 't', name: 'eternatide' };
    const otherTeam = { id: 'other', name: 'another' };
    const user = { name: 'tester', type: 'human', bio: 'cached' };
    const events = [{ id: 'e1', team_id: 't', title: 'AB123', desc: 'Meet us here', startsAt: '2099-01-01' }];
    const creates = [];
    let releaseAccounts, releaseBindings, restarts = 0, eventLoads = 0, checkinLoads = 0;
    const accounts = new Promise((resolve) => { releaseAccounts = resolve; });
    const bindings = new Promise((resolve) => { releaseBindings = resolve; });
    let checkResult = { status: 'error', error: 'offline' };
    const orderCalls = [], orderLog = [];
    const handlers = {
      'dev:root': () => ({ root: '/project', hasCli: true, orderProtocol: 2 }),
      'dev:list': () => ({ root: '/project', rel: '.', entries: [] }),
      'dev:tasks': () => ({ root: '/project', presets: [{ label: 'npm test', command: 'npm test' }] }),
      'dev:read': ({ rel }) => ({ rel, content: 'example', sha256: 'aa' }),
      'dev:git-status': () => ({ code: 0, branch: 'main', files: [
        { xy: ' M', file: 'src/demo.js' }, { xy: '??', file: 'new.js' },
      ] }),
      'dev:git-diff': ({ rel }) => ({ code: 0, diff: rel ? '<test-diff>' : '' }),
      'dev:git-log': () => ({ entries: [{ short: 'ca73cb4', hash: 'ca73cb4', subject: 'Initial' }] }),
      'dev:git-show': ({ hash }) => ({ code: 0, diff: 'commit ' + hash }),
      'dev:run': ({ command }) => ({ code: 0, command, stdout: 'all passed', ms: 2 }),
      'dev:history': () => [],
      'dev:file-index': () => ({ root: '/project', files: ['src/demo.js', 'test/a.test.js', 'test/b.test.js', 'test_hello.py'] }),
      'dev:call-log': () => orderLog,
      'dev:order': (p) => {
        orderCalls.push(p);
        const state = p.action === 'submit' ? 'submitted' : p.action === 'close' ? 'closed' : 'checks_passed';
        orderLog.unshift({ order: p.id, kind: 'et-' + p.action, root: p.root, result: state });
        return { id: p.id, state, known: true, output: '<test-output>', canClose: p.action === 'explain',
          stats: { tests: 2, ran: 1, batches: 1, passed: 2, failed: 0, unresolved: 0, unmapped: 0 } };
      },
      'session:get': () => ({ authenticated: true, username: user.name }),
      'api:groups': () => ({ groups: [] }),
      'api:accounts': () => accounts,
      'api:workspace-bindings': () => bindings,
      'api:outbox-status': () => ({ pending: 0, failed: 0, total: 0 }),
      'app:get-version': () => '0.3.72',
      'app:update-log': () => ({ log: [] }),
      'api:update-staged': () => ({ stagedVersion: '0.3.73', stagedNotes: 'Local package' }),
      'api:update-auto': () => ({ autoUpdate: false }),
      'api:update-check': () => checkResult,
      'api:update-restart': () => { restarts++; return { ok: false, error: 'simulated' }; },
      'api:communities': () => ({ communities: [team, otherTeam] }),
      'api:community': ({ id }) => ({ community: id === otherTeam.id ? otherTeam : team }),
      'api:checkin': () => { checkinLoads++; return {}; },
      'api:community-events': () => { eventLoads++; return { events }; },
      'api:community-event-create': (payload) => {
        creates.push(payload);
        const event = { ...payload, id: 'created' + creates.length };
        events.push(event);
        return { event };
      },
    };
    const preload = path.join(root, 'preload.js');
    const names = fs.readFileSync(preload, 'utf8').matchAll(/ipcRenderer\.invoke\(['"]([^'"]+)/g);
    for (const name of new Set(Array.from(names, (match) => match[1]))) {
      ipcMain.handle(name, (_, payload) => handlers[name]?.(payload) ?? {});
    }
    const win = new BrowserWindow({
      width: 1180, height: 800, show: true,
      webPreferences: { preload, contextIsolation: true, nodeIntegration: false },
    });
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('console-message', (_, details) => {
      if (details.level === 'error') console.error(details.message, details.lineNumber);
    });
    await win.loadFile(path.join(root, 'renderer', 'index.html'));
    console.log('loaded');
    wc.debugger.attach();
    await wc.debugger.sendCommand('Network.enable');
    await wc.debugger.sendCommand('Network.emulateNetworkConditions', {
      offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    });
    console.log('offline');
    const js = async (code) => {
      let timer;
      try {
        return await Promise.race([
          wc.executeJavaScript(code),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error('Renderer timeout: ' + code.slice(0, 100))), 4000);
          }),
        ]);
      } finally { clearTimeout(timer); }
    };
    const wait = async (condition) => {
      const until = Date.now() + 2400;
      while (!(await js('Boolean(' + condition + ')'))) {
        if (Date.now() > until) throw Error('Timed out waiting for ' + condition);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    const click = (sel) => js('document.querySelector(' + JSON.stringify(sel) + ').click()');
    const fill = (id, value, type = 'input') => js(`(() => {
      const field = document.getElementById(${JSON.stringify(id)});
      field.value = ${JSON.stringify(value)};
      field.dispatchEvent(new Event('${type}', { bubbles: true }));
    })()`);

    await wait("state.me?.username === 'tester'");
    await click('#settingsBtn');
    await wait("$('settingsBody').innerText.includes(ui('settings.accountPending'))");
    assert.equal(await js("Boolean($('setBio'))"), false);
    await click('[data-action="settings-section"][data-section="privacy"]');
    assert.ok(await js("$('settingsBody').innerText.includes(ui('settings.accountPending'))"));
    const device = '[data-action="settings-section"][data-section="aiDevice"]';
    const statuses = "[...document.querySelectorAll('.settings-main .stat-value')].slice(0, 2).map(el => el.textContent)";
    await click(device);
    assert.deepEqual(await js(statuses), await js("[ui('settings.statusUnknown'), ui('settings.statusUnknown')]"));
    await click('[data-action="settings-section"][data-section="security"]');
    await wait("$('settingsStagedVersion')?.textContent === '0.3.73'");
    await js('state.accounts = [' + JSON.stringify(user) + ']');
    await click('[data-action="settings-section"][data-section="profile"]');
    await click('#settingsRefresh');
    await wait("$('setBio')?.value === 'cached'");
    assert.equal(await js('navigator.onLine'), false);
    console.log('profile');
    await fill('setBio', 'local edit');
    releaseAccounts({ accounts: [{ ...user, bio: 'server', workspaceOnline: false }] });
    releaseBindings({ bindings: [] });
    await wait("state.settings.acc?.bio === 'server'");
    assert.equal(await js("$('setBio').value"), 'local edit');
    await click(device);
    assert.deepEqual(await js(statuses), await js("[ui('settings.unbound'), ui('settings.offline')]"));

    await click('[data-action="settings-section"][data-section="security"]');
    await wait("$('settingsStagedVersion')?.textContent === '0.3.73'");
    assert.ok(await js("$('settingsUpdateControls').innerText.includes('Local package')"));
    await fill('settingsApiFallback', 'https://edited.invalid');
    await click('[data-action="check-update"]');
    await wait("$('settingsUpdateStatus')?.textContent.includes('offline')");
    checkResult = { status: 'checking', currentVersion: '0.3.72' };
    await click('[data-action="check-update"]');
    await wait("$('settingsUpdateStatus')?.textContent === ui('settings.updateBusy')");
    assert.ok(await js(`document.querySelector('[data-action="check-update"]:enabled') !== null`));
    checkResult = { status: 'download-failed', version: '0.3.74', notes: 'Failed package', error: 'download stopped' };
    await click('[data-action="check-update"]');
    await wait("$('settingsUpdateStatus')?.textContent.includes('download stopped')");
    assert.ok(await js("$('settingsUpdateControls').innerText.includes('Local package')"));
    assert.ok(!(await js("$('settingsUpdateControls').innerText.includes('Failed package')")));
    await click('[data-action="restart-update"]');
    await wait("$('settingsRestartErr')?.textContent.includes('simulated')");
    assert.equal(restarts, 1);
    assert.ok(await js(`document.querySelector('[data-action="restart-update"]:enabled') !== null`));
    wc.send('update:staged', { version: '0.3.74' });
    await wait("$('settingsStagedVersion')?.textContent === '0.3.74'");
    assert.equal(await js("$('settingsApiFallback').value"), 'https://edited.invalid');
    assert.ok(!(await js("$('settingsUpdateControls').innerText.includes('Local package')")));

    console.log('security');
    await js("showPane('team', 'teamEvents')");
    await wait("document.querySelector('#teamBody .event-card b')?.textContent === 'AB123'");
    assert.equal(eventLoads, 1);
    const translated = await js(`(() => {
      const saved = trPlaceholder, seen = [];
      try {
        trPlaceholder = (s) => { seen.push(s); return ''; };
        eventsHtml(true);
        return seen;
      } finally { trPlaceholder = saved; }
    })()`);
    assert.ok(translated.includes('Meet us here') && !translated.includes('AB123'));
    for (const isTeam of [true, false]) {
      const prefix = isTeam ? 'syncTeamEvent' : 'syncEvent';
      console.log(prefix);
      const box = isTeam ? '#teamBody' : '#communityBody';
      const submit = box + ' [data-sync-action="event-create"]';
      const err = `document.querySelector('${box} [data-sync-err="event-create"]').textContent`;
      const title = isTeam ? 'Team meetup' : 'Public meetup';
      if (!isTeam) await js("showPane('community', 'events')");
      await wait("$('" + prefix + "Desc') && !state.communitySync.loading");
      await click(submit);
      await wait(err + " === ui('sync.needTitle')");
      await js('renderCurrentZone()');
      assert.equal(await js(err), await js("ui('sync.needTitle')"));
      await fill(prefix + 'Desc', 'Event details');
      assert.ok(await js(err));
      await fill(prefix + 'Title', title);
      assert.equal(await js(err), '');
      await click(submit);
      await wait(err + " === ui('sync.eventFuture')");
      await fill(prefix + 'When', '2099-10-10T12:05', 'change');
      assert.equal(await js(err), '');
      await fill(prefix + 'Cap', '10001');
      await click(submit);
      await wait(err + " === ui('sync.eventBadCap')");
      await fill(prefix + 'Cap', '10');
      const before = { eventLoads, checkinLoads };
      assert.equal(await js(err), '');
      await click(submit);
      await wait(`document.querySelector('${box}').innerText.includes('${title}') && !$('${prefix}Desc').value`);
      assert.equal(eventLoads, before.eventLoads + 1);
      assert.equal(checkinLoads, before.checkinLoads);
      const payload = creates.at(-1);
      assert.equal(payload.title, title);
      assert.equal(payload.desc, 'Event details');
      assert.equal(payload.team_id, isTeam ? 't' : null);
      assert.equal(payload.capacity, 10);
      assert.equal(payload.startsAt, new Date('2099-10-10T12:05').toISOString());
    }
    assert.equal(creates.length, 2);
    await js("showPane('team', 'teamEvents')");
    await wait("state.community?.id === 't' && $('syncTeamEventDesc') && !state.communitySync.loading");
    await fill('syncTeamEventDesc', 'draft for t');
    await click('#teamSideList [data-team-id="other"]');
    await wait("state.community?.id === 'other' && $('syncTeamEventDesc')?.value === ''");
    await fill('syncTeamEventDesc', 'draft for other');
    const beforeRefresh = eventLoads;
    await click('#teamRefresh');
    await wait("state.community?.id === 'other' && !state.communitySync.loading && $('syncTeamEventDesc')?.value === 'draft for other'");
    assert.equal(eventLoads, beforeRefresh + 1);
    await click('#teamSideList [data-team-id="t"]');
    await wait("state.community?.id === 't' && $('syncTeamEventDesc')?.value === 'draft for t'");
    await click('.nav-btn[data-view="dev"]');
    await click('[data-et-nav="et-sec-dev"]');
    await wait("devProject && $('deskCount').textContent === '2' && document.querySelector('#deskTasks [data-task-run]')");
    assert.equal(await js("devTab"), 'desk');
    assert.equal(await js("$('devBranch').textContent"), 'main');
    assert.equal(await js("document.querySelectorAll('[data-desk-diff]').length"), 1);
    for (const id of ['devProbeToggle', 'devSwitchProject']) {
      assert.equal(await js("$('" + id + "').ariaExpanded"), 'false');
      await click('#' + id);
      assert.equal(await js("$('" + id + "').ariaExpanded"), 'true');
      await click('#' + id);
    }
    await click('[data-desk-diff]');
    await wait("$('deskDiff').textContent === '<test-diff>'");
    await click('#deskDismiss');
    assert.equal(await js("$('deskDiff').textContent"), '');
    await click('[data-desk-commit]');
    await wait("$('deskDiff').textContent === 'commit ca73cb4'");
    await click('#deskDismiss');
    await click('#deskOpen');
    await wait("!$('devPaletteModal').classList.contains('hidden') && devPaletteMode === 'files'");
    await click('#devPaletteBackdrop');
    await click('[data-desk-file]');
    await wait("devTab === 'files' && devEditRel === 'src/demo.js'");
    await fill('devEditor', 'draft');
    await click('[data-dev-tab="desk"]');
    await wait("document.querySelector('#deskFiles .edited')");
    await click('#deskFiles [data-desk-file]');
    assert.equal(await js("$('devEditor').value"), 'draft');
    await fill('devEditor', 'example');
    await click('[data-dev-tab="desk"]');
    await click('#deskTasks [data-task-run]');
    await wait("devTab === 'tasks' && $('devTaskOut').textContent.includes('all passed')");
    await click('[data-dev-tab="desk"]');
    assert.match(await js("$('deskRunState').textContent"), /npm test.*0/);
    let pendingRun, cancelId;
    handlers['dev:run'] = ({ command, runId }) => new Promise(resolve => {
      pendingRun = { command, runId, resolve };
    });
    handlers['dev:run-cancel'] = ({ runId }) => {
      cancelId = runId;
      pendingRun.resolve({ command: pendingRun.command, cancelled: true, started: true, code: -1, ms: 20 });
      return { cancelled: true };
    };
    await click('#deskTasks [data-task-run]');
    await wait("devTab === 'tasks' && !$('devTaskCancel').classList.contains('hidden')");
    await click('[data-dev-tab="desk"]');
    await wait("document.querySelector('#deskTasks [data-task-run]').disabled");
    wc.send('dev:run-data', { runId: pendingRun.runId, text: 'still working' });
    await wait("$('devTaskOut').textContent.includes('still working')");
    assert.equal(await js("$('devCmdOut').textContent"), '');
    await click('#deskRunState');
    await click('#devTaskCancel');
    await wait("!devActiveRunId && $('devTaskCancel').classList.contains('hidden')");
    assert.equal(cancelId, pendingRun.runId);
    await click('[data-dev-tab="desk"]');
    await click('#deskCheck');
    assert.equal(await js("$('devChanged').checked"), true);
    assert.equal(orderCalls.length, 0);
    await click('#devChanged');
    await wait("!$('devOrderFields').disabled");
    assert.ok(await js("$('devSubmit').getClientRects().length > 0"));
    await fill('devGoal', 'Check the project');
    await click('#devPickTests');
    await wait("document.querySelectorAll('[data-dev-test]').length === 3");
    await fill('devTestFilter', '.test.js');
    await click('#devAddTests');
    await click('#devAddTests');
    await click('#devOrderOptions summary');
    await fill('devMinPass', '2');
    await click('#devSubmit');
    await wait("document.querySelector('[data-dev-order]')");
    assert.deepEqual(orderCalls[0].files, ['test/a.test.js', 'test/b.test.js']);
    assert.equal(orderCalls[0].minPass, 2);
    assert.equal(await js("$('devClose').disabled"), true);
    await click('[data-dev-tab="desk"]');
    await wait("document.querySelector('[data-desk-order]')");
    await click('[data-desk-order]');
    await wait("!$('devClose').disabled");
    assert.equal(await js("$('devOrderStats').children.length"), 6);
    assert.equal(await js("$('devOrderOut').textContent"), '<test-output>');
    await click('#devClose');
    await wait("$('devOrderMsg').textContent === ui('dev.closed')");
    assert.deepEqual(orderCalls.map(p => p.action), ['submit', 'explain', 'close']);
    assert.ok(orderCalls.every(p => p.id === orderCalls[0].id));
    await fill('devTests', 'test_hello.py');
    await fill('devRepair', 'hello.py');
    await click('#devSteps');
    assert.ok(await js("$('devReason').checked && $('devReason').disabled && $('devTypecheck').disabled"));
    await fill('devAlsoRepair', 'other.py');
    await fill('devRepairContext', 'dep.py\nmore.py');
    await fill('devContract', 'cases.json');
    await click('#devSubmit');
    await wait("document.querySelectorAll('[data-dev-order]').length === 2");
    assert.deepEqual(orderCalls[3].context, ['dep.py', 'more.py']);
    assert.equal(orderCalls[3].alsoRepair, 'other.py');
    assert.equal(orderCalls[3].contract, 'cases.json');
    await click('#devChanged');
    await click('#devSubmit');
    await wait("document.querySelectorAll('[data-dev-order]').length === 3");
    assert.equal(orderCalls[4].changed, true);
    assert.deepEqual(orderCalls[4].files, []);
    assert.equal(orderCalls[4].repair, '');
    assert.equal(orderCalls[4].context, undefined);
    assert.equal(orderCalls[4].steps, false);
    assert.notEqual(orderCalls[4].id, orderCalls[0].id);
  }
}
