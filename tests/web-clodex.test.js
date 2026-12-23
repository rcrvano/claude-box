'use strict';
// web-clodex.js: the ChatGPT sign-in flow driven against a fake clodex binary, the credential
// helper protocol, and the env chats run with. Loopback network only. Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-clodex-'));
process.env.WEB_MODELS_DIR = path.join(dir, 'claude');
process.env.CLODEX_BIN = path.join(dir, 'fake-clodex.js');
process.env.WEB_CLODEX_PORT = '0';
process.env.FAKE_AUTH_PORT = '14755';
delete process.env.ANTHROPIC_BASE_URL;
delete process.env.ANTHROPIC_AUTH_TOKEN;
delete process.env.WEB_LISTEN_ADDR;          // no callback relay under test
test.after(() => { clodex.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

// the fake clodex: argv dispatch, loopback-only listeners, exits on the first callback request
fs.writeFileSync(process.env.CLODEX_BIN, [
  '#!/usr/bin/env node',
  "const http = require('http');",
  'const a = process.argv.slice(2);',
  "if (a[0] === '--version') { console.log('clodex 0.0.0-fake'); process.exit(0); }",
  "if (a[0] === 'providers' && a[1] === 'remove') process.exit(0);",
  "if (a[0] === 'models' && a[1] === '--list') {",
  "  console.log('clodex:chatgpt:gpt-6.2-sol');",
  "  console.log('clodex:chatgpt:gpt-6-luna');",
  '  process.exit(0); }',
  "if (a[0] === 'models' && a[1] === '--json') {",
  "  console.log(JSON.stringify({ favorites: [{ id: 'clodex:chatgpt:gpt-6.2-sol', label: 'GPT-6.2 Sol', aliases: ['sol'] }] }));",
  '  process.exit(0); }',
  "if (a[0] === 'providers' && a[1] === 'auth') {",
  '  const port = Number(process.env.FAKE_AUTH_PORT);',
  "  const host = process.env.FAKE_CALLBACK_HOST || '127.0.0.1';",
  "  console.log('Sign in: https://auth.openai.com/authorize?client_id=abc&state=xyz&redirect_uri=' + encodeURIComponent('http://' + host + ':' + port + '/callback'));",
  '  const srv = http.createServer((req, res) => { res.end("ok"); srv.close(() => process.exit(0)); });',
  "  srv.on('error', () => process.exit(3));",
  '  srv.listen(port, "127.0.0.1");',
  '  setTimeout(() => process.exit(1), 20000);',
  '  return; }',
  "if (a[0] === 'server') {",
  '  const port = Number(a[a.indexOf("--port") + 1]);',
  '  const srv = http.createServer((req, res) => {',
  '    res.writeHead(200, { "content-type": "application/json" });',
  '    res.end(JSON.stringify({ data: [',
  '      { id: "anthropic-chatgpt__gpt-6.2-sol", display_name: "GPT-6.2 Sol (ChatGPT)" },',
  '      { id: "anthropic-chatgpt__gpt-6-luna", display_name: "GPT-6 Luna (ChatGPT)" } ] })); });',
  "  srv.on('error', () => process.exit(3));",
  '  srv.listen(port, "127.0.0.1", () => console.log("clodex server running"));',
  '  setTimeout(() => process.exit(0), 20000);',
  '  return; }',
  'process.exit(2);',
].join('\n'));
fs.chmodSync(process.env.CLODEX_BIN, 0o755);

const models = require('../scripts/web-models.js');
const clodex = require('../scripts/web-clodex.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  const deadline = Date.now() + 8000;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
    await sleep(200);
  }
}

test('the credential helper stores and returns exact bytes', () => {
  const helper = path.join(__dirname, '..', 'scripts', 'clodex-credential-helper.js');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = Object.assign({}, process.env, { HOME: home });
  const run = (args, input) => spawnSync(process.execPath, [helper].concat(args), { input, env });
  assert.strictEqual(run(['set', 'clodex', 'acc1'], 'secret-bytes').status, 0);
  const g = run(['get', 'clodex', 'acc1'], '');
  assert.strictEqual(g.status, 0);
  assert.strictEqual(g.stdout.toString(), 'secret-bytes');        // exact bytes, no added newline
  run(['set', 'clodex', 'acc2'], 'x');
  const mode = fs.statSync(path.join(home, '.clodex-cred-store', 'clodex::acc2')).mode & 0o777;
  assert.strictEqual(mode, 0o600);
  assert.strictEqual(run(['delete', 'clodex', 'acc1'], '').status, 0);
  assert.strictEqual(run(['get', 'clodex', 'acc1'], '').status, 2); // not found
  assert.strictEqual(run(['delete', 'clodex', 'gone'], '').status, 2);
  assert.strictEqual(run(['set', 'clodex', 'bad/name'], 'x').status, 1); // identifier check
  assert.strictEqual(run(['nope', 'clodex', 'acc1'], '').status, 1);
});

const proxies = require('../scripts/web-proxies');
test('a temporary relay cannot create a signed-in account or fall back to direct', async () => {
  fs.mkdirSync(process.env.WEB_MODELS_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.WEB_MODELS_DIR, 'web-providers.json'), JSON.stringify({
    providers: { clodex: { key: 'clodex-local', proxy: 'http://localhost:17600', models: [] } }
  }));
  models.migrateProxy();
  assert.strictEqual(models.clodexConnected(), true, 'empty catalog does not mean disconnected');
  models.setClodexModels([{ id: 'sample', label: 'Sample' }]);
  models.setDefault('clodex/sample');
  assert.strictEqual(await clodex.prepare(), false, 'do not restore a console with a temporary relay');
  models.removeKey('clodex');
  await proxies.prepare();
  const id = proxies.routeFor('clodex');
  assert.throws(() => proxies.envFor(id, {}), /temporary relay/);
  assert.strictEqual(models.clodexConnected(), false);
  proxies.assign('clodex', 'box');
  proxies.remove(id);
});

test('an occupied old port is not adopted as a gateway', async t => {
  const taken = require('http').createServer();
  await new Promise(resolve => taken.listen(0, '127.0.0.1', resolve));
  const original = process.env.WEB_CLODEX_PORT;
  t.after(() => { taken.close(); process.env.WEB_CLODEX_PORT = original; models.removeKey('clodex'); });
  process.env.WEB_CLODEX_PORT = String(taken.address().port);
  models.setClodexModels([{ id: 'sample', label: 'Sample' }]);
  models.setDefault('clodex/sample');
  await clodex.prepare();
  const endpoint = models.envFor(models.resolve('clodex/sample'), {}).ANTHROPIC_BASE_URL;
  assert.notStrictEqual(new URL(endpoint).port, process.env.WEB_CLODEX_PORT);
  assert.strictEqual(clodex.status().gatewayUp, false);
});

test('localhost redirects must match the advertised origin and expire on cancel', async () => {
  process.env.FAKE_CALLBACK_HOST = 'localhost';
  try { assert.ok((await clodex.connect()).url); } finally { delete process.env.FAKE_CALLBACK_HOST; }
  await assert.rejects(clodex.paste('http://127.0.0.1:14755/callback?state=xyz&code=1'), /address/);
  await clodex.cancel();
  await assert.rejects(clodex.paste('http://127.0.0.1:14755/callback?state=xyz&code=1'), /expired/);
});

test('connect hands the sign-in URL over', async () => {
  const st = await clodex.connect();
  assert.ok(/auth\.openai\.com/.test(st.url), 'the auth URL appears');
  assert.strictEqual(st.port, Number(process.env.FAKE_AUTH_PORT)); // parsed from redirect_uri
  assert.strictEqual(st.phase, 'connecting');
});

test('paste rejects anything but a loopback address', async () => {
  await assert.rejects(clodex.paste('https://evil.example.com/cb?code=1'), /address/);
  await assert.rejects(clodex.paste('ftp://127.0.0.1/cb'), /address/);
  await assert.rejects(clodex.paste('not a url'), /address/);
  await assert.rejects(clodex.paste('http://127.0.0.1:14755/callback?code=1&state=old'), /attempt/);
  await assert.rejects(clodex.paste('http://127.0.0.1:14756/callback?code=1&state=xyz'), /address/);
});

test('paste replays the redirect and completes the sign-in', async () => {
  await clodex.paste(`http://127.0.0.1:${process.env.FAKE_AUTH_PORT}/callback?code=1&state=xyz`);
  // The phase flips on child exit; the catalog lands after the gateway comes up.
  await until(() => {
    const p = models.list(true).providers.find((x) => x.id === 'clodex');
    return models.clodexConnected() && p.models.length === 2;
  }, 'the sign-in and the catalog to land');
  assert.strictEqual(clodex.status().phase, 'connected');
  const p = models.list(true).providers.find((x) => x.id === 'clodex');
  assert.deepStrictEqual(p.models.map((m) => m.id), ['clodex:chatgpt:gpt-6.2-sol', 'clodex:chatgpt:gpt-6-luna']);
  assert.strictEqual(p.models[0].label, 'GPT-6.2 Sol (ChatGPT)');
  const store = JSON.parse(fs.readFileSync(path.join(process.env.WEB_MODELS_DIR, 'web-providers.json'), 'utf8'));
  assert.strictEqual((fs.statSync(path.join(process.env.WEB_MODELS_DIR, 'web-providers.json')).mode & 0o777), 0o600);
  assert.strictEqual(store.providers.clodex.key, 'clodex-local');  // placeholder, never a real secret
});

test('chats run with the local gateway env', () => {
  const base = { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'oauth' };
  const sel = models.resolve('clodex/clodex:chatgpt:gpt-6.2-sol');
  assert.strictEqual(sel.ref, 'clodex/clodex:chatgpt:gpt-6.2-sol');
  const e = models.envFor(sel, base);
  assert.match(e.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+\/anthropic$/);
  assert.strictEqual(e.ANTHROPIC_AUTH_TOKEN, 'clodex-local');
  assert.strictEqual(e.ANTHROPIC_DEFAULT_SONNET_MODEL, 'clodex:chatgpt:gpt-6.2-sol');
  assert.strictEqual(e.CLAUDE_CODE_OAUTH_TOKEN, undefined);        // never the Claude subscription
  assert.strictEqual(e.PATH, '/bin');
  assert.strictEqual(models.resolve('clodex/clodex:chatgpt:gpt-9-missing').ref !== '', true); // falls back
});

test('distinct routes have independent local listeners', async () => {
  const other = 'clodex/clodex:chatgpt:gpt-6-luna';
  proxies.assign(other, 'direct');
  await clodex.prepare();
  const a = models.envFor(models.resolve('clodex/clodex:chatgpt:gpt-6.2-sol'), {});
  const b = models.envFor(models.resolve(other), {});
  assert.notEqual(a.ANTHROPIC_BASE_URL, b.ANTHROPIC_BASE_URL);
  const running = models.resolve(other);
  proxies.assign(other, 'inherit');
  await clodex.prepare();
  proxies.assign(other, 'direct');
  await clodex.prepare();
  assert.strictEqual(models.sameRoute(running, models.resolve(other)), false, 'a reopened gateway needs a fresh SDK process');
  proxies.assign(other, 'inherit');
  await clodex.prepare();
});

test('changing routes between tool calls keeps the old listener until the turn ends', async () => {
  const ref = 'clodex/clodex:chatgpt:gpt-6-luna';
  proxies.assign(ref, 'direct');
  await clodex.prepare();
  const sel = models.resolve(ref);
  const release = models.holdRoute(sel);
  const url = models.envFor(sel, {}).ANTHROPIC_BASE_URL + '/v1/models';
  const get = () => new Promise((resolve, reject) => {
    require('http').get(url, { agent: false }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  proxies.assign(ref, 'inherit');
  await clodex.prepare();
  try { assert.strictEqual(await get(), 200); } finally { release(); }
  await assert.rejects(get(), /ECONNREFUSED/);
});

test('the gateway comes up; disconnect revokes and clears', async () => {
  await clodex.prepare();
  await until(() => clodex.status().gatewayUp, 'the gateway to answer');
  await clodex.disconnect();
  assert.strictEqual(models.clodexConnected(), false);
  const p = models.list(true).providers.find((x) => x.id === 'clodex');
  assert.strictEqual(p.connected, false);
  assert.deepStrictEqual(p.models, []);
  await clodex.prepare();                                          // no gateway without a sign-in
  await sleep(100);
  assert.strictEqual(clodex.status().gatewayUp, false);
});
