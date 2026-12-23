'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../html/launcher.html'), 'utf8');

test('permission drafts do not grant access; review and history display escaped, exact operations', () => {
  const ui = { esc: s => String(s).replaceAll('<', '&lt;') };
  vm.runInNewContext(html.slice(html.indexOf('function schedDraft('), html.indexOf('function schedEdit(')), ui);
  const op = { id: 'get:1', name: 'Check HTTP status', detail: '<token>', url: 'https://status.example.com/health' };
  const data = { ids: ['files'], items: [{ id: 'files', name: 'Files', detail: 'Local' }, op], required: [op.id], unlocked: false };
  const a = ui.schedDraft({ ...data, tokens: ['<monitor>'] });
  a.credentials=[{name:'<monitor>',kind:'token'},{name:'cluster',kind:'file'},{name:'env',kind:'env'}];
  a.profiles=[{id:'metrics',title:'Custom operation',input:'agent'}];
  const form=ui.schedAccessHtml(a);
  for (const text of ['Add Vault operation','Kubernetes pod health','Kubernetes CPU','Grafana','Custom operation','Namespace','Environment variable']) assert.ok(form.includes(text),text);
  assert.match(ui.schedAccessHtml(ui.schedDraft({...data,items:[{id:'pods',key:'cluster',name:'Cluster',operation:'pods',detail:'app'}]})), /Vault access[\s\S]*Cluster[\s\S]*Tools/);
  assert.doesNotMatch(ui.schedAccessHtml(a), /<monitor>/);
  assert.equal(ui.schedChanges(a).length, 0);
  assert.match(ui.schedAccessHtml(a), /Review requested access/);
  assert.match(ui.schedAccessHtml(a), /Locked/);
  ui.schedSelect(a);
  assert.deepEqual(data.ids, ['files']);
  assert.equal(ui.schedChanges(a)[0].id, op.id);
  a.draft.delete('files');
  assert.equal(ui.schedChanges(a).length, 2);
  const history = ui.schedAudit({ used: [op], missing: [] });
  assert.match(history, /Access used/);
  assert.match(history, /GET https:\/\/status.example.com\/health/);
  assert.doesNotMatch(history, /<token>|Files/);
  assert.match(ui.schedAudit({ used: [], missing: [op] }), /Review permissions/);
});

test('Results suppresses replies until the scheduled turn ends and retains the original prompt', () => {
  const run = { id: 'r', token: 'tok', at: 0, prompt: 'old text', state: 'running', used: [], missing: [] };
  const ui = { esc: String, document: {}, schedTime: () => '12:00', SCHED_WORD: {}, SCHED: { runs: { s: [run] }, sel: { s: 'r' }, err: {}, detail: {}, reply: {} } };
  vm.runInNewContext(html.slice(html.indexOf('function renderSchedPage('), html.indexOf('function schedEdit(')), ui);
  const el = {}, schedule = { id: 's', prompt: 'new text' };
  ui.renderSchedPage(el, schedule);
  assert.match(el.innerHTML, /old text/);
  assert.doesNotMatch(el.innerHTML, /data-sa="reply"/);
  run.state = 'failed';
  ui.renderSchedPage(el, schedule);
  assert.match(el.innerHTML, /data-sa="reply"/);
});

test('schedule runs never appear among normal sessions, even when opened from Results', () => {
  const ui = { PANES: { run: {}, review: {} } };
  vm.runInNewContext(html.match(/^function visibleRows\(rows\).*$/m)[0], ui);
  const rows = [{ token: 'run', sched: 's', schedQuiet: true }, { token: 'alert', sched: 's' },
    { token: 'failed', sched: 's' }, { token: 'review', schedQuiet: true }, { token: 'chat' }];
  assert.deepEqual(ui.visibleRows(rows).map(s => s.token), ['review', 'chat']);
});
