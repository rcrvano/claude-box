'use strict';
// session_compact (cb-mcp) -> web-chat.js apiCompact: /compact and "read <file>" are queued for after
// the session's turn and sent together, in that order, when its result arrives.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-compact-'));
process.env.HOME = tmp;
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const wc = require('../scripts/web-chat.js');

test('apiCompact checks its input before touching any session', async () => {
  await assert.rejects(wc.apiCompact({ file: '/x.md' }), /no session/);
  await assert.rejects(wc.apiCompact({ session: 't1', file: 'rel.md' }), /absolute path/);
  await assert.rejects(wc.apiCompact({ session: 't1', file: path.join(tmp, 'none.md') }), /no such file/);
  fs.writeFileSync(path.join(tmp, 'empty.md'), '');
  await assert.rejects(wc.apiCompact({ session: 't1', file: path.join(tmp, 'empty.md') }), /empty/);
  fs.writeFileSync(path.join(tmp, 'ctx.md'), '# Context\n\nEnough text to count as saved.\n');
  await assert.rejects(wc.apiCompact({ session: 'nope', file: path.join(tmp, 'ctx.md') }), /not running as a web chat/);
});

test('messages queued for after the turn go out together, in order, once the result arrives', async () => {
  const c = new wc.Chat({ cwd: tmp, name: 'chat-x' });
  const sent = [];
  c.send = async (t) => { sent.push(t); };
  c.syncRegistry = async () => {};
  c.after = ['/compact keep the file', 'read the file'];
  c.state = 'running';
  c.onMessage({ type: 'result', total_cost_usd: 0.1 });
  assert.strictEqual(c.state, 'idle');
  assert.deepStrictEqual(c.after, [], 'taken off the queue at once: never sent twice');
  await new Promise((r) => setTimeout(r, 400));
  assert.deepStrictEqual(sent, ['/compact keep the file', 'read the file']);
  c.onMessage({ type: 'result', total_cost_usd: 0.2 });
  await new Promise((r) => setTimeout(r, 400));
  assert.strictEqual(sent.length, 2, 'nothing more queued, nothing more sent');
  clearTimeout(c.idleTimer);
});
