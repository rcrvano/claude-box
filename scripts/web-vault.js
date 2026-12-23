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
// Every path written is recorded (web-vault-written.json) so cb-guard.js keeps sessions from
// reading it back. A key marked "run only" is never written for a session at all:
//   run({session, keys, command, cwd, reason})  the owner sees the exact command and allows it once,
//                                     or this command for the session, or denies; the server runs it
//                                     with the keys in its environment (file keys: a temporary file
//                                     the variable points at, removed after) and returns the output
//                                     with every value masked.
// The owner's own routes (/vault/*, browser login only) add, edit, reveal, remove and decide.
//
// Files: ~/.claude/web-vault.json (catalog + ciphertext), ~/.claude/web-vault-log.json (decisions).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { execFile, spawn } = require('child_process');

const HOME = process.env.HOME || '/home/node';
const FILE = process.env.WEB_VAULT_FILE || path.join(HOME, '.claude', 'web-vault.json');
const LOG = process.env.WEB_VAULT_LOG || path.join(HOME, '.claude', 'web-vault-log.json');
const WRITTEN = process.env.WEB_VAULT_WRITTEN || path.join(HOME, '.claude', 'web-vault-written.json');
const RUN_MAX_MS = 30 * 60 * 1000, OUT_KEEP = 60000;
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
const runGrants = new Map();        // session -> Set(command fingerprint): "Allow this command for this session"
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
  target: it.target || '', envName: it.envName || '', runOnly: !!it.runOnly, updatedAt: it.updatedAt || 0 });

// ---------- the owner's side ----------
function state() {
  const s = readStore();
  return { exists: !!s, unlocked: !!key, items: s ? s.items.map(meta) : [],
    requests: [...pending.values()].map((r) => ({ id: r.id, type: r.type || 'file', session: r.session, title: r.title, item: meta(r.item), reason: r.reason,
      path: r.path, at: r.at, exists: r.exists, ignored: r.ignored, command: r.command, cwd: r.cwd, keys: r.keys })),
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
  if (kind !== 'env' && envName && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) throw new Error('not a variable name: ' + envName);
  let it = o.id ? s.items.find((x) => x.id === o.id) : null;
  if (s.items.some((x) => x.name.toLowerCase() === name.toLowerCase() && (!it || x.id !== it.id))) throw new Error('a key with this name exists');
  if (!it) { it = { id: crypto.randomBytes(8).toString('hex') }; s.items.push(it); }
  Object.assign(it, { name, kind, description: String(o.description || '').slice(0, 4000), project: String(o.project || '').slice(0, 200),
    target: String(o.target || '').trim().slice(0, 400), envName: kind !== 'env' ? envName : '',
    runOnly: o.runOnly === undefined ? (it.runOnly === undefined ? true : !!it.runOnly) : !!o.runOnly, updatedAt: Date.now() });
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
  if (!id) runGrants.delete(session);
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
  return { unlocked: !!key, operations: profiles.list().map(({id,title,input}) => ({ id, title, input })), keys: s ? s.items.map((it) => ({ name: it.name, kind: it.kind, description: it.description || '',
    project: it.project || '', defaultPath: it.target || '', envName: it.envName || '', runOnly: !!it.runOnly })) : [] };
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
  markWritten(p, it.name);
}
// the paths the Vault put keys in: cb-guard.js denies sessions reading them
function markWritten(p, name) {
  let a = []; try { a = JSON.parse(fs.readFileSync(WRITTEN, 'utf8')); if (!Array.isArray(a)) a = []; } catch (_) {}
  a = a.filter((x) => x && x.path !== p && fs.existsSync(x.path));
  a.push({ path: p, key: name, at: Date.now() });
  try { fs.writeFileSync(WRITTEN, JSON.stringify(a.slice(-500)), { mode: 0o600 }); } catch (_) {}
}
async function request(o) {
  o = o || {};
  const session = String(o.session || '').trim();
  if (!session) throw new Error('no session id (CB_SESSION)');
  const it = find(o.name);
  if (!it) throw new Error('no key named "' + String(o.name || '') + '" in the vault; vault_list shows the names');
  if (it.runOnly) throw new Error('"' + it.name + '" is run only: it is never written to a file. Use vault_run to run the command that needs it');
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
// ---------- sessions: a command run with keys ----------
// "KEY=value" lines of an env file (export, quotes and comments handled)
function parseEnv(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (/^"/.test(v)) { const q = /^"((?:[^"\\]|\\.)*)"/.exec(v); try { v = q ? JSON.parse('"' + q[1] + '"') : v.slice(1); } catch (_) { v = q ? q[1] : v.slice(1); } }
    else if (/^'/.test(v)) { const q = /^'([^']*)'/.exec(v); v = q ? q[1] : v.slice(1); }
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}
const varName = (it, suffix) => it.envName || (it.name.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase().replace(/^(\d)/, '_$1') + (suffix || ''));
// the environment and the values to mask for these keys; file keys go to a private temp folder
function runEnv(items) {
  const env = {}, secrets = [];
  let dir = '';
  for (const it of items) {
    const value = open(key, it.box, it.id);
    if (it.kind === 'env') { const e = parseEnv(value); Object.assign(env, e); secrets.push(...Object.entries(e)); }
    else if (it.kind === 'token') { env[varName(it)] = value; secrets.push([varName(it), value]); }
    else {
      if (!dir) { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-vault-run-')); fs.chmodSync(dir, 0o700); }
      const f = path.join(dir, it.name.replace(/[^\w.-]+/g, '_'));
      fs.writeFileSync(f, value, { mode: 0o600 });
      env[varName(it, '_FILE')] = f;
      for (const l of value.split(/\r?\n/)) if (l.trim().length >= 12) secrets.push([varName(it, '_FILE'), l.trim()]);
    }
  }
  return { env, secrets, dir };
}
// every value, and its base64 / URL-encoded forms, out of the output
function mask(text, secrets) {
  let out = String(text);
  const list = [];
  for (const [name, v] of secrets) {
    const s = String(v || '');
    if (s.length < 4) continue;
    const b = Buffer.from(s).toString('base64');
    for (const form of new Set([s, b, b.replace(/=+$/, ''), encodeURIComponent(s)])) if (form.length >= 4) list.push([form, name]);
  }
  list.sort((a, b) => b[0].length - a[0].length);
  for (const [form, name] of list) out = out.split(form).join('[vault:' + name + ']');
  return out;
}
function runBaseEnv() {
  const e = Object.assign({}, process.env);
  delete e.WEB_TERMINAL_PASSWORD; delete e.NGROK_AUTHTOKEN;
  return e;
}
function execRun(items, command, cwd, timeoutMs) {
  const { env, secrets, dir } = runEnv(items);
  return new Promise((resolve) => {
    let out = '', size = 0, done = false;
    const ch = spawn('bash', ['-lc', command], { cwd, env: Object.assign(runBaseEnv(), env), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const keep = (d) => { size += d.length; out += d.toString('utf8'); if (out.length > OUT_KEEP * 4) out = out.slice(-OUT_KEEP * 2); };
    ch.stdout.on('data', keep); ch.stderr.on('data', keep);
    const t = setTimeout(() => { try { process.kill(-ch.pid, 'SIGKILL'); } catch (_) {} out += '\n[vault_run: stopped after ' + Math.round(timeoutMs / 60000) + ' min]'; }, timeoutMs);
    const end = (code) => {
      if (done) return; done = true;
      clearTimeout(t);
      if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
      let text = mask(out, secrets);
      if (text.length > OUT_KEEP) text = '[... ' + (text.length - OUT_KEEP) + ' characters cut ...]\n' + text.slice(-OUT_KEEP);
      resolve({ exit: code, output: text, bytes: size });
    };
    ch.on('error', (e) => { out += String(e.message); end(127); });
    ch.on('close', (code, sig) => end(code === null ? (sig || 'killed') : code));
  });
}
function runFingerprint(ids, command, cwd) { return crypto.createHash('sha256').update(JSON.stringify([ids.slice().sort(), command, cwd])).digest('hex'); }
async function run(o) {
  o = o || {};
  const session = String(o.session || '').trim();
  if (!session) throw new Error('no session id (CB_SESSION)');
  const command = String(o.command || '').trim();
  if (!command) throw new Error('command is required');
  if (command.length > 4000) throw new Error('the command is over 4000 characters');
  const names = (Array.isArray(o.keys) ? o.keys : [o.keys]).map((x) => String(x || '').trim()).filter(Boolean);
  if (!names.length) throw new Error('keys is required: the names from vault_list');
  const items = names.map((n) => { const it = find(n); if (!it) throw new Error('no key named "' + n + '" in the vault; vault_list shows the names'); return it; });
  const cwd = path.resolve(String(o.cwd || '/workspace'));
  if (!under(cwd, ROOTS) || !fs.existsSync(cwd)) throw new Error('the folder must exist under ' + ROOTS.join(' or '));
  const timeoutMs = Math.min(RUN_MAX_MS, Math.max(10000, (Number(o.timeout) || 600) * 1000));
  const reason = String(o.reason || '').slice(0, 500), title = resolveTitle(session);
  const fp = runFingerprint(items.map((x) => x.id), command, cwd);
  const keyNames = items.map((x) => x.name).join(', ');
  const go = async (how) => {
    need();
    const r = await execRun(items, command, cwd, timeoutMs);
    logAdd({ session, title, key: keyNames, command, path: cwd, decision: how + ' · exit ' + r.exit, reason });
    return Object.assign({ ok: true, decision: how }, r);
  };
  const g = runGrants.get(session);
  if (g && g.has(fp) && key) return go('session (granted before)');
  const r = { id: String(++reqSeq) + '-' + crypto.randomBytes(3).toString('hex'), type: 'run', session, title,
    item: { id: 'run', name: keyNames, kind: 'run' }, keys: items.map((x) => x.name), command, cwd, reason, at: Date.now() };
  const answer = await new Promise((resolve) => {
    r.resolve = resolve; pending.set(r.id, r);
    r.timer = setTimeout(() => resolve('timeout'), WAIT_MS);
  });
  clearTimeout(r.timer); pending.delete(r.id);
  if (answer === 'deny' || answer === 'timeout') {
    logAdd({ session, title, key: keyNames, command, path: cwd, decision: answer, reason });
    return { ok: false, decision: answer, error: answer === 'deny' ? 'the owner denied running this command' : 'no answer from the owner within ' + Math.round(WAIT_MS / 60000) + ' min' };
  }
  if (answer === 'session') { if (!runGrants.has(session)) runGrants.set(session, new Set()); runGrants.get(session).add(fp); }
  return go(answer);
}

// Both paths resolve the approved operation again at dispatch. Interactive calls never
// inherit schedule grants, even when they share a folder or a session identifier.
const operations = require('./vault-operations');
const profiles = require('./vault-profiles');
function scheduleOperation(spec, item = typeof spec?.key === 'string' && find(spec.key)) {
  if (!item) return null;
  if (typeof spec.operation === 'string' && spec.operation.startsWith('installed:')) {
    return profiles.describe(profiles.load(spec.operation.slice(10)),item,spec);
  }
  return operations.describe(item, spec);
}
async function scheduleCheck(op, signal) {
  need();
  const item = find(op.key), checked = scheduleOperation(op, item);
  if (!checked || checked.id !== op.id) throw new Error('Vault operation changed');
  let value = open(key, item.box, item.id);
  if (checked.operation.startsWith('installed:')) {
    return profiles.execute(checked, item, item.kind === 'env' ? parseEnv(value) : value, signal);
  }
  if (item.kind === 'env') {
    const entries = parseEnv(value);
    if (!Object.hasOwn(entries, checked.variable)) throw new Error('Missing Vault variable');
    value = entries[checked.variable];
  }
  if (!value) throw new Error('Missing Vault credential');
  if (checked.operation !== 'status') return operations.execute(checked, value, signal);
  const started = Date.now(), timeout = AbortSignal.timeout(15000);
  const response = await fetch(checked.url, { method: 'GET', redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { Authorization: 'Bearer ' + value } });
  const result = { status: response.status, elapsedMs: Date.now() - started };
  await response.body?.cancel();
  return result;
}

async function operation(o) {
  const op = scheduleOperation(o), session = String(o?.session || '').trim();
  if (!session || !op) throw new Error('Invalid Vault operation');
  const title = resolveTitle(session), command = [op.name, op.detail, op.url].filter(Boolean).join(' · ');
  const r = { id: crypto.randomUUID(), type: 'operation', item: { name: op.key }, session, title, command,
    reason: String(o.reason || '').slice(0, 500), keys: [op.key], at: Date.now() };
  const decision = await new Promise(resolve => {
    r.resolve = resolve; pending.set(r.id, r); r.timer = setTimeout(() => resolve('timeout'), WAIT_MS);
  });
  clearTimeout(r.timer); pending.delete(r.id);
  logAdd({session,title,key:op.key,command,decision});
  if (decision !== 'once') return {ok:false,error:'Vault operation not approved'};
  try { return { ok:true, result:await scheduleCheck(op) }; }
  catch (_) { throw new Error('Vault operation failed. Check the credential, scope and service.'); }
}

// the owner's answer to a pending request: once | session | deny (a run: session = this command)
function decide(id, how) {
  const r = pending.get(String(id || ''));
  if (!r) throw new Error('no such request (answered or timed out)');
  if (r.type === 'operation' && how === 'session') throw new Error('Operations require one-time confirmation');
  if (!['once', 'session', 'deny'].includes(how)) throw new Error('once, session or deny');
  if (how !== 'deny') need();
  r.resolve(how);
  return { ok: true };
}

function init(o) { if (o && typeof o.title === 'function') resolveTitle = o.title; }
function _reset() { key = null; pending.clear(); grants.clear(); runGrants.clear(); }

module.exports = { init, operation, scheduleOperation, scheduleCheck, state, setup, unlock, lock, put, reveal, remove, revoke, log, catalog, request, run, decide, mask, parseEnv, _reset, FILE, WRITTEN };
