'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../html/launcher.html'), 'utf8');
const ui = {
  ART_TOOL: 'artifact', AGENT_MSG: /^<agent-message/, md: text => text,
  el(tag, cls, label) { return { tag, cls, label, children: [], appendChild(child) { this.children.push(child); } }; },
  addTool(p, b) { p.r.tools[b.id] = {}; }, addToolResult() {},
  userTextHtml(p, text) { p.inner.appendChild(text); }, note(p, text) { p.inner.appendChild(text); }
};
vm.runInNewContext(html.slice(html.indexOf('function renderItem('), html.indexOf('var rafPending=')), ui);
const call = skill => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill } }] } });
const user = (content, extra) => ({ type: 'user', message: { content }, ...extra });
const result = (is_error = false) => user([{ type: 'tool_result', tool_use_id: 't1', is_error }]);
function render(...messages) {
  const inner = ui.el('div');
  const pane = { inner, r: { tools: {}, seen: {} } };
  for (const m of messages) ui.renderItem(pane, m);
  return inner.children;
}
function folded(row, name, text) {
  assert.equal(row.tag, 'details');
  assert.ok(!row.open);
  assert.equal(row.children[0].textContent, name + ' · skill instructions');
  assert.equal(row.children[1].innerHTML, text);
}

test('the built-in update-config instructions fold even without a base directory', () => {
  const text = '# Update Config Skill\n\nModify Claude Code configuration by updating settings.json files.';
  folded(render(call('update-config'), result(), user(text))[0], 'update-config', text);
  folded(render(user(text))[0], 'update-config', text);
});

test('a successful Skill result identifies injected instructions without a heading', () => {
  const text = 'Use this procedure.';
  const rows = render(call('custom:example'), result(), user([{ type: 'text', text }], { meta: true }), user('Next question'));
  folded(rows[0], 'custom:example', text);
  assert.equal(rows[1], 'Next question');
});

test('an explicit source links instructions even without a preceding result', () => {
  const text = 'No Markdown heading';
  folded(render(call('custom:example'), user(text, { sourceToolUseID: 't1' }))[0], 'custom:example', text);
});

test('a result and instructions in the same event still fold', () => {
  const text = '# Example Skill\n\nFollow these steps.';
  const blocks = [...result().message.content, { type: 'text', text }];
  folded(render(call('example'), user(blocks))[0], 'example', text);
});

test('ordinary Markdown, quoted headings, and text after failed calls stay visible', () => {
  const text = '# My notes\n\nExplain # Update Config Skill';
  assert.deepEqual(render(call('example'), result(), user(text)), [text]);
  assert.deepEqual(render(call('example'), result(true), user('# Example Skill\n\nQuestion')), ['# Example Skill\n\nQuestion']);
});
