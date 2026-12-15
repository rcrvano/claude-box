'use strict';
// box-note.js: the box's tools note every session gets in its system prompt, with the knowledge base's note.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const bn = require('../scripts/box-note.js');

test('the note names the session tools and how to load deferred ones, plus the KB note when present', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'box-note-'));
  for (const t of ['box_sessions', 'box_send', 'box_new_session', 'vault_list', 'ToolSearch']) assert.ok(bn.note(home).includes(t), t);
  fs.mkdirSync(path.join(home, '.claude', 'knowledge'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'knowledge', 'PROMPT.md'), 'KB NOTE\n');
  assert.ok(bn.note(home).endsWith('\n\nKB NOTE'));
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'box-note.js')], { env: Object.assign({}, process.env, { HOME: home }) }).toString();
  assert.strictEqual(out, bn.note(home));
  fs.rmSync(home, { recursive: true, force: true });
});

test('web-chat.js and claude-default.sh both use it', () => {
  const root = path.join(__dirname, '..', 'scripts');
  assert.match(fs.readFileSync(path.join(root, 'web-chat.js'), 'utf8'), /append: boxNote\(\)/);
  assert.match(fs.readFileSync(path.join(root, 'claude-default.sh'), 'utf8'), /box-note\.js/);
});
