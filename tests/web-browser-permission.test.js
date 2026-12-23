'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// Keep web-chat's scheduled probes away from the real SDK and session registry.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-browser-perm-'));
process.env.HOME = process.env.WEB_CHAT_MODULES = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const { Chat, getBrowserAccess, setBrowserAccess } = require('../scripts/web-chat');

test('the browser preference defaults to session, persists and rejects unknown modes', () => {
  assert.equal(getBrowserAccess(), 'session');
  setBrowserAccess('always');
  assert.throws(() => setBrowserAccess('other'));
  assert.equal(getBrowserAccess(), 'always');
  const saved = path.join(home, '.claude', 'web-browser-access.json');
  assert.equal(JSON.parse(fs.readFileSync(saved, 'utf8')).mode, 'always');
  setBrowserAccess('session');
});

test('Always allow applies only to interactive chats, never to background or automated turns', async t => {
  t.after(() => setBrowserAccess('session'));
  setBrowserAccess('always');
  const c = chat();
  c.input = []; c.cwd = '/workspace/example'; c.state = 'idle';
  await c.send('open the preview', [], true);
  assert.equal(await request(c, 'click'), 'allow');
  assert.equal(c.perms.size, 0);
  for (const [cwd, interactive] of [['/workspace/example', false], ['/workspace/automations/check', true], ['/workspace/pr-review/example', true]]) {
    c.cwd = cwd; c.state = 'idle';
    await c.send('check', [], interactive);
    const next = request(c, 'snapshot');
    assert.equal(c.perms.get(pending(c)).input.onceOnly, true);
    c.answer(pending(c), { allow: false });
    assert.equal(await next, 'deny');
  }
});

test('a follow-up typed during background work cannot upgrade its browser permissions', async t => {
  t.after(() => setBrowserAccess('session'));
  setBrowserAccess('always');
  const c = chat();
  c.input = []; c.cwd = '/workspace/example'; c.state = 'idle';
  await c.send('background');
  c.state = 'running';
  await c.send('follow-up', [], true);
  const a = request(c, 'navigate');
  c.answer(pending(c), { allow: false });
  assert.equal(await a, 'deny');
});

test('Ask every time invalidates session grants and rejects stale session scope', async t => {
  t.after(() => setBrowserAccess('session'));
  const c = chat(), a = request(c, 'click');
  c.answer(pending(c), { browserScope: 'session' });
  assert.equal(await a, 'allow');
  setBrowserAccess('ask');
  const b = request(c, 'click');
  assert.equal(c.perms.get(pending(c)).input.onceOnly, true);
  c.answer(pending(c), { browserScope: 'session' });
  assert.equal(await b, 'deny');
  const d = request(c, 'click');
  c.answer(pending(c), { browserScope: 'once' });
  assert.equal(await d, 'allow');
  setBrowserAccess('session');
  const e = request(c, 'snapshot');
  c.answer(pending(c), { allow: false });
  assert.equal(await e, 'deny');
});

// Exercise the real permission map and hook without starting the SDK or a browser.
function chat() {
  return Object.assign(Object.create(Chat.prototype), { perms: new Map(), subs: new Set(), q: [], state: 'running' });
}
function request(c, action, signal) {
  return c.browserGate({ tool_name: 'mcp__playwright__browser_' + action, tool_input: {} }, { signal })
    .then(r => r.hookSpecificOutput?.permissionDecision);
}
function pending(c) {
  assert.equal(c.perms.size, 1);
  return c.perms.keys().next().value;
}

test('a single approval does not release parallel calls or accept a stale response', async () => {
  const c = chat();
  const a = request(c, 'click'), b = request(c, 'snapshot'), d = request(c, 'navigate');
  const first = pending(c);
  c.answer(first, { browserScope: 'once' });
  assert.equal(await a, 'allow');
  const next = pending(c);
  assert.notEqual(next, first);
  assert.equal(c.perms.get(next).input.action, 'snapshot');
  c.answer(first, { browserScope: 'session' });
  assert.equal(pending(c), next);
  c.answer(next, { allow: false });
  assert.equal(await b, 'deny');
  c.answer(pending(c), { browserScope: 'once' });
  assert.equal(await d, 'allow');
  assert.ok(!c.browserGrant);
});

test('only an explicit session approval releases waiting and future calls in the same chat', async () => {
  const c = chat();
  const a = request(c, 'snapshot'), b = request(c, 'navigate');
  c.answer(pending(c), { browserScope: 'session' });
  assert.deepEqual(await Promise.all([a, b]), ['allow', 'allow']);
  assert.deepEqual(await c.browserGate({ tool_name: 'mcp__playwright__browser_click' }), {});
  assert.equal(c.perms.size, 0);
  const other = chat(), separate = request(other, 'click');
  other.answer(pending(other), { browserScope: 'invalid' });
  assert.equal(await separate, 'deny');
});

test('Inbox and legacy approvals grant only the displayed request', async () => {
  const c = chat();
  const a = request(c, 'snapshot');
  assert.match(pending(c), /^browser-[0-9a-f-]{36}$/);
  c.answer('p1', { allow: true });
  c.answer(pending(c), { allow: true });
  assert.equal(await a, 'allow');
  const b = request(c, 'click');
  c.answer(pending(c), { allow: false });
  assert.equal(await b, 'deny');
});

test('aborted calls cannot acquire access or leave a prompt behind', async () => {
  const c = chat(), abort = new AbortController();
  const a = request(c, 'click'), b = request(c, 'snapshot', abort.signal);
  abort.abort();
  assert.equal(await Promise.race([b, new Promise(resolve => setImmediate(() => resolve('still queued')))]), 'deny');
  c.answer(pending(c), { browserScope: 'session' });
  assert.equal(await a, 'allow');
  assert.equal(c.perms.size, 0);
  const other = chat(), active = new AbortController();
  const d = request(other, 'click', active.signal);
  active.abort();
  assert.equal(await d, 'deny');
  assert.equal(other.perms.size, 0);
});

test('stopping the query drops pending and queued browser requests', async () => {
  const c = chat();
  const a = request(c, 'click'), b = request(c, 'snapshot');
  await c.loop();
  assert.deepEqual(await Promise.all([a, b]), ['deny', 'deny']);
  assert.equal(c.perms.size, 0);
});
