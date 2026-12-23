'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const html = fs.readFileSync(path.join(__dirname, '../html/launcher.html'), 'utf8');
const ui = { esc: s => String(s).replace(/</g, '&lt;') };
vm.runInNewContext(html.slice(html.indexOf('function routeSelect('), html.indexOf('function setModels(')), ui);

test('a provider can choose a proxy before sign-in, while a model inherits by default', () => {
  const catalog = { routes: { clodex: 'example' }, profiles: [{ id: 'example', name: 'East <test>' }] };
  const provider = ui.routeSelect('clodex', catalog);
  assert.match(provider, /value="example" selected/);
  assert.match(provider, /East &lt;test>/);
  const model = ui.routeSelect('clodex/example', catalog);
  assert.match(model, /value="inherit" selected/);
  assert.match(model, /value="direct"/);
});

test('a missing assigned profile is visible rather than presented as direct or inherited', () => {
  const select = ui.routeSelect('claude', { routes: { claude: 'missing' }, profiles: [] });
  assert.match(select, /value="missing" selected disabled/);
});

test('a pasted connection string fills the form fields', () => {
  assert.deepEqual(ui.parseProxyLink('#HTTPS_PROXY=https://ivan:secret@134.209.30.185:8444'),
    { type: 'https', host: '134.209.30.185', port: '8444', username: 'ivan', password: 'secret' });
  assert.deepEqual(ui.parseProxyLink('socks5://example.com'),
    { type: 'socks5', host: 'example.com', port: '1080', username: '', password: '' });
  assert.deepEqual(ui.parseProxyLink('export HTTP_PROXY="http://u:p@10.0.0.2:3128"'),
    { type: 'http', host: '10.0.0.2', port: '3128', username: 'u', password: 'p' });
  assert.throws(() => ui.parseProxyLink('ftp://x'), /Unsupported scheme/);
  assert.throws(() => ui.parseProxyLink('not a url'), /Could not parse/);
});

test('an unchanged sign-in poll preserves the callback input', () => {
  const original = 'local callback in progress';
  const input = { value: original };
  const card = { set innerHTML(_) { input.value = ''; } };
  const cx = { phase: 'connecting', url: 'https://auth.openai.com/example' };
  ui.updateLogin(card, cx, { connected: false, models: [] });
  input.value = original;
  ui.updateLogin(card, { ...cx }, { connected: false, models: [] });
  assert.equal(input.value, original);
  ui.updateLogin(card, { ...cx }, { connected: true, models: [{ id: 'example' }] });
  assert.equal(input.value, original, 'catalog updates must not replace the current login form');
});
