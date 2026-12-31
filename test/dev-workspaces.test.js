'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { changeWorkspace, workspaces } = require('../lib/devWorkspaces');

const legacy = { root: '/one', wslDistro: 'Ubuntu', pendingWsl: { pending: true } };
const change = (dev, type, fields) => changeWorkspace(dev, '/fallback', { type, ...fields }, r => r);

test('migrates a legacy project without copying transient WSL state', () => {
  const state = change(legacy, 'bind', { root: '/one' });
  assert.deepEqual(state.workspaces.items[0].projects, [{ root: '/one', distro: 'Ubuntu' }]);
  assert.equal(state.pendingWsl, undefined);
  assert.equal(legacy.workspaces, undefined);
  assert.equal(workspaces({}, '/fallback').items[0].root, '/fallback');
});

test('projects keep their own distro and the same path can belong to another workspace', () => {
  let state = change(legacy, 'bind', { root: '/two' });
  assert.equal(state.wslDistro, undefined);
  state.wslDistro = 'Debian';
  state = change(state, 'create', { name: ' Second ' });
  const second = state.workspaces.selected;
  assert.equal(state.root, null);
  state = change(state, 'bind', { root: '/one' });
  assert.equal(state.wslDistro, undefined);
  state = change(state, 'workspace', { id: 'default' });
  assert.equal(state.root, '/two');
  assert.equal(state.wslDistro, 'Debian');
  state = change(state, 'bind', { root: '/one' });
  assert.equal(state.wslDistro, 'Ubuntu');
  assert.equal(change(state, 'workspace', { id: second }).wslDistro, undefined);
});

test('clearing the project and deselecting a workspace survive restart without fallback', () => {
  const cleared = change(legacy, 'clear');
  assert.equal(cleared.root, null);
  assert.equal(cleared.workspaces.items[0].projects.length, 1);
  assert.equal(workspaces(cleared, '/fallback').items[0].root, null);
  const none = change(legacy, 'workspace', { id: null });
  assert.equal(workspaces(none, '/fallback').selected, null);
  assert.throws(() => change(none, 'bind', { root: '/two' }));
  assert.equal(change(none, 'workspace', { id: 'default' }).root, '/one');
});

test('removal is scoped to the current workspace and does not reopen a removed path', () => {
  let state = change(legacy, 'create', { name: 'Second' });
  state = change(state, 'bind', { root: '/one' });
  const next = changeWorkspace(state, null, { type: 'removeProject' }, assert.fail);
  assert.equal(next.workspaces.items[1].projects.length, 0);
  assert.equal(state.workspaces.items[1].projects.length, 1);
  assert.equal(next.workspaces.items[0].projects.length, 1);
  const removed = change(next, 'removeWorkspace');
  assert.equal(removed.workspaces.selected, null);
  assert.equal(removed.workspaces.items.length, 1);
  assert.throws(() => change(legacy, 'removeWorkspace'));
});

test('rejects unknown workspace actions, missing IDs and duplicate or blank names', () => {
  const state = change(legacy, 'create', { name: 'Second' });
  for (const name of ['', ' ', ' Second ', 'x'.repeat(61)]) assert.throws(() => change(state, 'create', { name }));
  assert.throws(() => change(state, 'workspace', { id: 'missing' }));
  assert.throws(() => change(state, 'other'));
  assert.equal(state.workspaces.items.length, 2);
});

test('missing and redirected saved paths remain removable but cannot activate a project', () => {
  const state = change(legacy, 'create', { name: 'other' });
  for (const validate of [() => { throw Error('missing'); }, () => '/changed']) {
    const next = changeWorkspace(state, null, { type: 'workspace', id: 'default' }, validate);
    assert.equal(next.root, null);
    assert.equal(next.wslDistro, undefined);
    assert.equal(next.workspaces.selected, 'default');
    assert.equal(next.workspaces.items[0].root, '/one');
    assert.equal(change(next, 'removeProject').workspaces.items[0].projects.length, 0);
    const again = changeWorkspace(change(legacy, 'clear'), null, { type: 'project', root: '/one' }, validate);
    assert.equal(again.root, null);
    assert.equal(change(again, 'project', { root: '/one' }).wslDistro, 'Ubuntu');
    assert.throws(() => change(again, 'project', { root: '/unlisted' }));
    assert.throws(() => changeWorkspace(legacy, null, { type: 'bind', root: '/missing' }, () => { throw Error('missing'); }));
  }
});
