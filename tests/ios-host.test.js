'use strict';
// scripts/ios-host.py, the Mac helper for ./claude-box --ios: only on macOS (it refuses elsewhere).
// It must answer nothing without a registered box's token, and install only from that box's workspace.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'ios-host.py');
const mac = process.platform === 'darwin';

test('ios-host.py refuses to run off macOS', { skip: mac }, () => {
  let code = 0;
  try { execFileSync('python3', [SCRIPT, 'status'], { stdio: 'pipe' }); } catch (e) { code = e.status; }
  assert.strictEqual(code, 2);
});

test('ios-host.py: token per box, paths only from that box\'s workspace', { skip: !mac }, async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-ioshost-')));
  const ws = path.join(tmp, 'ws'); fs.mkdirSync(ws);
  fs.writeFileSync(path.join(tmp, 'tok'), 'secret-token\n');
  const env = Object.assign({}, process.env, { IOS_HOST_REGISTRY: path.join(tmp, 'reg') });
  execFileSync('python3', [SCRIPT, 'register', '--box', 'b1', '--token-file', path.join(tmp, 'tok'), '--workspace', ws], { env });
  assert.strictEqual(fs.statSync(path.join(tmp, 'reg', 'b1.json')).mode & 0o777, 0o600);
  const port = 47000 + Math.floor(Math.random() * 900);
  const p = spawn('python3', [SCRIPT, 'serve', '--port', String(port)], { env, stdio: 'ignore' });
  const req = (method, url, tok, body) => new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : '';
    const headers = Object.assign({ 'content-length': Buffer.byteLength(data) }, tok ? { 'x-cb-ios-token': tok } : {});
    const r = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve([res.statusCode, b]));
    });
    r.on('error', () => resolve([0, '']));
    if (data) r.write(data);
    r.end();
  });
  try {
    for (let i = 0; i < 50; i++) { if ((await req('GET', '/status'))[0]) break; await new Promise((r) => setTimeout(r, 100)); }
    assert.strictEqual((await req('GET', '/status'))[0], 401, 'no token');
    assert.strictEqual((await req('GET', '/status', 'wrong'))[0], 401, 'a wrong token');
    const udid = '00000000-0000-0000-0000-000000000000';
    const out = await req('POST', '/exec', 'secret-token', { op: 'install', udid, arg: '/etc/passwd' });
    assert.match(out[1], /under \/workspace/);
    fs.symlinkSync('/etc', path.join(ws, 'out'));
    assert.match((await req('POST', '/exec', 'secret-token', { op: 'install', udid, arg: '/workspace/out/passwd' }))[1], /leads out/);
    assert.match((await req('POST', '/exec', 'secret-token', { op: 'launch', udid, arg: 'a;b' }))[1], /bundle id/);
    assert.match((await req('POST', '/exec', 'secret-token', { op: 'openurl', udid, arg: 'not a url' }))[1], /not a URL/);
  } finally { p.kill(); fs.rmSync(tmp, { recursive: true, force: true }); }
});
