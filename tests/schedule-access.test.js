'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-schedule-access-')));
process.env.HOME = process.env.WEB_CHAT_MODULES = tmp;
process.env.WEB_SCHEDULES_DIR = path.join(tmp, 'runs');
process.env.WEB_SCHEDULES_FILE = path.join(tmp, 'schedules.json');
process.env.WEB_VAULT_FILE = path.join(tmp, 'store.json');
process.env.WEB_VAULT_LOG = path.join(tmp, 'log.json');
process.env.WEB_VAULT_WRITTEN = path.join(tmp, 'written.json');
const auto = require('../scripts/web-auto');
const vault = require('../scripts/web-vault');
const { Chat } = require('../scripts/web-chat');
const started = new Map();
const deps = { vault, async apiNew(o) {
  const token = 'run-' + started.size;
  started.set(token, o); return { token };
}, async apiStatus() { return { state: 'idle', last: '[quiet]' }; } };
const restart = () => auto.init(deps, { noTimer: true });
restart();
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const proposal = { name: 'Monitor', prompt: 'check', grants: ['browser'], enabled: true };
const create = () => auto.create(proposal, { byOwner: false });
const tool = 'mcp__metrics__read_status';
const check = 'mcp__schedule__vault_check';
const input = { key: 'Monitor', url: 'https://status.example.com/health' };
async function start(id) {
  const { run } = await auto.runNow(id, true, auto.permissions(id).revision);
  const args = started.get(run.token);
  const chat = Object.assign(Object.create(Chat.prototype), args, { state: 'running', perms: new Map(), subs: new Set() });
  return { run, chat, call(name, data = {}) {
    return chat.scheduleGuard({ tool_name: name, tool_input: data }).hookSpecificOutput?.permissionDecision;
  } };
}
function save(id, ids, revision = auto.permissions(id).revision) { return auto.setPermissions(id, { revision, ids }); }

test('a test stops and records real permission requests, never tool arguments or pre-approved proposals', async () => {
  const s = create();
  assert.equal(s.enabled, false);
  const { run, call } = await start(s.id);
  assert.equal(run.why, 'test');
  assert.equal(call(tool, { filter: 'private-text' }), 'deny');
  assert.equal(call('mcp__playwright__browser_click'), 'deny');
  await auto.tick();
  assert.equal(run.state, 'failed');
  assert.deepEqual(run.missing.map(p => p.id), [tool, 'browser']);
  assert.deepEqual(auto.permissions(s.id).ids, []);
  assert.deepEqual(auto.permissions(s.id).required, [tool, 'browser']);
  assert.equal(auto.permissions(s.id).prompt, 'check');
  assert.doesNotMatch(JSON.stringify(auto.runs(s.id)), /private-text/);
  assert.throws(() => save(s.id, ['Bash']), /permission/i);
  assert.doesNotMatch(JSON.stringify(auto.list()), /"missing"|"grants"/);
});

test('approvals survive restart and cadence changes but not prompt edits, stale saves or revocation', async () => {
  const { id } = create(), other = create();
  const first = await start(id);
  assert.equal(first.call(tool), 'deny');
  await auto.tick();
  const before = auto.permissions(id).revision;
  save(id, [tool, 'browser']);
  assert.throws(() => save(id, [], before), /changed/);
  assert.throws(() => save(other.id, [tool]), /permission/i);
  auto.update(id, { ...proposal, every: 60, enabled: false });
  restart();
  const a = await start(id), b = await start(other.id);
  assert.equal(a.call(tool), 'allow');
  assert.equal(a.call(tool), 'allow');
  assert.equal(b.call(tool), 'deny');
  assert.deepEqual(a.run.used.map(p => p.id), [tool]);
  save(id, ['browser']);
  assert.equal(a.call(tool), 'deny');
  await auto.tick();
  const c = await start(id);
  assert.equal(c.call('mcp__playwright__browser_snapshot'), 'allow');
  assert.equal((await c.chat.askPermission('mcp__playwright__browser_snapshot', {})).behavior, 'allow');
  await assert.rejects(c.chat.send('unrelated message'), /scheduled run/i);
  const old = auto.permissions(id).revision;
  auto.update(id, { ...proposal, prompt: 'other', enabled: false });
  auto.update(id, { ...proposal, enabled: false });
  assert.equal(c.call('mcp__playwright__browser_snapshot'), 'deny');
  assert.deepEqual(auto.permissions(id).ids, []);
  assert.throws(() => save(id, ['browser'], old), /changed/);
  assert.throws(() => save(id, [tool]), /permission/i);
  await auto.tick();
});

test('workspace reads stay in the schedule folder; only STATE.md is writable', async () => {
  const { id, folder } = create();
  save(id, ['files']);
  const a = await start(id);
  fs.writeFileSync(path.join(folder, 'notes.md'), 'example');
  fs.symlinkSync(tmp, path.join(folder, 'outside'));
  assert.equal(a.call('Read', { file_path: 'notes.md' }), 'allow');
  assert.equal(a.call('Edit', { file_path: path.join(folder, 'STATE.md') }), 'allow');
  assert.equal(a.call('Read', { file_path: 'outside/schedules.json' }), 'deny');
  assert.equal(a.call('Write', { file_path: 'notes.md' }), 'deny');
  assert.equal(a.call('Bash', { command: 'example' }), 'deny');
  await auto.tick();
});

test('Vault checks bind one version of a token to one GET and return no response content, even on redirects', async t => {
  vault.setup({ password: 'test-password' });
  const item = vault.put({ name: 'Monitor', kind: 'token', value: 'test-placeholder' });
  const { id } = create();
  const before = auto.permissions(id);
  assert.deepEqual(before.tokens, ['Monitor']);
  const preview = auto.previewCheck(id, input);
  assert.ok(preview.id);
  assert.deepEqual(auto.permissions(id).ids, []);
  assert.throws(() => auto.previewCheck(id, { ...input, url: 'http://status.example.com' }));
  const manual = create();
  const configured = auto.setPermissions(manual.id, { revision: 0, ids: [preview.id], checks: [preview] });
  assert.deepEqual(configured.ids, [preview.id]);
  assert.throws(() => auto.setPermissions(id, { revision: 0, ids: [preview.id], checks: [{ ...preview, url: input.url + '/other' }] }));
  const a = await start(id);
  assert.equal(a.call(check, input), 'deny');
  await auto.tick();
  const grant = a.run.missing[0];
  assert.equal(grant.url, input.url);
  save(id, [grant.id]);
  restart();
  const orig = global.fetch;
  let calls = 0;
  global.fetch = async (url, opts) => {
    calls++;
    assert.equal(url, input.url); assert.equal(opts.redirect, 'manual');
    assert.equal(opts.headers.Authorization, 'Bearer test-placeholder');
    return { status: 302, body: { cancel() {} }, text: () => 'private-body' };
  };
  t.after(() => { global.fetch = orig; });
  const b = await start(id);
  assert.equal(b.call(check, input), 'allow');
  assert.deepEqual(b.run.used, []);
  const result = await b.chat.scheduleAccess.check(input);
  assert.equal(result.status, 302);
  assert.deepEqual(b.run.used, [grant]);
  assert.doesNotMatch(JSON.stringify([result, auto.runs(id), auto.permissions(id)]), /test-placeholder|private-body/);
  await assert.rejects(b.chat.scheduleAccess.check({ ...input, url: input.url + '/other' }));
  await auto.tick();
  vault.lock();
  const c = await start(id);
  assert.equal(c.call(check, input), 'deny');
  await auto.tick();
  assert.match(c.run.summary, /Vault is locked/);
  assert.deepEqual(c.run.used, []);
  assert.equal(vault.state().requests.length, 0);
  vault.unlock({ password: 'test-password' });
  vault.put({ ...item, value: 'new-placeholder' });
  const d = await start(id);
  assert.equal(d.call(check, input), 'deny');
  assert.notEqual(d.run.missing[0].id, grant.id);
  assert.equal(calls, 1);
  assert.equal(d.call(check, { ...input, url: input.url + '?private-query' }), 'deny');
  assert.doesNotMatch(JSON.stringify(d.run), /private-query/);
  await auto.tick();
  const rotated = auto.permissions(id);
  assert.deepEqual(rotated.ids, []);
  save(id, rotated.required);
  const retry = await start(id);
  assert.equal(retry.call(check, input), 'allow');
  await auto.tick();
});

test('a stale Test confirmation cannot run a different prompt or permission set', async () => {
  const { id } = create();
  const previous = auto.permissions(id);
  save(id, ['files']);
  await assert.rejects(auto.runNow(id, true, previous.revision), /changed/);
  const current = auto.permissions(id);
  auto.update(id, { ...proposal, prompt: 'changed', enabled: false });
  await assert.rejects(auto.runNow(id, true, current.revision), /changed/);
});

test('missing access survives a restart between denial and the next tick', async () => {
  const { id } = create();
  const a = await start(id);
  a.call(tool);
  restart();
  assert.deepEqual(auto.permissions(id).required, [tool]);
  assert.equal(auto.runs(id).runs[0].prompt, 'check');
});

test('watching a blocked turn never interrupts the next turn on that token', async t => {
  const { id } = create(), stopped = [];
  const orig = deps.apiStatus;
  t.after(() => { deps.apiStatus = orig; delete deps.stop; });
  deps.apiStatus = async () => ({ state: 'running', live: true });
  deps.stop = async token => stopped.push(token);
  const a = await start(id);
  a.call(tool);
  a.chat.scheduleAccess.close();
  await auto.tick();
  assert.deepEqual(stopped, []);
  assert.equal(a.run.state, 'failed');
});
