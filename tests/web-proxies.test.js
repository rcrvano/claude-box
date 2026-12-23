'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const dir = process.env.WEB_MODELS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'box-proxies-'));
delete process.env.ANTHROPIC_BASE_URL;
delete process.env.ANTHROPIC_AUTH_TOKEN;
const proxies = require('../scripts/web-proxies');
const models = require('../scripts/web-models');
const transport = require('../scripts/clodex-proxy-tunnel');
const profile = { name: 'Example', type: 'https', host: 'proxy.example.com', port: 443, username: 'example', password: 'secret-fixture' };
test.after(() => { proxies.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('a missing profile remains repairable without switching to the box route', () => {
  fs.writeFileSync(path.join(dir, 'web-proxies.json'), JSON.stringify({ profiles: [], routes: { claude: 'missing' } }));
  assert.equal(models.list(true).default, models.DEFAULT_REF);
  assert.throws(() => models.envFor(models.resolve(''), {}), /proxy not found/i);
  models.assignRoute('claude', 'box');
  assert.equal(models.resolve('').route, 'box');
});

test('editing a name keeps the password private and does not transfer it to another host', () => {
  const id = proxies.save(profile);
  const row = proxies.list().profiles.find(p => p.id === id);
  assert.equal(row.hasPassword, true);
  assert.ok(!JSON.stringify(proxies.list()).includes(profile.password));
  assert.equal(fs.statSync(path.join(dir, 'web-proxies.json')).mode & 0o777, 0o600);
  proxies.save({ ...row, name: 'Renamed' });
  assert.equal(proxies.list().profiles[0].hasPassword, true);
  assert.throws(() => proxies.save({ ...row, host: 'another.example.com' }), /password/i);
  proxies.remove(id);
});

test('explicit direct clears inherited proxies; provider inheritance survives model switches', async () => {
  const id = proxies.save(profile);
  proxies.assign('claude', id);
  await proxies.prepare();
  const ref = 'claude/claude-sonnet-5-5';
  const sel = models.resolve(ref);
  const env = models.envFor(sel, { NO_PROXY: '*' });
  assert.ok(env.HTTPS_PROXY.startsWith('http://127.0.0.1:'));
  assert.ok(!JSON.stringify(env).includes(profile.password));
  assert.notEqual(env.NO_PROXY, '*');
  assert.throws(() => proxies.remove(id), /assigned/);
  proxies.assign(ref, 'direct');
  const next = models.resolve(ref);
  assert.notEqual(next.route, sel.route);
  const direct = models.envFor(next, { HTTPS_PROXY: 'old', http_proxy: 'old', ALL_PROXY: 'old' });
  assert.equal(direct.HTTPS_PROXY, undefined);
  assert.equal(direct.http_proxy, undefined);
  assert.equal(direct.ALL_PROXY, undefined);
  const base = { ALL_PROXY: 'old', Http_Proxy: 'old', PATH: '/bin' };
  const merged = Object.assign({}, base, models.backgroundEnv(next, base));
  assert.equal(merged.ALL_PROXY, undefined);
  assert.equal(merged.Http_Proxy, undefined);
  assert.equal(merged.PATH, '/bin');
  proxies.assign(ref, 'inherit');
  assert.equal(models.resolve(ref).route, id);
  proxies.assign('claude', 'box');
  await proxies.prepare();
  proxies.assign('claude', id);
  await proxies.prepare();
  assert.equal(models.sameRoute(sel, models.resolve(ref)), false, 'the previous listener was retired');
  proxies.assign('claude', 'box');
  proxies.remove(id);
  await proxies.prepare();
});

test('a console keeps its previous binding until the console exits', { skip: process.platform !== 'linux' }, async () => {
  const id = proxies.save(profile);
  proxies.assign('claude', id);
  await proxies.prepare();
  const sel = models.resolve('');
  const marker = path.join(dir, 'model-consoles', sel.binding + '.' + process.pid);
  models.writeConsoleEnv();
  fs.writeFileSync(marker, '');
  proxies.assign('claude', 'direct');
  await proxies.prepare();
  assert.equal(proxies.consoleActive(sel.binding), true);
  fs.unlinkSync(marker);
  assert.equal(proxies.consoleActive(sel.binding), false);
  proxies.assign('claude', 'box');
  proxies.remove(id);
});

test('a self-signed proxy certificate can be pinned in one click', { skip: require('child_process').spawnSync('openssl', ['version']).status !== 0 }, async t => {
  const { execFileSync } = require('child_process');
  const tls = require('tls');
  const tmp = path.join(dir, 'tls-fixture');
  fs.mkdirSync(tmp, { recursive: true });
  const cfg = path.join(tmp, 'openssl.cnf');
  fs.writeFileSync(cfg, ['[req]', 'distinguished_name = dn', '[dn]', 'CN = proxy.example.com', '[ext]', 'subjectAltName = IP:127.0.0.1', ''].join('\n'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30',
    '-config', cfg, '-extensions', 'ext', '-keyout', path.join(tmp, 'key.pem'), '-out', path.join(tmp, 'crt.pem')]);
  const srv = tls.createServer({ key: fs.readFileSync(path.join(tmp, 'key.pem')), cert: fs.readFileSync(path.join(tmp, 'crt.pem')) }, s => {
    let buf = '';
    s.on('data', d => { buf += d; if (buf.includes('\r\n\r\n') && !s.honored) { s.honored = true; s.write('HTTP/1.1 200 Connection established\r\n\r\n'); setTimeout(() => s.destroy(), 400); } });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const id = proxies.save({ name: 'SelfSigned', type: 'https', host: '127.0.0.1', port: srv.address().port });
  t.after(() => proxies.remove(id));
  const verdict = await proxies.check(id);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.needsCert, true);
  assert.match(verdict.fingerprint, /^[0-9a-f:]{40,}$/i);
  await assert.rejects(transport.connect({ type: 'https', host: '127.0.0.1', port: srv.address().port }, 'example.com', 443), /self-signed/i);
  await proxies.trust(id);
  const row = proxies.list().profiles.find(p => p.id === id);
  assert.equal(row.hasCertificate, true);
  assert.ok(!JSON.stringify(proxies.list()).includes('PRIVATE KEY'));
  const socket = await transport.connect({ type: 'https', host: '127.0.0.1', port: srv.address().port,
    certificate: fs.readFileSync(path.join(tmp, 'crt.pem'), 'utf8') }, 'example.com', 443);
  socket.destroy();
});

test('testing a draft uses the stored password when the field is blank', async t => {
  const srv = http.createServer();
  let sawAuth = false;
  srv.on('connect', (req, socket) => { sawAuth = !!req.headers['proxy-authorization']; socket.end('HTTP/1.1 407 Authentication Required\r\n\r\n'); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const id = proxies.save({ name: 'Draft407', type: 'http', host: '127.0.0.1', port: srv.address().port, username: 'user', password: 'stored-secret' });
  t.after(() => proxies.remove(id));
  const verdict = await proxies.testDraft({ id, type: 'http', host: '127.0.0.1', port: srv.address().port, username: 'user', password: '' });
  assert.equal(verdict.ok, false);
  assert.match(verdict.error, /authentication/i);
  assert.equal(sawAuth, true, 'the stored password was used for the blank field');
  await assert.rejects(proxies.testDraft({ type: 'http', host: '127.0.0.1' }), /host and port/);
});

test('a refused CONNECT does not fall back to the destination', async t => {
  const srv = http.createServer();
  srv.on('connect', (_, socket) => socket.end('HTTP/1.1 407 Authentication Required\r\n\r\n'));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  await assert.rejects(transport.connect({ type: 'http', host: '127.0.0.1', port: srv.address().port }, 'example.com', 443), /407/);
});

test('an untrusted certificate cannot silently disable verification', () => {
  assert.throws(() => proxies.save({ ...profile, certificate: 'invalid' }), /certificate/i);
  assert.throws(() => proxies.save({ ...profile, host: 'user:password@example.com' }), /host/i);
});
