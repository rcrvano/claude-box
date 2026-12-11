'use strict';
// Vault: the owner's keys (tokens, whole env files, other files) with a description of each, which
// sessions may ask for and only the owner can hand out.
//
// Every session runs as the same user as this server and can read any file it can, so the vault
// is ENCRYPTED: AES-256-GCM per item, the key derived (scrypt) from a vault password of its own
// (not the web login, not the signing key's). The password is typed in the launcher after each
// start; the key then lives only in this process's memory. On disk a session sees the catalog
// (names, descriptions, where a key usually goes) and ciphertext.
//
// Sessions (cb-mcp.js tools, through /chat/api/vault/*, the API token's only door) can
//   catalog()                         list what exists, never a value
//   request({session, name, ...})     ask for one: it waits until the owner decides in the
//                                     launcher (Allow once / Allow for this session / Deny)
// and an allowed key is WRITTEN BY THIS SERVER to the path the request named (mode 600), never
// returned: a value in a tool result would land in the transcript and go to the model provider.
// The owner's own routes (/vault/*, browser login only) add, edit, reveal, remove and decide.
//
// Files: ~/.claude/web-vault.json (catalog + ciphertext), ~/.claude/web-vault-log.json (decisions).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const HOME = process.env.HOME || '/home/node';
const FILE = process.env.WEB_VAULT_FILE || path.join(HOME, '.claude', 'web-vault.json');
const LOG = process.env.WEB_VAULT_LOG || path.join(HOME, '.claude', 'web-vault-log.json');
const ROOTS = (process.env.WEB_VAULT_ROOTS || '/workspace:/tmp').split(':').filter(Boolean);
const WAIT_MS = Number(process.env.WEB_VAULT_WAIT_MS) || 10 * 60 * 1000;   // a request waits this long
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 << 20 };
const CHECK = 'claude-box-vault';
const KINDS = new Set(['token', 'env', 'file']);
const MAX_VALUE = 1 << 20;
const LOG_MAX = 300;

let key = null;                      // the derived key while unlocked
let reqSeq = 0;
const pending = new Map();           // request id -> {id, session, title, item, reason, path, at, exists, ignored, resolve}
const grants = new Map();            // session -> Set(item id): "Allow for this session"
let resolveTitle = (s) => s;         // session id -> a readable name (set by the sidecar)

// ---------- storage ----------
function readStore() {
  try { const o = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (o && o.v === 1) return o; } catch (_) {}
  return null;
}
function writeStore(o) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(o, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}
function derive(password, salt) {
  return crypto.scryptSync(String(password), Buffer.from(salt, 'base64'), 32, SCRYPT);
}
function seal(k, text, aad) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k, iv);
  c.setAAD(Buffer.from(aad));
  const data = Buffer.concat([c.update(Buffer.from(String(text), 'utf8')), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}
function open(k, box, aad) {
  const d = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(box.iv, 'base64'));
  d.setAAD(Buffer.from(aad)); d.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()]).toString('utf8');
}
const meta = (it) => ({ id: it.id, name: it.name, kind: it.kind, description: it.description || '', project: it.project || '',
  target: it.target || '', envName: it.envName || '', updatedAt: it.updatedAt || 0 });

// ---------- the owner's side ----------
function state() {
  const s = readStore();
  return { exists: !!s, unlocked: !!key, items: s ? s.items.map(meta) : [],
    requests: [...pending.values()].map((r) => ({ id: r.id, session: r.session, title: r.title, item: meta(r.item), reason: r.reason,
      path: r.path, at: r.at, exists: r.exists, ignored: r.ignored })),
    grants: [...grants].map(([session, set]) => ({ session, title: resolveTitle(session), items: [...set] })) };
}
function setup(o) {
  if (readStore()) throw new Error('the vault already exists');
  const pw = String((o && o.password) || '');
  if (pw.length < 8) throw new Error('the vault password needs at least 8 characters');
  const salt = crypto.randomBytes(16).toString('base64'), k = derive(pw, salt);
  writeStore({ v: 1, kdf: Object.assign({ salt }, SCRYPT), check: seal(k, CHECK, 'check'), items: [] });
  key = k;
  return state();
}
function unlock(o) {
  const s = readStore();
  if (!s) throw new Error('no vault yet');
  let k; try { k = derive(String((o && o.password) || ''), s.kdf.salt); } catch (_) { throw new Error('wrong password'); }
  try { if (open(k, s.check, 'check') !== CHECK) throw new Error(); } catch (_) { throw new Error('wrong password'); }
  key = k;
  return state();
}
function lock() { key = null; return state(); }
function need() { if (!key) throw new Error('the vault is locked'); }

function put(o) {
  need();
  const s = readStore(); if (!s) throw new Error('no vault yet');
  o = o || {};
  const name = String(o.name || '').trim().slice(0, 120);
  if (!name) throw new Error('a name is required');
  const kind = KINDS.has(o.kind) ? o.kind : 'token';
  const envName = String(o.envName || '').trim();
  if (kind === 'token' && envName && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) throw new Error('not a variable name: ' + envName);
  let it = o.id ? s.items.find((x) => x.id === o.id) : null;
  if (s.items.some((x) => x.name.toLowerCase() === name.toLowerCase() && (!it || x.id !== it.id))) throw new Error('a key with this name exists');
  if (!it) { it = { id: crypto.randomBytes(8).toString('hex') }; s.items.push(it); }
  Object.assign(it, { name, kind, description: String(o.description || '').slice(0, 4000), project: String(o.project || '').slice(0, 200),
    target: String(o.target || '').trim().slice(0, 400), envName: kind === 'token' ? envName : '', updatedAt: Date.now() });
  if (typeof o.value === 'string') {                         // an edit without a value keeps the old one
    if (o.value.length > MAX_VALUE) throw new Error('the value is over 1 MB');
    it.box = seal(key, o.value, it.id);
  }
  if (!it.box) throw new Error('a value is required');
  writeStore(s);
  return meta(it);
}
function reveal(id) {
  need();
  const s = readStore(), it = s && s.items.find((x) => x.id === id);
  if (!it) throw new Error('no such key');
  return { value: open(key, it.box, it.id) };
}
function remove(id) {
  const s = readStore(); if (!s) throw new Error('no vault yet');
  s.items = s.items.filter((x) => x.id !== id);
  writeStore(s);
  for (const set of grants.values()) set.delete(id);
  return state();
}
function revoke(session, id) {
  const set = grants.get(session);
  if (set) { if (id) set.delete(id); else set.clear(); if (!set.size) grants.delete(session); }
  return state();
}

// ---------- the log ----------
function logRead() { try { const a = JSON.parse(fs.readFileSync(LOG, 'utf8')); return Array.isArray(a) ? a : []; } catch (_) { return []; } }
function logAdd(e) {
  const a = logRead(); a.push(Object.assign({ at: Date.now() }, e));
  try { fs.writeFileSync(LOG, JSON.stringify(a.slice(-LOG_MAX)), { mode: 0o600 }); } catch (_) {}
}
function log() { return logRead().slice().reverse(); }

// ---------- sessions: the catalog and a request ----------
function catalog() {
  const s = readStore();
  return { unlocked: !!key, keys: s ? s.items.map((it) => ({ name: it.name, kind: it.kind, description: it.description || '',
    project: it.project || '', defaultPath: it.target || '', envName: it.envName || '' })) : [] };
}
function find(name) {
  const s = readStore(); if (!s) return null;
  const n = String(name || '').trim().toLowerCase();
  return s.items.find((x) => x.name.toLowerCase() === n) || s.items.find((x) => x.id === name) || null;
}
const under = (p, roots) => roots.some((r) => p === r || p.startsWith(r.replace(/\/+$/, '') + '/'));
// where the key goes: the request's path, else the key's usual place, relative to the session's
// folder; only under the workspace or /tmp, and never through a symlink out of them
function targetPath(it, reqPath, cwd) {
  const raw = String(reqPath || it.target || '').trim();
  if (!raw) throw new Error('say where to put it (path), the key has no usual place');
  const p = path.resolve(cwd || '/workspace', raw);
  if (!under(p, ROOTS)) throw new Error('the path must be under ' + ROOTS.join(' or '));
  let dir = path.dirname(p);
  while (!fs.existsSync(dir)) dir = path.dirname(dir);
  if (!under(fs.realpathSync(dir), ROOTS.map((r) => { try { return fs.realpathSync(r); } catch (_) { return r; } }))) throw new Error('the path leads out of ' + ROOTS.join(' or '));
  try { if (fs.lstatSync(p).isSymbolicLink()) throw new Error('the path is a symlink'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return p;
}
// is the file kept out of git? (null: not in a repo)
function gitIgnored(p) {
  let dir = path.dirname(p);
  while (!fs.existsSync(dir)) dir = path.dirname(dir);
  return new Promise((res) => execFile('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { timeout: 5000 }, (e) => {
    if (e) { res(null); return; }
    execFile('git', ['-C', dir, 'check-ignore', '-q', '--no-index', p], { timeout: 5000 }, (e2) => res(!e2));
  }));
}
// token: the line NAME=value in an env file (added or replaced); env / file: the whole file
function deliver(it, p) {
  const value = open(key, it.box, it.id);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  let text = value;
  if (it.kind === 'token') {
    const name = it.envName || it.name.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase();
    const line = name + '=' + (/[\s#"'$`\\]/.test(value) ? JSON.stringify(value) : value);
    let old = ''; try { old = fs.readFileSync(p, 'utf8'); } catch (_) {}
    const re = new RegExp('^(export\\s+)?' + name + '=.*$', 'm');
    text = re.test(old) ? old.replace(re, line) : old + (old && !old.endsWith('\n') ? '\n' : '') + line + '\n';
  }
  fs.writeFileSync(p, text, { mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch (_) {}
}
async function request(o) {
  o = o || {};
  const session = String(o.session || '').trim();
  if (!session) throw new Error('no session id (CB_SESSION)');
  const it = find(o.name);
  if (!it) throw new Error('no key named "' + String(o.name || '') + '" in the vault; vault_list shows the names');
  const p = targetPath(it, o.path, o.cwd);
  const ignored = await gitIgnored(p);
  const done = (how) => {
    deliver(it, p);
    logAdd({ session, title: resolveTitle(session), key: it.name, path: p, decision: how, reason: String(o.reason || '').slice(0, 500) });
    return { ok: true, written: p, kind: it.kind, decision: how,
      note: ignored === false ? 'WARNING: this file is not git-ignored; do not commit it' : '' };
  };
  const g = grants.get(session);
  if (g && g.has(it.id) && key) return done('session (granted before)');
  const r = { id: String(++reqSeq) + '-' + crypto.randomBytes(3).toString('hex'), session, title: resolveTitle(session), item: it,
    reason: String(o.reason || '').slice(0, 500), path: p, at: Date.now(), exists: fs.existsSync(p), ignored };
  const answer = await new Promise((resolve) => {
    r.resolve = resolve; pending.set(r.id, r);
    r.timer = setTimeout(() => resolve('timeout'), WAIT_MS);
  });
  clearTimeout(r.timer); pending.delete(r.id);
  if (answer === 'deny' || answer === 'timeout') {
    logAdd({ session, title: r.title, key: it.name, path: p, decision: answer, reason: r.reason });
    return { ok: false, decision: answer, error: answer === 'deny' ? 'the owner denied access to "' + it.name + '"' : 'no answer from the owner within ' + Math.round(WAIT_MS / 60000) + ' min' };
  }
  if (answer === 'session') { if (!grants.has(session)) grants.set(session, new Set()); grants.get(session).add(it.id); }
  return done(answer);
}
// the owner's answer to a pending request: once | session | deny
function decide(id, how) {
  const r = pending.get(String(id || ''));
  if (!r) throw new Error('no such request (answered or timed out)');
  if (!['once', 'session', 'deny'].includes(how)) throw new Error('once, session or deny');
  if (how !== 'deny') need();
  r.resolve(how);
  return { ok: true };
}

function init(o) { if (o && typeof o.title === 'function') resolveTitle = o.title; }
function _reset() { key = null; pending.clear(); grants.clear(); }

module.exports = { init, state, setup, unlock, lock, put, reveal, remove, revoke, log, catalog, request, decide, _reset, FILE };
