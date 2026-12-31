'use strict';

const { randomUUID } = require('node:crypto');

// Store paths and per-project transport preferences only. An open order,
// process, or authorization must never be copied into a saved workspace.
function workspaces(dev = {}, fallback) {
  if (dev.workspaces) return structuredClone(dev.workspaces);
  const root = dev.root || fallback || null;
  const projects = root ? [{ root, distro: dev.wslDistro }] : [];
  return { selected: 'default', items: [{ id: 'default', name: '', projects, root }] };
}

function changeWorkspace(dev = {}, fallback, action, validate) {
  const book = workspaces(dev, fallback);
  const current = () => book.items.find(w => w.id === book.selected);
  let ws = current();
  if (ws?.root && (dev.root || !dev.workspaces)) {
    const project = ws.projects.find(p => p.root === ws.root);
    if (project) project.distro = dev.wslDistro;
  }
  switch (action.type) {
    case 'create': {
      const name = typeof action.name === 'string' && action.name.trim();
      if (!name || name.length > 60 || book.items.some(w => w.name === name)) throw Error('请填写不重复的工作区名称（最多 60 字）');
      book.selected = randomUUID();
      book.items.push({ id: book.selected, name, projects: [], root: null });
      break;
    }
    case 'project':
      if (!ws?.projects.some(p => p.root === action.root)) throw Error('找不到项目');
      ws.root = action.root;
      break;
    case 'workspace':
      book.selected = action.id || null;
      if (book.selected && !current()) throw Error('找不到工作区');
      break;
    case 'removeWorkspace':
      if (!ws || ws.id === 'default') throw Error('请选择自建工作区');
      book.items.splice(book.items.indexOf(ws), 1);
      book.selected = null;
      break;
    case 'bind': {
      if (!ws) throw Error('请先选择工作区');
      const root = validate(action.root);
      if (!ws.projects.some(p => p.root === root)) ws.projects.push({ root });
      ws.root = root;
      break;
    }
    case 'clear':
    case 'removeProject':
      if (!ws) throw Error('请先选择工作区');
      if (action.type === 'removeProject') ws.projects = ws.projects.filter(p => p.root !== ws.root);
      ws.root = null;
      break;
    default: throw Error('未知工作区操作');
  }
  ws = current();
  let root = ws?.root || null;
  // Keep the saved entry selectable for removal, but never activate a
  // missing path or silently follow a replacement symlink.
  if (root && action.type !== 'bind') {
    try { if (validate(root) !== root) root = null; }
    catch { root = null; }
  }
  const next = { ...dev, workspaces: book, root };
  delete next.pendingWsl;
  delete next.wslDistro;
  const distro = ws?.projects.find(p => p.root === root)?.distro;
  if (distro) next.wslDistro = distro;
  return next;
}

module.exports = { workspaces, changeWorkspace };
