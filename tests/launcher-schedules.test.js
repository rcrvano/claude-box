'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../html/launcher.html'), 'utf8');

test('schedule runs never appear among normal sessions, even when opened from Results', () => {
  const ui = { PANES: { run: {}, review: {} } };
  vm.runInNewContext(html.match(/^function visibleRows\(rows\).*$/m)[0], ui);
  const rows = [{ token: 'run', sched: 's', schedQuiet: true }, { token: 'alert', sched: 's' },
    { token: 'failed', sched: 's' }, { token: 'review', schedQuiet: true }, { token: 'chat' }];
  assert.deepEqual(ui.visibleRows(rows).map(s => s.token), ['review', 'chat']);
});
