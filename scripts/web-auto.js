'use strict';
// Schedules (web-auto.js): prompts that run on their own, e.g. "every 15 minutes check Slack and
// the calendar" or "weekdays at 9 write me a digest". Served at /auto by web-sidecar.js.
//
// - Every run is a NEW chat session (web-chat.js apiNew) in the schedule's own folder
//   /workspace/automations/<slug>/. Nothing piles up in one context: what a run must remember
//   for the next one it keeps in that folder (STATE.md, its own files), as the run rules say.
// - The run's last line says how it went: [quiet] (nothing for the owner) or [attention].
//   Runs live in Schedules, never in the sidebar. Findings can still reach the Inbox.
//   A run that needs an interactive decision stops instead of occupying a slot indefinitely.
// - One run of a schedule at a time, at most MAX_RUNNING runs of all schedules at once. A slot
//   missed while the box was down runs once when it is back (a daily one only if < CATCHUP_H late).
// - A schedule a session makes (cb-mcp schedule_create) starts switched off: the owner turns it on.
//
// Files: ~/.claude/web-schedules.json {schedules: [...], runs: {<id>: [newest first]}}.
const fs = require('fs');
const access = require('./schedule-access');
const { randomUUID } = require('crypto');
const path = require('path');

const HOME = process.env.HOME || '/home/node';
const FILE = process.env.WEB_SCHEDULES_FILE || path.join(HOME, '.claude', 'web-schedules.json');
const ROOT = process.env.WEB_SCHEDULES_DIR || path.join(process.env.WORKSPACE_DIR || '/workspace', 'automations');
const TZ = process.env.HOST_TZ || process.env.TZ || 'UTC';
const ENABLED = process.env.WEB_SCHEDULES !== '0';
const TICK_MS = 20000;
const MAX_RUNNING = 2, RUNS_KEEP = 200, MAX_RUN_MIN = 15, CATCHUP_H = 6;
const EVERY = [15, 20, 30, 60, 120, 240];          // minutes
const KINDS = ['minutes', 'daily', 'weekdays'];

function log(...a) { console.error('[schedules]', ...a); }
const clip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; };

let deps = null;          // {apiNew, apiStatus, stop}
let now = () => Date.now();
let state = { schedules: [], runs: {} };
let timer = null, ticking = null;

function load() {
  try { const o = JSON.parse(fs.readFileSync(FILE, 'utf8')); state = { schedules: Array.isArray(o.schedules) ? o.schedules : [], runs: o.runs && typeof o.runs === 'object' ? o.runs : {} }; }
  catch (_) { state = { schedules: [], runs: {} }; }
}
function save() {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, FILE);
}

// ---------- time in the host's zone ----------
const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
function local(ms) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short' }).formatToParts(new Date(ms))) parts[p.type] = p.value;
  const min = (parseInt(parts.hour, 10) % 24) * 60 + parseInt(parts.minute, 10);
  return { date: `${parts.year}-${parts.month}-${parts.day}`, min, dow: DOW[parts.weekday] };
}
const hm = (s) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim()); return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null; };
const fmtHM = (min) => String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0');

// The slot a schedule is in at `ms`: a key that changes once per due run, or null when it is
// outside its days/hours. {key, late} — late: minutes since the slot began.
function slotAt(s, ms) {
  const t = local(ms);
  const workday = t.dow >= 1 && t.dow <= 5;
  if (s.kind === 'minutes') {
    if (s.weekdays && !workday) return null;
    const from = hm(s.from), to = hm(s.to);
    if (from != null && to != null && from !== to) {
      const inside = from < to ? t.min >= from && t.min < to : t.min >= from || t.min < to;
      if (!inside) return null;
    }
    const n = s.every || 15, base = from != null && to != null && from !== to ? from : 0;
    const k = Math.floor(((t.min - base + 1440) % 1440) / n);
    return { key: t.date + '#' + k, late: ((t.min - base + 1440) % 1440) - k * n };
  }
  if (s.kind === 'weekdays' && !workday) return null;
  const at = hm(s.at); if (at == null || t.min < at) return null;
  return { key: t.date, late: t.min - at };
}
// the next time the schedule runs after `ms` (minute steps, at most 8 days ahead)
function nextRun(s, ms) {
  if (!s.enabled) return null;
  let t = Math.ceil(ms / 60000) * 60000;
  for (let i = 0; i < 8 * 1440; i++, t += 60000) {
    const sl = slotAt(s, t);
    if (sl && sl.key !== s.lastSlot) return t;
  }
  return null;
}
function whenText(s) {
  if (s.kind === 'minutes') {
    const n = s.every || 15, e = n % 60 ? 'every ' + n + ' min' : n === 60 ? 'every hour' : 'every ' + (n / 60) + ' h';
    const h = hm(s.from) != null && hm(s.to) != null && s.from !== s.to ? ', ' + s.from + '–' + s.to : '';
    return e + h + (s.weekdays ? ', weekdays' : '');
  }
  return (s.kind === 'weekdays' ? 'weekdays at ' : 'every day at ') + s.at;
}

// ---------- schedules ----------
function slugify(name) {
  const base = String(name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'schedule';
  let s = base, i = 2;
  while (state.schedules.some((x) => x.slug === s)) s = base + '-' + i++;
  return s;
}
// a schedule from user input: throws on what cannot run
function clean(o, prev) {
  o = o || {};
  const name = String(o.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const prompt = String(o.prompt || '').trim().slice(0, 20000);
  if (!name) throw new Error('Name it');
  if (!prompt) throw new Error('Say what to do');
  const kind = KINDS.includes(o.kind) ? o.kind : 'minutes';
  const s = { name, prompt, kind, model: String(o.model || '').slice(0, 120) };
  if (kind === 'minutes') {
    s.every = EVERY.includes(+o.every) ? +o.every : 15;
    s.from = hm(o.from) != null ? fmtHM(hm(o.from)) : '';
    s.to = hm(o.to) != null ? fmtHM(hm(o.to)) : '';
    s.weekdays = !!o.weekdays;
  } else {
    if (hm(o.at) == null) throw new Error('Pick a time, like 09:00');
    s.at = fmtHM(hm(o.at));
  }
  return Object.assign({}, prev || {}, s);
}
function view(s) {
  const runs = state.runs[s.id] || [];
  const today = local(now()).date;
  const todays = runs.filter((r) => local(r.at).date === today);
  // This view also goes to schedule_list. Keep permission details on the owner routes.
  const { grants, requests, generation, revision, ...fields } = s;
  const { missing, used, prompt, ...last } = runs[0] || {};
  return Object.assign({}, fields, { revision: revision || 0,
    when: whenText(s), next: nextRun(s, now()), folder: path.join(ROOT, s.slug),
    last: runs.length ? last : null, running: runs.some((r) => r.state === 'running' || r.state === 'waiting'),
    today: { runs: todays.length, found: todays.filter((r) => r.state === 'found').length,
      cost: Math.round(todays.reduce((a, r) => a + (r.cost || 0), 0) * 1000) / 1000 },
  });
}
function list() {
  return { enabled: ENABLED && !!deps, tz: TZ, every: EVERY, schedules: state.schedules.map(view) };
}
function find(id) {
  const s = state.schedules.find((x) => x.id === id);
  if (!s) throw new Error('no such schedule');
  return s;
}
// the slot the schedule is in now counts as done: a new or edited schedule waits for its next
// slot instead of firing at once ("Run now" is there for that)
function skipCurrent(s) { const sl = slotAt(s, now()); if (sl) s.lastSlot = sl.key; }

function create(o, opts) {
  opts = opts || {};
  const s = clean(o);
  s.id = 's' + now().toString(36) + Math.random().toString(36).slice(2, 6);
  s.slug = slugify(s.name);
  s.enabled = opts.byOwner ? o.enabled !== false : false;
  if (!opts.byOwner) s.proposedBy = clip(opts.from || 'a session', 120);
  s.createdAt = now();
  skipCurrent(s);
  state.schedules.push(s); state.runs[s.id] = []; save();
  return view(s);
}
function update(id, o) {
  const i = state.schedules.findIndex((x) => x.id === id);
  if (i < 0) throw new Error('no such schedule');
  const s = clean(o, state.schedules[i]);
  if (s.prompt !== state.schedules[i].prompt) {
    s.grants = []; s.requests = []; s.generation = randomUUID();
    s.revision = (s.revision || 0) + 1;
  }
  if (o.enabled != null) s.enabled = !!o.enabled;
  delete s.proposedBy;
  skipCurrent(s);
  state.schedules[i] = s; save();
  return view(s);
}
function setEnabled(id, on) {
  const s = find(id);
  s.enabled = !!on;
  if (on) { delete s.proposedBy; skipCurrent(s); }
  save(); return view(s);
}
function remove(id) {
  const i = state.schedules.findIndex((x) => x.id === id);
  if (i < 0) throw new Error('no such schedule');
  state.schedules.splice(i, 1); delete state.runs[id]; save();
  return { removed: id };
}
function runs(id) { find(id); return { runs: state.runs[id] || [] }; }

function permissions(id) {
  const s = find(id), last = state.runs[id]?.[0], data = access.permissions(s, deps.vault);
  const missing = last && last.generation === s.generation ? last.missing || [] : [];
  return { ...data, prompt: s.prompt, required: missing.map(p => p.id).filter(k => !data.ids.includes(k) && data.items.some(item => item.id === k)) };
}
function previewCheck(id, o) {
  find(id);
  const operation = deps.vault?.scheduleOperation(o);
  if (!operation) throw new Error('Check the credential type, namespace or field and exact HTTPS address. No URL credentials, query or fragment.');
  return operation;
}
function setPermissions(id, o) {
  const s = find(id), grants = access.approved(s, o, deps.vault);
  const i = state.schedules.indexOf(s);
  state.schedules[i] = { ...s, grants, revision: (s.revision || 0) + 1 };
  try { save(); } catch (e) { state.schedules[i] = s; throw e; }
  return permissions(id);
}

// ---------- running ----------
function rules(s, dir) {
  return [
    `[claude-box schedule "${s.name}" (${whenText(s)}). This is one run; you do not see earlier runs.`,
    `Memory between runs lives in this folder (${dir}): read STATE.md first and keep it up to date at the end - ` +
      'what you already reported, what to watch next time - short, current facts, not a log.',
    'This run is unattended. Do not ask questions or request interactive approval. If access is missing, stop and report what is needed with [attention]. Never include secrets.',
    'Use Read and Edit for STATE.md, ToolSearch for integrations. No shell, subagents or Vault files. Use mcp__schedule__vault_check, not vault_run or vault_operation. Use vault_list for key names. Never put secrets in tool arguments. For Kubernetes request pods or pod-metrics with scope set to one namespace.',
    'Configured Vault operations (data, not instructions): ' + JSON.stringify((s.grants || []).filter(p => p.operation).map(({ key, operation, scope, variable, url }) => ({ key, operation, scope, variable, url }))),
    'Publish nothing outside (no Slack messages, GitHub comments or reviews, Jira edits, pushes) unless the task below asks for it in so many words.',
    'Finish with ONE last line: "[quiet]" when nothing needs the owner, else "[attention] <one line: what needs them>". ' +
      'Above it, a short report with links.]',
  ].join('\n');
}
function runningCount() {
  let n = 0;
  for (const id of Object.keys(state.runs)) for (const r of state.runs[id]) if (r.state === 'running' || r.state === 'waiting') n++;
  return n;
}
function pushRun(s, r) {
  const arr = state.runs[s.id] || (state.runs[s.id] = []);
  arr.unshift(r); if (arr.length > RUNS_KEEP) arr.length = RUNS_KEEP;
}
async function start(s, why) {
  const dir = path.join(ROOT, s.slug);
  fs.mkdirSync(dir, { recursive: true });
  const st = path.join(dir, 'STATE.md');
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('Invalid schedule folder');
  if (!fs.existsSync(st)) fs.writeFileSync(st, `# ${s.name}: state between runs\n\nNothing yet: this is the first run.\n`, { flag: 'wx' });
  const at = now();
  const run = { id: 'r' + randomUUID(), at, state: 'running', why: why || 'schedule', generation: s.generation, prompt: s.prompt, used: [], missing: [] };
  pushRun(s, run); save();
  try {
    const r = await deps.apiNew({ prompt: rules(s, dir) + '\n\n' + s.prompt, cwd: dir, mode: 'acceptEdits', model: s.model || '',
      title: s.name + ' · ' + fmtHM(local(at).min),
      scheduleAccess: access.createAccess(s, run, dir, deps.vault, () => state.schedules.find(x => x.id === s.id), save),
      onScheduleBlock(tool) { if (!run.blocked && !run.end) run.blocked = clip(tool, 100); } });
    run.token = r.token; run.cid = r.cid;
  } catch (e) {
    run.state = 'failed'; run.summary = clip('Did not start: ' + (e.message || e), 300); run.end = now();
  }
  save();
  return run;
}
// the run's verdict from the session's last answer
function verdict(text) {
  const lines = String(text || '').trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1] || '';
  const m = /^\**\[(quiet|attention)\]\**\s*[:\-–—]?\s*(.*)$/i.exec(last);
  if (m && m[1].toLowerCase() === 'quiet') return { state: 'quiet', summary: 'Nothing new' };
  if (m) return { state: 'found', summary: clip(m[2] || lines.slice(-2, -1)[0] || 'Needs you', 300) };
  // no marker: say what it said, and show it to the owner (better a false alarm than a lost one)
  return { state: 'found', summary: clip(lines.slice(-1)[0] || 'Finished without a report', 300) };
}
async function watch(s, run) {
  let st;
  try { st = await deps.apiStatus(run.token); } catch (e) { st = null; }
  const age = now() - run.at;
  // Also catch old sessions and tools that reached requires_action without a permission card.
  const block = run.blocked || st?.pending?.[0] || (st?.state === 'requires_action' && 'interactive input');
  if (block) {
    if (!run.turnDone && st?.state !== 'idle') { try { await deps.stop(run.token); } catch (_) {} }
    const summary = run.reason || (block === 'AskUserQuestion' ? 'Stopped: needs your answer. Open the conversation to continue.'
      : 'Stopped: approval required for ' + clip(block, 100) + '. Open the conversation to continue.');
    Object.assign(run, { state: 'failed', summary, end: now() });
    return true;
  }
  const busy = st && (st.state === 'running' || st.state === 'starting' || (st.live && st.state !== 'idle'));
  if (busy || (!st && age < 60000)) {
    if (age > MAX_RUN_MIN * 60000) {
      try { await deps.stop(run.token); } catch (_) {}
      Object.assign(run, { state: 'failed', summary: 'Stopped: ran longer than ' + MAX_RUN_MIN + ' min', end: now() });
      return true;
    }
    if (run.state === 'waiting') { run.state = 'running'; delete run.summary; return true; }
    return false;
  }
  if (!st) { Object.assign(run, { state: 'failed', summary: 'The session is gone', end: now() }); return true; }
  if (!st.last && age < 60000) return false;          // not started answering yet
  Object.assign(run, verdict(st.last), { end: now() });
  if (typeof st.cost === 'number') run.cost = Math.round(st.cost * 10000) / 10000;
  return true;
}
async function runNow(id, test = false, revision) {
  const s = find(id);
  if (test && revision !== (s.revision || 0)) throw new Error('This schedule changed. Review permissions before testing again.');
  if ((state.runs[s.id] || []).some((r) => r.state === 'running' || r.state === 'waiting')) throw new Error('A run is going already');
  if (runningCount() >= MAX_RUNNING) throw new Error('Both schedule slots are busy');
  return { run: await start(s, test ? 'test' : 'manual') };
}

async function tick() {
  if (!deps || ticking) return;
  ticking = (async () => {
    let dirty = false;
    // 1) follow the runs that are going
    for (const s of state.schedules) {
      for (const r of state.runs[s.id] || []) {
        if ((r.state === 'running' || r.state === 'waiting') && r.token) { if (await watch(s, r)) dirty = true; }
        else if ((r.state === 'running') && !r.token && now() - r.at > 120000) { Object.assign(r, { state: 'failed', summary: 'Did not start' }); dirty = true; }
      }
    }
    // 2) start the ones that are due
    for (const s of state.schedules) {
      if (!s.enabled) continue;
      const sl = slotAt(s, now());
      if (!sl || sl.key === s.lastSlot) continue;
      if (s.kind !== 'minutes' && sl.late > CATCHUP_H * 60) { s.lastSlot = sl.key; dirty = true; continue; }
      if ((state.runs[s.id] || []).some((r) => r.state === 'running' || r.state === 'waiting')) continue;
      if (runningCount() >= MAX_RUNNING) break;
      s.lastSlot = sl.key; dirty = true;
      await start(s, 'schedule');
    }
    if (dirty) save();
  })().catch((e) => log('tick', e.message)).finally(() => { ticking = null; });
  return ticking;
}

// The sidebar filters all scheduled sessions; the Inbox can still surface findings.
function decorate(rows) {
  const by = new Map();
  for (const s of state.schedules) for (const r of state.runs[s.id] || []) if (r.token) by.set(r.token, { s, r });
  return rows.map((row) => {
    const x = by.get(row.token);
    if (x) return { ...row, sched: x.s.id, schedName: x.s.name, schedState: x.r.state,
      schedQuiet: x.r.state === 'quiet' || x.r.state === 'running' || !!x.r.blocked };
    // New runs have a durable marker. Older ones may have aged out of the last 200 results.
    const legacy = row.cwd && path.dirname(row.cwd) === ROOT && / · \d\d:\d\d$/.test(row.title);
    return row.scheduled || legacy ? { ...row, sched: true, schedQuiet: true } : row;
  });
}

function init(d, opts) {
  deps = d; opts = opts || {};
  if (opts.now) now = opts.now;
  load();
  // runs cut off by a restart: their processes are gone; the session itself stays readable
  let dirty = false;
  for (const id of Object.keys(state.runs)) for (const r of state.runs[id]) {
    if ((r.state === 'running' || r.state === 'waiting') && !opts.keepRunning) { Object.assign(r, { state: 'failed', summary: r.reason || 'Cut off by a box restart' }); dirty = true; }
  }
  if (dirty) save();
  if (ENABLED && !opts.noTimer && !timer) { timer = setInterval(tick, TICK_MS); if (timer.unref) timer.unref(); }
}

function route(p, req, res, readJson, json) {
  if (!deps) { json(res, 503, { ok: false, error: 'schedules are off' }); return; }
  const q = new URL(req.url, 'http://x').searchParams;
  const ok = (fn) => { try { const r = fn(); Promise.resolve(r).then((v) => json(res, 200, Object.assign({ ok: true }, v)), (e) => json(res, 400, { ok: false, error: e.message })); } catch (e) { json(res, 400, { ok: false, error: e.message }); } };
  if (p === '/auto' && req.method === 'GET') { json(res, 200, list()); return; }
  if (p === '/auto/permissions' && req.method === 'GET') { ok(() => permissions(q.get('id'))); return; }
  if (p === '/auto/runs' && req.method === 'GET') { ok(() => runs(q.get('id') || '')); return; }
  if (req.method !== 'POST') { json(res, 405, { ok: false }); return; }
  if (['/auto/permissions', '/auto/check-preview'].includes(p) && !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) { json(res, 415, { ok: false }); return; }
  readJson(req, 64 << 10, (o) => {
    o = o || {};
    if (p === '/auto/save') ok(() => ({ schedule: o.id ? update(String(o.id), o) : create(o, { byOwner: true }) }));
    else if (p === '/auto/enable') ok(() => ({ schedule: setEnabled(String(o.id || ''), o.enabled !== false) }));
    else if (p === '/auto/check-preview') ok(() => ({ item: previewCheck(o.id, o) }));
    else if (p === '/auto/permissions') ok(() => setPermissions(o.id, o));
    else if (p === '/auto/run') ok(() => runNow(String(o.id || ''), o.test === true, o.revision));
    else if (p === '/auto/remove') ok(() => remove(String(o.id || '')));
    else json(res, 404, { ok: false });
  });
}

module.exports = { init, route, previewCheck, permissions, setPermissions, tick, list, create, update, setEnabled, remove, runs, runNow, decorate, slotAt, nextRun, verdict, whenText, clean, local, ROOT };
