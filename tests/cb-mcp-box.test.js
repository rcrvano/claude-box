'use strict';
// cb-mcp.js box_sessions / box_send: other sessions of the box, stopped ones included, through the
// sidecar's /chat/api/{sessions,send} (a fake sidecar here). Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

test('box_sessions lists stopped sessions too, box_send reports a wake-up', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-mcp-box-'));
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', '.cb-api-token'), 'T');
  const seen = [];
  const now = Math.floor(Date.now() / 1000);
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => { b += d; });
    req.on('end', () => {
      seen.push({ url: req.url, token: req.headers['x-cb-api-token'], body: JSON.parse(b || '{}') });
      if (req.url === '/chat/api/sessions') res.end(JSON.stringify({ ok: true, sessions: [
        { token: 'me', title: 'Me', cwd: '/w/me', state: 'idle', lastActivity: now },
        { token: 'ch1', title: 'ClickHouse', cwd: '/w/tmp/ch', state: 'stopped', lastActivity: now - 86400 },
        { token: 'gr1', title: 'Grafana', cwd: '/w/tmp/gr', state: 'idle', lastActivity: now - 120 }] }));
      else res.end(JSON.stringify({ ok: true, token: 'ch1', title: 'ClickHouse', woke: true }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const m = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'cb-mcp.js')], {
    env: Object.assign({}, process.env, { HOME: home, WEB_TERMINAL_PORT: String(srv.address().port), CB_SESSION: 'me' }) });
  const by = {};
  let out = '';
  const done = new Promise((resolve) => m.stdout.on('data', (d) => {
    out += d; let i;
    while ((i = out.indexOf('\n')) >= 0) { const o = JSON.parse(out.slice(0, i)); out = out.slice(i + 1); by[o.id] = o; }
    if (by[1] && by[2]) resolve();
  }));
  const send = (o) => m.stdin.write(JSON.stringify(o) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'box_sessions', arguments: { query: 'click' } } });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'box_send', arguments: { session: 'ClickHouse', text: 'reward types?' } } });
  await done;
  m.kill(); srv.close(); fs.rmSync(home, { recursive: true, force: true });
  const list = by[1].result.content[0].text;
  assert.match(list, /ClickHouse \[ch1\] · stopped · 1d ago/);
  assert.ok(!/Grafana|Me \[/.test(list), 'filtered, and not itself');
  assert.match(by[2].result.content[0].text, /started it to read the message/);
  const s = seen.find((x) => x.url === '/chat/api/send');
  assert.deepStrictEqual(s.body, { session: 'ClickHouse', text: 'reward types?', from: 'me' });
  assert.strictEqual(s.token, 'T');
});

test('box_new_session starts a session in a task folder and says where', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-mcp-new-'));
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', '.cb-api-token'), 'T');
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => { b += d; });
    req.on('end', () => {
      seen.push({ url: req.url, body: JSON.parse(b || '{}') });
      res.end(JSON.stringify({ ok: true, token: 'n1', cwd: '/workspace/tasks/proj-1-fix',
        task: { slug: 'proj-1-fix', created: true, branch: 'feature/PROJ-1', repos: ['api'], errors: ['web: no such repo'] } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const m = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'cb-mcp.js')], {
    env: Object.assign({}, process.env, { HOME: home, WEB_TERMINAL_PORT: String(srv.address().port), CB_SESSION: 'me' }) });
  let out = '', got = null;
  const done = new Promise((resolve) => m.stdout.on('data', (d) => {
    out += d; const i = out.indexOf('\n'); if (i >= 0) { got = JSON.parse(out.slice(0, i)); resolve(); }
  }));
  m.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'box_new_session', arguments: {
    prompt: 'Fix it', title: 'PROJ-1', task: { key: 'PROJ-1', title: 'fix', repos: ['api', 'https://example.com/acme/web.git'] } } } }) + '\n');
  await done;
  m.kill(); srv.close(); fs.rmSync(home, { recursive: true, force: true });
  const t = got.result.content[0].text;
  assert.match(t, /Started "PROJ-1" \[n1\] in \/workspace\/tasks\/proj-1-fix \(task folder proj-1-fix, new, branch feature\/PROJ-1, repos: api\)/);
  assert.match(t, /Repo errors: web: no such repo/);
  assert.strictEqual(seen[0].url, '/chat/api/new');
  assert.deepStrictEqual(seen[0].body.task, { key: 'PROJ-1', title: 'fix', repos: ['api', { url: 'https://example.com/acme/web.git' }] });
  assert.strictEqual(seen[0].body.from, 'me');
  assert.strictEqual(seen[0].body.prompt, 'Fix it');
});
