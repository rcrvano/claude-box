'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const html = fs.readFileSync(path.join(__dirname, '../html/launcher.html'), 'utf8');
const ui = { toolBody: (_, input) => JSON.stringify(input) };
vm.runInNewContext(html.match(/^function esc\(s\).*$/m)[0] + '\n' +
  html.slice(html.indexOf('// ---------- permission / question cards'), html.indexOf('function renderBanner(')), ui);

test('Inbox does not send a one-time approval to a legacy browser gate', () => {
  const ctx = { esc: ui.esc, INBOX: { reply: {}, err: {} }, iAgo: () => 'now' };
  vm.runInNewContext(html.match(/function iCard\(i\)\{[\s\S]*?\n\}/)[0], ctx);
  const render = (tool, id) => ctx.iCard({ token: 'chat', kind: 'needs', perm: { tool, id } });
  assert.doesNotMatch(render('Browser', 'p1'), /data-ia="allow"/);
  assert.match(render('Browser', 'p1'), /data-ia="open"/);
  assert.match(render('Browser', 'browser-1234'), /data-ia="allow"/);
  assert.match(render('Read', 'p2'), /data-ia="allow"/);
});

test('scrolling the script on a phone does not start dictation', () => {
  const handlers = {};
  let starts = 0;
  const ctx = { c: { addEventListener(name, fn) { handlers[name] = fn; } },
    p: { log: { scrollHeight: 400, clientHeight: 400, scrollTop: 0 } }, VOICE: { start() { starts++; } } };
  vm.runInNewContext(html.slice(html.indexOf('var swy=null'), html.indexOf('p.stopb.addEventListener')), ctx);
  function swipe(inCard) {
    handlers.touchstart({ touches: [{ clientY: 150 }], target: { closest: s => inCard && s === '.browser-access' } });
    handlers.touchmove({ touches: [{ clientY: 20 }] });
  }
  swipe(true);
  assert.equal(starts, 0);
  swipe(false);
  assert.equal(starts, 1);
});

function card(input) {
  const listeners = {}, button = {}, session = { checked: false }, sent = [];
  const box = { dataset: {}, addEventListener(type, fn) { listeners[type] = fn; },
    querySelector(selector) { return selector.includes('session') ? session : button; }, remove() {} };
  ui.el = () => box;
  ui.wsSend = msg => sent.push(msg);
  ui.renderPerm({ wire: 'w', perms: {}, permsEl: { appendChild() {} } }, { tool: 'Browser', id: 'p1', input });
  return { html: box.innerHTML, button, selectSession() { session.checked = true; listeners.change(); },
    click(a) { listeners.click({ target: { closest: () => ({ dataset: { a } }) } }); return { ...sent.pop() }; } };
}

test('Ask every time removes session scope and describes the single request', () => {
  const c = card({ action: 'snapshot', params: {}, onceOnly: true });
  assert.doesNotMatch(c.html, /value="session"|Both options|How long/);
  assert.match(c.html, /Allow once/);
  assert.equal(c.click('allow').browserScope, 'once');
});

test('session mode preselects the session option but still offers one request', () => {
  const c = card({ action: 'navigate', params: {}, preferSession: true });
  assert.match(c.html, /value="session" checked/);
  assert.match(c.html, /Allow for this session/);
  assert.match(c.html, /This request only/);
});

test('script card shows hints and a literal destination, not raw code or a claim of site isolation', () => {
  const code = `async p=>{await p.goto('http://127.0.0.1:8796/preview.html');await p.click('summary');await p.screenshot({path:'test.jpg'})}`;
  const c = card({ action: 'run_code_unsafe', params: { code } });
  const summary = c.html.split('<details')[0];
  assert.match(summary, /127\.0\.0\.1:8796\/preview\.html/);
  assert.match(summary, /screenshot/i);
  assert.match(summary, /click/i);
  assert.match(summary, /signed in/);
  assert.doesNotMatch(summary, /async p/);
  assert.match(c.html, /<details>.*View script.*async p/s);
  assert.match(c.html, /This script only/);
});

test('unknown scripts are not run or treated as HTML, and the entire request is available', () => {
  const code = 'throw new Error("<img src=x>")' + ' '.repeat(4000) + '/* end */';
  const c = card({ action: 'run_code_unsafe', params: { code, extra: '<tag>' } });
  assert.match(c.html, /custom browser script/i);
  assert.doesNotMatch(c.html, /<img|<tag>/);
  assert.match(c.html, /end \*\//);
  assert.match(c.html, /&lt;tag&gt;/);
});

test('new and reconnected cards default to once; answers cannot grant a session on legacy servers', () => {
  const input = { action: 'navigate', params: { url: 'https://example.com/<test>' } };
  const c = card(input);
  assert.match(c.html, /This request only/);
  assert.match(c.html, /value="once" checked/);
  assert.match(c.html, /Allow once/);
  assert.match(c.html, /example.com\/&lt;test&gt;/);
  c.selectSession();
  assert.equal(c.button.textContent, 'Allow for this session');
  assert.deepEqual(c.click('allow'), { op: 'perm', key: 'w', id: 'p1', browserScope: 'session' });
  assert.deepEqual(card(input).click('allow'), { op: 'perm', key: 'w', id: 'p1', browserScope: 'once' });
  const deny = card(input);
  deny.selectSession();
  assert.deepEqual(deny.click('deny'), { op: 'perm', key: 'w', id: 'p1', allow: false });
});
