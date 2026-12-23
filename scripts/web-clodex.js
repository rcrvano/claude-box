'use strict';
// One loopback address per assigned route. A gateway is launched on the first request,
// not per chat. The listener survives child restarts; it never adopts another box's server.
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn, execFile } = require('child_process');
const models = require('./web-models');
const proxies = require('./web-proxies');
const BIN = process.env.CLODEX_BIN || 'clodex';
const HELPER = process.env.CLODEX_CREDENTIAL_HELPER || path.join(__dirname, 'clodex-credential-helper.js');
const HOST = '127.0.0.1';
const gateways = new Map();
const { randomUUID } = require('crypto');
const primary = () => proxies.routeFor('clodex');
let login, error = '', disconnecting = false, timer, revision = 0, pending = Promise.resolve();

function environment(route) {
  return proxies.envFor(route, { ...process.env, BROWSER: 'true', NO_COLOR: '1', CLODEX_CREDENTIAL_HELPER: HELPER });
}
function status(includeLink = false) {
  const gate = gateways.get(primary());
  const connected = models.clodexConnected();
  return { phase: disconnecting ? 'disconnecting' : login ? 'connecting' : connected ? 'connected' : 'idle',
    url: includeLink && login ? login.url : '', port: login?.callback?.port ? Number(login.callback.port) : 0,
    refreshing, gatewayUp: !!gate?.up, error: error || gate?.error || '' };
}
function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', () => reject(new Error('Local gateway port unavailable.')));
    server.listen(port, HOST, () => { server.unref(); resolve(server.address().port); });
  });
}
function stopChild(gate) {
  if (gate.child) gate.child.kill('SIGKILL');
  gate.child = null; gate.up = false; gate.starting = null;
}
function retire(gate, force = false) {
  gate.retired = true;
  gate.server.close();
  if (!gate.active || force) stopChild(gate);
}
async function launch(gate) {
  const env = gate.env;
  const temp = net.createServer();
  const port = await listen(temp);
  await new Promise(resolve => temp.close(resolve));
  if (gate.retired) throw new Error('Route changed. Please retry.');
  const child = gate.child = spawn(BIN, ['server', '--endpoint', '--quick', '--listen', 'local', '--providers', 'chatgpt',
    '--no-discovery', '--no-mask-gateway-ids', '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  // Require the child's own ready banner after bind. A catalog response alone could belong to another box.
  await new Promise((resolve, reject) => {
    let output = '';
    const deadline = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.stdout.on('data', chunk => {
      output = (output + chunk).slice(-4096);
      if (output.includes('clodex server running')) { clearTimeout(deadline); resolve(); }
    });
    child.once('error', () => reject(new Error('Could not run Clodex. Check the box image.')));
    child.once('close', () => {
      clearTimeout(deadline);
      if (gate.child === child) { gate.child = null; gate.up = false; }
      reject(new Error('Clodex did not start. Check the proxy and ChatGPT sign-in.'));
    });
  });
  if (gate.child !== child || !child.pid || child.exitCode !== null) throw new Error('Clodex stopped.');
  gate.port = port; gate.up = true; gate.error = ''; gate.failures = 0;
}
function ready(gate) {
  if (gate.up) return Promise.resolve();
  if (!gate.starting) {
    if (gate.retryAt > Date.now()) return Promise.reject(new Error(gate.error));
    gate.starting = launch(gate).catch(e => {
      gate.error = e.message;
      gate.retryAt = Date.now() + Math.min(60000, 1000 * 2 ** Math.min(++gate.failures, 6));
      throw e;
    }).finally(() => { gate.starting = null; });
  }
  return gate.starting;
}
async function open(route, version) {
  // Keep the original bridge address for later calls in an active turn, even after an edit.
  let env;
  try { env = environment(route); }
  catch (_) { return; } // Missing or temporary profile: leave this route unavailable, not direct.
  const gate = { route, version, env, active: 0, failures: 0, last: Date.now() };
  gate.server = http.createServer(async (req, res) => {
    if (gate.retired || !req.url.startsWith('/anthropic/v1/')) { res.writeHead(404); res.end(); return; }
    gate.active++;
    let out;
    res.on('close', () => {
      out?.destroy(); gate.last = Date.now();
      if (!--gate.active && gate.retired) stopChild(gate);
    });
    const fail = () => {
      if (res.headersSent) return res.destroy();
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: gate.error || 'Clodex unavailable. Check Settings > Models.' } }));
    };
    try {
      await ready(gate);
      if (res.destroyed) return;
      out = http.request({ host: HOST, port: gate.port, path: req.url, method: req.method,
        headers: { ...req.headers, host: `${HOST}:${gate.port}`, connection: 'close' }, agent: false }, response => {
        res.writeHead(response.statusCode, response.headers);
        response.on('error', () => res.destroy()); response.pipe(res);
      });
      out.on('error', fail); req.pipe(out);
    } catch (_) { fail(); }
  });
  const port = await listen(gate.server);
  gate.base = `http://${HOST}:${port}/anthropic`;
  gate.binding = randomUUID();
  gateways.set(route, gate);
}
function endpoint(route) {
  const gate = gateways.get(route);
  if (!gate || gate.version !== proxies.version(route)) throw new Error('ChatGPT route not ready. Check Settings > Models.');
  return gate.base;
}
async function reconcile() {
  models.migrateProxy();
  await proxies.prepare();
  const routes = new Set();
  if (models.clodexConnected() && !disconnecting) {
    routes.add(primary());
    for (const m of models.list().providers.find(p => p.id === 'clodex').models) routes.add(proxies.routeFor('clodex/' + m.id));
  }
  for (const [route, gate] of gateways) {
    if (!routes.has(route) || gate.version !== proxies.version(route)) {
      gateways.delete(route);
      if (disconnecting) retire(gate, true);
      else proxies.whenIdle(gate.binding, () => retire(gate));
    }
  }
  for (const route of routes) if (!gateways.has(route)) await open(route, proxies.version(route));
  return models.writeConsoleEnv();
}
function prepare() {
  pending = pending.catch(() => {}).then(reconcile).catch(e => {
    models.blockConsole();
    throw e;
  });
  return pending;
}
let refreshId = 0, refreshing = false;
async function refreshModels() {
  const id = ++refreshId, current = revision;
  refreshing = true;
  try { await loadCatalog(id, current); }
  catch (e) {
    if (id === refreshId && current === revision) { error = e.message; throw e; }
  } finally { if (id === refreshId) refreshing = false; }
}
async function loadCatalog(id, current) {
  await prepare();
  if (id !== refreshId || current !== revision) return;
  const gate = gateways.get(primary());
  if (!gate) {
    if (!models.clodexConnected()) throw new Error('Connect ChatGPT first.');
    environment(primary()); // Report the specific profile error, including an imported relay.
    throw new Error('ChatGPT route not ready. Check Settings > Models.');
  }
  gate.retryAt = 0;
  await ready(gate);
  const rows = await new Promise((resolve, reject) => {
    const fail = () => reject(new Error('ChatGPT catalog unavailable. Check the proxy and refresh.'));
    const req = http.get(gate.base + '/v1/models', { headers: { 'x-api-key': 'clodex-local', 'anthropic-version': '2023-06-01' } }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; if (body.length > 1048576) res.destroy(); });
      res.on('error', fail); res.on('aborted', fail);
      res.on('end', () => {
        try { if (res.statusCode === 200) return resolve(JSON.parse(body).data); } catch (_) {}
        fail();
      });
    });
    req.setTimeout(8000, () => req.destroy()); req.on('error', fail);
  });
  const catalog = new Map();
  for (const item of Array.isArray(rows) ? rows : []) {
    const match = /^anthropic-chatgpt__([\w.-]+)$/.exec(item?.id);
    if (!match) continue;
    const id = 'clodex:chatgpt:' + match[1];
    catalog.set(id, { id, label: String(item.display_name || match[1]) });
  }
  if (id !== refreshId || current !== revision || gate.retired || disconnecting || !models.clodexConnected()) return;
  if (!catalog.size) throw new Error('No ChatGPT models returned. Check your sign-in.');
  models.setClodexModels([...catalog.values()]); error = '';
  await prepare();
}

// Parse complete lines, not arbitrary chunks from the CLI spinner. Keep the callback local
// and bound to this attempt; no callback URLs or child output go to the logs.
function collect(attempt, chunk) {
  if (login !== attempt || attempt.url) return;
  attempt.buffer = (attempt.buffer + chunk).slice(-32768);
  const lines = attempt.buffer.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').split(/[\r\n]/);
  attempt.buffer = lines.pop();
  for (const line of lines) {
    try {
      const url = new URL(line.match(/https:\/\/auth\.openai\.com\/[^\s│]+/)[0]);
      const cb = new URL(url.searchParams.get('redirect_uri'));
      const state = url.searchParams.get('state');
      if (!state || cb.protocol !== 'http:' || ![HOST, 'localhost'].includes(cb.hostname) || !cb.port || cb.username || cb.password) continue;
      attempt.url = url.href; attempt.callback = cb; attempt.state = state; attempt.buffer = ''; attempt.notify(); return;
    } catch (_) {}
  }
}
async function connect() {
  await prepare();
  if (disconnecting) throw new Error('Disconnect in progress.');
  if (login) return status(true);
  const route = primary();
  const child = spawn(BIN, ['providers', 'auth', 'chatgpt'], { env: environment(route), stdio: ['ignore', 'pipe', 'pipe'] });
  revision++;
  const attempt = login = { child, route, url: '', buffer: '', version: proxies.version(route) };
  error = '';
  const link = new Promise(resolve => { attempt.notify = resolve; });
  const timeout = setTimeout(() => { if (login === attempt) child.kill('SIGKILL'); }, 600000).unref();
  child.stdout.on('data', d => collect(attempt, d));
  child.stderr.on('data', d => collect(attempt, d));
  child.on('error', () => { if (login === attempt) error = 'Could not start Clodex.'; });
  attempt.done = new Promise(resolve => child.once('close', code => {
    clearTimeout(timeout); resolve(); attempt.notify();
    if (login !== attempt) return;
    login = null;
    if (code !== 0) { error ||= 'ChatGPT sign-in failed or expired. Check the proxy and try again.'; return; }
    try {
      if (!models.clodexConnected()) models.setClodexModels([]);
      for (const gate of gateways.values()) retire(gate);
      gateways.clear();
      refreshModels().catch(() => {}); // Only the current refresh publishes its error.
    } catch (_) { error = 'Could not save ChatGPT settings.'; }
  }));
  const wait = setTimeout(attempt.notify, 8000).unref();
  await link; clearTimeout(wait); return status(true);
}
async function cancel() {
  const previous = login; login = null; error = '';
  if (previous) { previous.child.kill('SIGKILL'); await previous.done; }
}
async function paste(raw) {
  const a = login;
  if (!a?.callback || a.busy) throw new Error('Sign-in expired or already submitted. Start again.');
  let url;
  try { url = new URL(String(raw).trim()); } catch (_) { throw new Error('Paste the full callback address.'); }
  if (url.origin !== a.callback.origin || url.pathname !== a.callback.pathname || url.username || url.password || url.hash)
    throw new Error('Wrong callback address for this sign-in.');
  if (url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== a.state ||
      url.searchParams.getAll('code').length !== 1 || !url.searchParams.get('code')) throw new Error('Use the callback for the current sign-in attempt.');
  a.busy = true;
  try {
    await new Promise((resolve, reject) => {
      const fail = () => reject(new Error('Callback was not accepted. Check the address or sign in again.'));
      const req = http.get({ host: HOST, port: a.callback.port, path: a.callback.pathname + url.search, agent: false }, res => {
        res.resume(); if (res.statusCode >= 200 && res.statusCode < 300) resolve(); else fail();
      });
      req.on('error', fail); req.setTimeout(12000, () => req.destroy());
    });
  } catch (e) { a.busy = false; throw e; }
}
async function disconnect() {
  if (disconnecting) throw new Error('Disconnect in progress.');
  disconnecting = true; revision++;
  try {
    await cancel();
    await prepare();
    await new Promise((resolve, reject) => {
      execFile(BIN, ['providers', 'remove', 'chatgpt'], { env: environment(primary()), timeout: 60000, killSignal: 'SIGKILL' },
        e => e ? reject(new Error('Could not remove ChatGPT. Check the proxy or disable Clodex in ChatGPT settings.')) : resolve());
    });
    models.removeKey('clodex');
  } finally { disconnecting = false; await prepare(); }
}
async function reconfigure() {
  const current = ++revision;
  if (login && (login.route !== primary() || login.version !== proxies.version(login.route))) await cancel();
  await prepare();
  error = '';
  if (models.clodexConnected()) refreshModels().catch(e => { if (current === revision) error = e.message; });
}
function startTimers() {
  if (timer) return;
  reconfigure().catch(e => { error = e.message; });
  timer = setInterval(() => {
    for (const gate of gateways.values()) {
      if (!gate.active && gate.child && gate.up && Date.now() - gate.last > 15 * 60000) stopChild(gate);
    }
  }, 30000).unref();
}
function stop() {
  clearInterval(timer); timer = null; revision++;
  cancel();
  for (const gate of gateways.values()) retire(gate, true);
  gateways.clear(); proxies.close();
}
const binding = route => gateways.get(route)?.binding;
module.exports = { status, connect, cancel, paste, disconnect, refreshModels, prepare, endpoint, binding, reconfigure, startTimers, stop };
