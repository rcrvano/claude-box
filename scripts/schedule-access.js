'use strict';
// Owner-managed capabilities. Only the scheduler constructs a policy; no session ID or
// tool argument is accepted as evidence that a caller belongs to a scheduled run.
const path = require('path');
const fs = require('fs');
const FILES = { id: 'files', name: 'Read workspace files', detail: 'Read regular files inside this schedule’s folder. Secret-file protection still applies.' };
const BROWSER = { id: 'browser', name: 'Use signed-in browser', detail: 'Can read, click and type across signed-in sites. No unsafe browser scripts.' };
const CHECK = 'mcp__schedule__vault_check';
const defaults = [FILES, BROWSER];
const unique = list => [...new Map(list.map(p => [p.id, p])).values()];

function permissions(s, vault) {
  const catalog = vault?.catalog(), tokens = (catalog?.keys || []).filter(k => k.kind === 'token').map(k => k.name);
  const valid = p => !(p.operation || p.url) || vault?.scheduleOperation(p)?.id === p.id;
  const items = unique([...defaults, ...(s.requests || []), ...(s.grants || [])]).filter(valid);
  const ids = (s.grants || []).filter(valid).map(p => p.id);
  return { revision: s.revision || 0, items, ids, tokens, profiles: require('./vault-profiles').list(), credentials: (catalog?.keys || []).map(({name,kind}) => ({name,kind})), unlocked: !!catalog?.unlocked };
}
function approved(s, o, vault) {
  if (o.revision !== (s.revision || 0)) throw new Error('This schedule changed. Reopen Permissions and review it again.');
  const { items } = permissions(s, vault);
  if (!Array.isArray(o.ids) || o.ids.length > 64) throw new Error('Invalid permissions');
  if (Array.isArray(o.checks)) for (const spec of o.checks.slice(0, 64)) {
    const check = spec && vault?.scheduleOperation(spec);
    if (check) items.push(check);
  }
  return [...new Set(o.ids)].map(id => {
    const item = items.find(p => p.id === id);
    if (!item || (item.operation && vault.scheduleOperation(item)?.id !== id)) throw new Error('Unknown or outdated permission. Test again.');
    return item;
  });
}
function fileAccess(dir, name, file) {
  if (typeof file !== 'string' || !file || file.includes('\0')) return null;
  const full = path.resolve(dir, file);
  if (!full.startsWith(dir + path.sep)) return null;
  try {
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(full) !== full) return null;
    if (full === path.join(dir, 'STATE.md')) return true;
    return name === 'Read' ? FILES : null;
  } catch (_) { return null; }
}
function capability(name, input, dir, vault) {
  if (['ToolSearch', 'mcp__claude-box__vault_list'].includes(name)) return true;
  if (['Read', 'Edit', 'Write'].includes(name)) return fileAccess(dir, name, input.file_path);
  if (name === CHECK) return vault?.scheduleOperation(input);
  if (name.startsWith('mcp__playwright__')) return /run_code|unsafe/.test(name) ? null : BROWSER;
  if (/^mcp__(?!claude-box__|schedule__)[a-zA-Z0-9_-]+__[a-zA-Z0-9_-]+$/.test(name) && name.length <= 160) {
    const [server, ...tool] = name.slice(5).split('__');
    return { id: name, name: server + ' · ' + tool.join('__').replace(/_/g, ' '), detail: name + ' · All arguments and destinations, including writes supported by this tool.' };
  }
  return null;
}
function createAccess(s, run, folder, vault, current, save) {
  const dir = fs.realpathSync(folder), generation = s.generation, initial = new Set((s.grants || []).map(p => p.id));
  const controller = new AbortController();
  function block(name, reason) {
    if (!run.blocked && !run.end) {
      run.blocked = String(name).slice(0, 160);
      if (reason) run.reason = reason;
      save();
    }
    return false;
  }
  function authorize(name, input = {}, execute = false) {
    const live = current();
    if (controller.signal.aborted || run.end) return false;
    if (!live || live.generation !== generation) return block(name, 'The schedule changed. Start a new run.');
    const p = capability(name, input || {}, dir, vault);
    if (!p) return block(name, name === CHECK ? 'Invalid Vault operation. Check the credential type, namespace, field or exact HTTPS address.' : null);
    if (p === true) return !run.blocked;
    if (!initial.has(p.id) || !live.grants?.some(g => g.id === p.id)) {
      if (run.missing.some(item => item.id === p.id) || run.missing.length >= 32) return false;
      run.missing.push(p);
      live.requests = unique([p, ...(live.requests || [])]).slice(0, 64);
      if (run.blocked) { save(); return false; }
      return block(name, 'Missing permission: ' + p.name + '. Review access in Permissions.');
    }
    if (run.blocked) return false;
    if (p.operation && !vault.catalog().unlocked) return block(name, 'Vault is locked. Unlock it and retry.');
    // A Vault check is revalidated inside the in-process handler, immediately before dispatch.
    if ((!p.operation || execute) && !run.used.some(g => g.id === p.id)) { run.used.push(p); save(); }
    return p;
  }
  return {
    allow: (name, input) => !!authorize(name, input),
    async check(input) {
      const op = authorize(CHECK, input, true);
      if (!op) throw new Error('Scheduled check denied.');
      try { return await vault.scheduleCheck(op, controller.signal); }
      catch (_) { block(CHECK, 'Vault operation failed. Check the credential, scope and service.'); throw new Error('Vault check failed.'); }
    },
    close() { controller.abort(); run.turnDone = true; },
  };
}
module.exports = { permissions, approved, createAccess };
