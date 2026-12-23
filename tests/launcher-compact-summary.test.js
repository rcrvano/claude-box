'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../html/launcher.html'), 'utf8');
const intro = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.';
const summary = intro + '\n\n<system-reminder>tools</system-reminder>\nSummary:\nEarlier work';
function render(content, meta = false) {
  const items = [];
  const ui = {
    el(tag, cls, label) { return { tag, cls, label, children: [], appendChild(child) { this.children.push(child); } }; },
    AGENT_MSG: /^<agent-message/, userTextHtml(_, text) { items.push(text); }
  };
  vm.runInNewContext(html.slice(html.indexOf('function renderItem('), html.indexOf('var rafPending=')), ui);
  ui.renderItem({ inner: { appendChild(item) { items.push(item); } }, r: { seen: {} } }, { type: 'user', meta, message: { content } });
  return items;
}

test('live and saved compaction summaries start closed and retain literal text', () => {
  for (const items of [render(summary), render([{ type: 'text', text: intro }, { type: 'text', text: summary.slice(intro.length) }], true)]) {
    assert.equal(items.length, 1);
    assert.equal(items[0].tag, 'details');
    assert.ok(!items[0].open);
    assert.equal(items[0].children[0].tag, 'summary');
    assert.equal(items[0].children[1].textContent, summary);
  }
});

test('a user quoting a summary in a question still gets a normal message', () => {
  const question = 'Why do I see this?\n' + summary;
  assert.deepEqual(render(question), [question]);
});
