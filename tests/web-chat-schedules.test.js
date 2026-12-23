'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-scheduled-chat-'));
process.env.HOME = process.env.WEB_CHAT_MODULES = tmp;
process.env.CLAUDE_WEB_REGISTRY = path.join(tmp, 'sessions.json');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const { Chat } = require('../scripts/web-chat');

function scheduled() {
  const denied = [];
  const c = Object.assign(Object.create(Chat.prototype), { perms: new Map(), subs: new Set(),
    state: 'running', denied, onScheduleBlock: tool => denied.push(tool) });
  return c;
}

test('the registry remembers a scheduled session after it is reopened and renamed', async () => {
  const registry = require('../scripts/web-registry');
  const c = scheduled();
  Object.assign(c, { cid: 'schedule-test', name: 'chat-test', cwd: tmp });
  await c.syncRegistry('working', 'Check');
  assert.equal(registry.get(c.token).scheduled, true);
  c.onScheduleBlock = null;
  await c.syncRegistry('done', 'Updated');
  assert.equal(registry.get(c.token).scheduled, true);
});

test('unattended requests never create a chat permission card or expose inputs', async () => {
  const c = scheduled();
  for (const tool of ['Bash', 'AskUserQuestion', 'Browser']) {
    const result = c.askPermission(tool, { command: 'example' });
    assert.equal(c.perms.size, 0);
    assert.equal((await result).behavior, 'deny');
  }
  assert.deepEqual(c.denied, ['Bash', 'AskUserQuestion', 'Browser']);
  assert.equal(c.state, 'running');
  assert.equal((await c.askPermission('mcp__claude-box__show_artifact', {})).behavior, 'allow');
});

test('Vault approval tools stop before any owner prompt, not read-only tools or interactive calls', async () => {
  const c = scheduled();
  for (const name of ['vault_request', 'vault_run']) {
    const result = await c.scheduleGuard({ tool_name: 'mcp__claude-box__' + name });
    assert.equal(result.hookSpecificOutput.permissionDecision, 'deny');
  }
  assert.deepEqual(c.denied, ['vault_request', 'vault_run']);
  assert.deepEqual(await c.scheduleGuard({ tool_name: 'mcp__claude-box__vault_list' }), {});
  c.onScheduleBlock = null;
  assert.deepEqual(await c.scheduleGuard({ tool_name: 'mcp__claude-box__vault_run' }), {});
  const pending = c.askPermission('Bash', {});
  assert.equal(c.perms.size, 1);
  c.answer(c.perms.keys().next().value, { allow: false });
  assert.equal((await pending).behavior, 'deny');
});
