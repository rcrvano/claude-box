'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../html/launcher.html'), 'utf8');

test('the rail owns each launcher action and live counter exactly once, outside the session scroller', () => {
  const rail = html.match(/<nav id="rail"[\s\S]*?<\/nav>/)?.[0] || '';
  for (const id of ['newbtn', 'taskbtn', 'tmpbtn', 'termbtn', 'inboxbtn', 'vaultbtn', 'schedbtn', 'revbtn', 'kbbtn',
    'sshbtn', 'themebtn', 'setbtn', 'ibadge', 'vaultn', 'schedn', 'revn']) {
    assert.ok(rail.includes(`id="${id}"`), id);
    assert.equal(html.split(`id="${id}"`).length, 2, id);
  }
  for (const id of ['list', 'q', 'instbtn', 'hostm']) assert.ok(!rail.includes(`id="${id}"`));
  const foot = rail.slice(rail.indexOf('<div class="rail-foot">'));
  for (const id of ['voicebtn', 'snoozebtn', 'themebtn', 'setbtn']) assert.ok(foot.includes(`id="${id}"`), id);
  assert.match(html, /<div class="side-foot">[\s\S]*?id="hostm"[\s\S]*?<\/aside>/);
});

test('voice controls show the current state and remaining quiet time in the rail', () => {
  const buttons = { voicebtn: { setAttribute(k, v) { this[k] = String(v); } }, snoozebtn: {} };
  const ui = { $: id => buttons[id], Date: { now: () => 1000 }, navigator: {} };
  vm.runInNewContext(html.slice(html.indexOf('var SAY='), html.indexOf('function voicePlay()')), ui);
  ui.voiceBtn();
  assert.match(buttons.voicebtn.innerHTML, /Voice alerts/);
  assert.match(buttons.snoozebtn.className, /hidden/);
  ui.SAY.on = true;
  ui.voiceBtn();
  assert.equal(buttons.voicebtn['aria-pressed'], 'true');
  assert.doesNotMatch(buttons.snoozebtn.className, /hidden/);
  assert.match(buttons.snoozebtn.innerHTML, /Quiet for an hour/);
  ui.SAY.snooze = 301000;
  ui.voiceBtn();
  assert.match(buttons.snoozebtn.innerHTML, /5m/);
  assert.match(buttons.snoozebtn.className, /quiet/);
});

test('hover is transient, pin persists only on wide screens, and tapping the logo and Escape work without hover', () => {
  const nodes = {}, storage = {}, wide = { matches: true };
  function node(id) {
    const classes = new Set();
    return nodes[id] ||= { id, classList: { contains: k => classes.has(k), toggle: (k, on) => on ? classes.add(k) : classes.delete(k) },
      setAttribute(k,v) { this[k] = String(v); }, addEventListener(k, fn) { this[k] = fn; }, contains(e) { return e === this; } };
  }
  const document = node('document'), rail = node('rail'), trigger = node('railToggle'), pin = node('railPin');
  const timers = new Set();
  function flush() { for (const fn of timers) fn(); timers.clear(); }
  wide.addEventListener = (type, fn) => { wide.change = fn; };
  const ui = { document, $: node, matchMedia: () => wide, ls(k, v) { if (v === undefined) return storage[k]; storage[k] = v; },
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); } };
  const start = html.indexOf('function initNavigationRail()');
  assert.notEqual(start, -1);
  vm.runInNewContext(html.slice(start, html.indexOf('\ninitNavigationRail();', start)) + '\ninitNavigationRail();', ui);
  rail.pointerenter({ pointerType: 'mouse' });
  assert.equal(trigger['aria-expanded'], 'false');
  flush(); assert.equal(trigger['aria-expanded'], 'true');
  rail.pointerleave({ pointerType: 'mouse' }); flush(); assert.equal(trigger['aria-expanded'], 'false');
  rail.pointerenter({ pointerType: 'mouse' }); flush();
  trigger.click(); assert.equal(trigger['aria-expanded'], 'false', 'one click closes the hovered menu');
  rail.focusin({ target: { matches: () => true } });
  assert.equal(trigger['aria-expanded'], 'true');
  trigger.click(); assert.equal(trigger['aria-expanded'], 'false', 'one activation closes the focused menu');
  trigger.click(); assert.equal(trigger['aria-expanded'], 'true');
  document.keydown({ key: 'Escape' }); assert.equal(trigger['aria-expanded'], 'false');
  trigger.click(); pin.click(); rail.pointerleave({ pointerType: 'mouse' }); flush();
  assert.equal(pin['aria-pressed'], 'true');
  assert.equal(storage['cb.railPinned'], '1');
  wide.matches = false; wide.change(); assert.equal(trigger['aria-expanded'], 'false');
  wide.matches = true; wide.change(); assert.equal(pin['aria-pressed'], 'true');
  pin.click(); assert.equal(storage['cb.railPinned'], '0');
  node('densitybtn').click(); assert.equal(node('densitybtn')['aria-pressed'], 'true');
  // Private browsing may not persist preferences. The controls should still work until reload.
  ui.ls = () => null;
  pin.click(); assert.equal(pin['aria-pressed'], 'true');
});
