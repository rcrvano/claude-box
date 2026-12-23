'use strict';
// scripts/web-auto.js: schedules. A run is a new session started at its slot (never two of one
// schedule at once, at most two overall); its verdict comes from the last line of the answer;
// runs stay out of Active; sessions can only propose.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-auto-'));
process.env.HOST_TZ = 'UTC';
process.env.WEB_SCHEDULES_FILE = path.join(TMP, 'web-schedules.json');
process.env.WEB_SCHEDULES_DIR = path.join(TMP, 'automations');
const auto = require('../scripts/web-auto.js');
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const MON_10 = Date.UTC(2026, 11, 21, 10, 0);      // Monday 21 Dec 2026, 10:00 UTC
const SAT_10 = Date.UTC(2026, 11, 26, 10, 0);
const min = (n) => n * 60000;

// a fake box: apiNew starts "sessions", apiStatus answers what each one is doing
function box() {
  const b = { t: MON_10, started: [], status: {}, filed: [], stopped: [], n: 0 };
  b.deps = {
    apiNew: async (o) => { const token = 'tok' + (++b.n); b.started.push(Object.assign({ token }, o)); b.status[token] = { state: 'running', live: true }; return { token, cid: 'cid' + b.n }; },
    apiStatus: async (token) => { if (!b.status[token]) throw new Error('unknown session'); return b.status[token]; },
    stop: async (token) => { b.stopped.push(token); },
    fileUnder: (token, name) => b.filed.push([token, name]),
  };
  b.reset = () => { try { fs.unlinkSync(process.env.WEB_SCHEDULES_FILE); } catch (_) {} auto.init(b.deps, { now: () => b.t, noTimer: true }); };
  b.reset();
  return b;
}
const done = (b, token, last, extra) => { b.status[token] = Object.assign({ state: 'idle', live: true, last, cost: 0.0123 }, extra || {}); };

test('slots: every N minutes inside the hours and days, daily from its time on', () => {
  const s = { kind: 'minutes', every: 15, from: '08:00', to: '21:00', weekdays: true };
  assert.deepStrictEqual(auto.slotAt(s, MON_10), { key: '2026-12-21#8', late: 0 });
  assert.strictEqual(auto.slotAt(s, MON_10 + min(14)).key, '2026-12-21#8');
  assert.strictEqual(auto.slotAt(s, MON_10 + min(15)).key, '2026-12-21#9');
  assert.strictEqual(auto.slotAt(s, Date.UTC(2026, 11, 21, 7, 59)), null, 'before 8:00');
  assert.strictEqual(auto.slotAt(s, Date.UTC(2026, 11, 21, 21, 0)), null, 'from 21:00 on');
  assert.strictEqual(auto.slotAt(s, SAT_10), null, 'weekdays only');
  assert.ok(auto.slotAt(Object.assign({}, s, { weekdays: false }), SAT_10));
  const night = { kind: 'minutes', every: 30, from: '22:00', to: '06:00' };
  assert.ok(auto.slotAt(night, Date.UTC(2026, 11, 21, 23, 10)) && auto.slotAt(night, Date.UTC(2026, 11, 21, 3, 0)), 'hours across midnight');
  assert.strictEqual(auto.slotAt(night, MON_10), null);
  const d = { kind: 'daily', at: '09:00' }, wd = { kind: 'weekdays', at: '09:00' };
  assert.deepStrictEqual(auto.slotAt(d, MON_10), { key: '2026-12-21', late: 60 });
  assert.strictEqual(auto.slotAt(d, Date.UTC(2026, 11, 21, 8, 59)), null);
  assert.strictEqual(auto.slotAt(wd, SAT_10), null);
  assert.strictEqual(auto.whenText(s), 'every 15 min, 08:00–21:00, weekdays');
  assert.strictEqual(auto.whenText(wd), 'weekdays at 09:00');
});

test('input is checked: a name, a prompt, a real time', () => {
  assert.throws(() => auto.clean({ prompt: 'x' }), /Name it/);
  assert.throws(() => auto.clean({ name: 'x' }), /what to do/);
  assert.throws(() => auto.clean({ name: 'x', prompt: 'y', kind: 'daily', at: '25:00' }), /Pick a time/);
  const s = auto.clean({ name: '  Mon  itor ', prompt: 'p', kind: 'minutes', every: 7, from: '8:00', to: 'x' });
  assert.deepStrictEqual([s.name, s.every, s.from, s.to], ['Mon itor', 15, '08:00', ''], 'unknown interval -> 15, bad hours dropped');
});

test('a new schedule waits for its next slot, then a run starts as a new session in its folder', async () => {
  const b = box();
  const s = auto.create({ name: 'Monitoring', prompt: 'Check Slack.', kind: 'minutes', every: 15, model: 'claude/claude-haiku-5-5' }, { byOwner: true });
  assert.strictEqual(s.enabled, true);
  assert.strictEqual(s.next, MON_10 + min(15), 'the current slot counts as done');
  await auto.tick();
  assert.strictEqual(b.started.length, 0, 'not at once on save');
  b.t += min(15); await auto.tick();
  assert.strictEqual(b.started.length, 1);
  const r = b.started[0];
  assert.strictEqual(r.cwd, path.join(process.env.WEB_SCHEDULES_DIR, 'monitoring'));
  assert.strictEqual(r.mode, 'acceptEdits');
  assert.strictEqual(r.model, 'claude/claude-haiku-5-5');
  assert.strictEqual(r.title, 'Monitoring · 10:15');
  assert.match(r.prompt, /^\[claude-box schedule "Monitoring"[\s\S]*STATE\.md[\s\S]*Publish nothing outside[\s\S]*\[quiet\][\s\S]*\]\n\nCheck Slack\.$/);
  assert.ok(fs.existsSync(path.join(r.cwd, 'STATE.md')), 'the memory file is there before the first run');
  // the next slot comes while it still runs: no second run of the same schedule
  b.t += min(15); await auto.tick();
  assert.strictEqual(b.started.length, 1);
  assert.strictEqual(auto.list().schedules[0].running, true);
});

test('attention stays available in the Inbox without creating sidebar categories', async () => {
  const b = box();
  const s = auto.create({ name: 'Mon', prompt: 'p', kind: 'minutes', every: 15 }, { byOwner: true });
  b.t += min(15); await auto.tick();
  const tok = b.started[0].token;
  let rows = auto.decorate([{ token: tok }, { token: 'other' }]);
  assert.deepStrictEqual([rows[0].sched, rows[0].schedQuiet, rows[1].sched], [s.id, true, undefined], 'a run that is going stays out too');
  done(b, tok, 'Checked Slack: nothing new.\n\n[quiet]');
  await auto.tick();
  let run = auto.runs(s.id).runs[0];
  assert.deepStrictEqual([run.state, run.summary, run.cost], ['quiet', 'Nothing new', 0.0123]);
  assert.strictEqual(auto.decorate([{ token: tok }])[0].schedQuiet, true);
  assert.deepStrictEqual(b.filed, []);
  b.t += min(15); await auto.tick();
  const tok2 = b.started[1].token;
  done(b, tok2, '1. Review asked in #eng\n**[attention]** — review request for #812');
  await auto.tick();
  run = auto.runs(s.id).runs[0];
  assert.deepStrictEqual([run.state, run.summary], ['found', 'review request for #812']);
  assert.strictEqual(auto.decorate([{ token: tok2 }])[0].schedQuiet, false);
  assert.deepStrictEqual(b.filed, [], 'attention is not a sidebar category');
  const v = auto.list().schedules[0];
  assert.deepStrictEqual([v.today.runs, v.today.found], [2, 1]);
});

test('blocked runs cannot be marked quiet, and both slots are freed for the next schedule', async () => {
  const b = box();
  for (const name of ['A', 'B', 'C']) auto.create({ name, prompt: 'p', kind: 'minutes', every: 15 }, { byOwner: true });
  b.t += min(15); await auto.tick();
  const [a, other] = b.started;
  a.onScheduleBlock('vault_run');
  done(b, a.token, '[quiet]');
  b.status[other.token] = { state: 'requires_action', live: true };
  await auto.tick();
  assert.equal(b.started.length, 3);
  const last = auto.list().schedules.find(s => s.name === 'A').last;
  assert.equal(last.state, 'failed');
  assert.match(last.summary, /vault_run/);
  assert.ok(b.stopped.includes(other.token));
});

test('runs stay out of Active before token registration and after history is removed', async () => {
  const b = box();
  const s = auto.create({ name: 'Check', prompt: 'p', kind: 'daily', at: '11:00' }, { byOwner: true });
  const row = { token: 'old', cwd: s.folder, title: 'Check · 10:00' };
  assert.ok(auto.decorate([row])[0].sched);
  auto.remove(s.id);
  assert.ok(auto.decorate([row])[0].sched);
  assert.ok(!auto.decorate([{ ...row, title: 'My own chat' }])[0].sched);
});

test('no marker counts as found; permission requests fail promptly; a long run is stopped', async () => {
  assert.deepStrictEqual(auto.verdict('Something odd happened'), { state: 'found', summary: 'Something odd happened' });
  assert.strictEqual(auto.verdict('ok\n[QUIET]').state, 'quiet');
  const b = box();
  const s = auto.create({ name: 'A', prompt: 'p', kind: 'minutes', every: 15 }, { byOwner: true });
  b.t += min(15); await auto.tick();
  const tok = b.started[0].token;
  b.status[tok] = { state: 'requires_action', live: true, pending: ['Bash'] };
  await auto.tick();
  const blocked = auto.runs(s.id).runs[0];
  assert.strictEqual(blocked.state, 'failed');
  assert.match(blocked.summary, /approval.*Bash/i);
  assert.deepStrictEqual(b.stopped, [tok]);
  assert.strictEqual(auto.list().schedules[0].running, false);
  const manual = (await auto.runNow(s.id)).run;
  b.t += min(16); await auto.tick();
  const r = auto.runs(s.id).runs.find((x) => x.token === manual.token);
  assert.deepStrictEqual([r.state, b.stopped], ['failed', [tok, manual.token]]);
  assert.strictEqual(auto.runs(s.id).runs[0].state, 'running', 'the next slot starts a fresh run');
  assert.match(r.summary, /longer than 15 min/);
});

test('at most two runs at once across schedules; the third waits for a free place', async () => {
  const b = box();
  for (const n of ['A', 'B', 'C']) auto.create({ name: n, prompt: 'p', kind: 'minutes', every: 15 }, { byOwner: true });
  b.t += min(15); await auto.tick();
  assert.strictEqual(b.started.length, 2);
  done(b, b.started[0].token, '[quiet]');
  await auto.tick();
  assert.strictEqual(b.started.length, 3, 'C starts once A is done, still in its slot');
});

test('a daily run missed by more than 6 hours is dropped, a shorter miss runs once', async () => {
  const b = box();
  b.t = Date.UTC(2026, 11, 21, 8, 0);
  auto.create({ name: 'Digest', prompt: 'p', kind: 'daily', at: '09:00' }, { byOwner: true });
  b.t = Date.UTC(2026, 11, 21, 11, 0); await auto.tick();
  assert.strictEqual(b.started.length, 1, '2 h late: runs');
  done(b, b.started[0].token, '[quiet]'); await auto.tick();
  b.t = Date.UTC(2026, 11, 21, 12, 0); await auto.tick();
  assert.strictEqual(b.started.length, 1, 'once a day');
  b.t = Date.UTC(2026, 11, 22, 16, 0); await auto.tick();
  assert.strictEqual(b.started.length, 1, '7 h late: dropped');
  b.t = Date.UTC(2026, 11, 23, 9, 0); await auto.tick();
  assert.strictEqual(b.started.length, 2, 'the next day as usual');
});

test('a session only proposes: switched off until the owner turns it on; off schedules never run', async () => {
  const b = box();
  const s = auto.create({ name: 'Watch job', prompt: 'p', kind: 'minutes', every: 15, enabled: true }, { byOwner: false, from: 'APY totals' });
  assert.deepStrictEqual([s.enabled, s.proposedBy], [false, 'APY totals']);
  b.t += min(60); await auto.tick();
  assert.strictEqual(b.started.length, 0);
  const on = auto.setEnabled(s.id, true);
  assert.deepStrictEqual([on.enabled, on.proposedBy], [true, undefined]);
  b.t += min(15); await auto.tick();
  assert.strictEqual(b.started.length, 1);
});

test('run now, edit, delete; a restart marks cut-off runs; a failed start is recorded', async () => {
  const b = box();
  const s = auto.create({ name: 'A', prompt: 'p', kind: 'daily', at: '23:00' }, { byOwner: true });
  await auto.runNow(s.id);
  assert.strictEqual(auto.runs(s.id).runs[0].why, 'manual');
  await assert.rejects(auto.runNow(s.id), /already/);
  const u = auto.update(s.id, { name: 'A2', prompt: 'q', kind: 'weekdays', at: '08:30' });
  assert.deepStrictEqual([u.name, u.slug, u.when], ['A2', 'a', 'weekdays at 08:30'], 'the folder stays');
  auto.init(b.deps, { now: () => b.t, noTimer: true });          // a box restart
  const r = auto.runs(s.id).runs[0];
  assert.deepStrictEqual([r.state, r.summary], ['failed', 'Cut off by a box restart']);
  b.deps.apiNew = async () => { throw new Error('Agent SDK not loaded'); };
  await auto.runNow(s.id);
  assert.match(auto.runs(s.id).runs[0].summary, /Did not start: Agent SDK not loaded/);
  auto.remove(s.id);
  assert.strictEqual(auto.list().schedules.length, 0);
  assert.throws(() => auto.runs(s.id), /no such schedule/);
});

test('/auto routes: list, save, enable; sessions have no door here', async () => {
  const b = box();
  const call = (method, url, body) => new Promise((resolve) => {
    const res = {};
    auto.route(url.split('?')[0], { method, url }, res, (req, lim, cb) => cb(body), (r, code, o) => resolve({ code, o }));
  });
  let r = await call('POST', '/auto/save', { name: 'M', prompt: 'p', kind: 'minutes', every: 30 });
  assert.strictEqual(r.code, 200); const id = r.o.schedule.id;
  r = await call('POST', '/auto/enable', { id, enabled: false });
  assert.strictEqual(r.o.schedule.enabled, false);
  r = await call('GET', '/auto');
  assert.deepStrictEqual([r.o.schedules.length, r.o.tz], [1, 'UTC']);
  r = await call('POST', '/auto/save', { name: '', prompt: 'p' });
  assert.deepStrictEqual([r.code, r.o.error], [400, 'Name it']);
  r = await call('GET', '/auto/runs?id=' + id);
  assert.deepStrictEqual(r.o.runs, []);
  void b;
});
