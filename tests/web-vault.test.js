'use strict';
// web-vault.js: the owner's keys, encrypted with a vault password; sessions see only the catalog,
// ask for a key, and get it WRITTEN to a file after the owner allows it — never returned.
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-vault-')));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(path.join(ws, 'proj'), { recursive: true });
process.env.WEB_VAULT_FILE = path.join(tmp, 'vault.json');
process.env.WEB_VAULT_LOG = path.join(tmp, 'vault-log.json');
process.env.WEB_VAULT_ROOTS = ws;
process.env.WEB_VAULT_WAIT_MS = '3000';
process.env.WEB_VAULT_WRITTEN = path.join(tmp, 'written.json');
const vault = require('../scripts/web-vault.js');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ENV = 'DB_URL=postgres://u:s3cr3t-db@db/dev\nRPC=https://rpc.example\n';
const TOKEN = 'ghp_TOKENVALUE123';
// wait until the request shows up as pending, then answer it
async function answer(how) {
  for (let i = 0; i < 100; i++) {
    const r = vault.state().requests[0];
    if (r) { vault.decide(r.id, how); return r; }
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error('no request came');
}

test('set up, lock, unlock: a wrong password fails, the file holds no value', () => {
  assert.throws(() => vault.setup({ password: 'short' }), /8 characters/);
  vault.setup({ password: 'vault-pass-1' });
  vault.put({ name: 'proj dev env', kind: 'env', project: 'proj · dev', target: 'proj/.env', description: 'env for the proj tests', value: ENV, runOnly: false });
  vault.put({ name: 'gh token', kind: 'token', envName: 'GH_TOKEN', target: 'proj/.env.local', value: TOKEN, runOnly: false });
  const disk = fs.readFileSync(process.env.WEB_VAULT_FILE, 'utf8');
  assert.ok(!disk.includes('s3cr3t-db') && !disk.includes(TOKEN), 'values are encrypted on disk');
  assert.strictEqual(fs.statSync(process.env.WEB_VAULT_FILE).mode & 0o777, 0o600);
  vault.lock();
  assert.throws(() => vault.reveal(vault.state().items[0].id), /locked/);
  assert.throws(() => vault.unlock({ password: 'nope-nope' }), /wrong password/);
  vault.unlock({ password: 'vault-pass-1' });
  assert.strictEqual(vault.reveal(vault.state().items[0].id).value, ENV);
});

test('the catalog names keys and never carries a value', () => {
  const c = vault.catalog();
  assert.deepStrictEqual(c.keys.map((k) => k.name), ['proj dev env', 'gh token']);
  assert.ok(!JSON.stringify(c).includes('s3cr3t') && !JSON.stringify(c).includes(TOKEN));
  assert.strictEqual(c.keys[0].defaultPath, 'proj/.env');
});

test('allow once: the server writes the file (600); the answer names the path, not the value', async () => {
  const p = vault.request({ session: 's1', name: 'proj dev env', reason: 'run tests', cwd: ws });
  const r = await answer('once');
  assert.strictEqual(r.path, path.join(ws, 'proj/.env'));
  const out = await p;
  assert.strictEqual(out.written, path.join(ws, 'proj/.env'));
  assert.ok(!JSON.stringify(out).includes('s3cr3t'), 'no value in the answer');
  assert.strictEqual(fs.readFileSync(out.written, 'utf8'), ENV);
  assert.strictEqual(fs.statSync(out.written).mode & 0o777, 0o600);
  // once: the next request asks again
  const p2 = vault.request({ session: 's1', name: 'proj dev env', reason: 'again', cwd: ws });
  await answer('deny');
  const d = await p2;
  assert.strictEqual(d.decision, 'deny');
  assert.match(d.error, /denied/);
});

test('allow for this session: a token becomes NAME=value in an env file, the next request needs no answer', async () => {
  fs.writeFileSync(path.join(ws, 'proj/.env.local'), 'A=1\nGH_TOKEN=old\n');
  const p = vault.request({ session: 's2', name: 'GH TOKEN', reason: 'gh api', cwd: ws });
  await answer('session');
  await p;
  assert.strictEqual(fs.readFileSync(path.join(ws, 'proj/.env.local'), 'utf8'), 'A=1\nGH_TOKEN=' + TOKEN + '\n');
  const again = await vault.request({ session: 's2', name: 'gh token', reason: 'again', path: 'other.env', cwd: ws });
  assert.match(again.decision, /session/);
  assert.strictEqual(vault.state().requests.length, 0, 'nobody was asked');
  // another session still has to ask; revoking ends the grant
  vault.revoke('s2');
  const p3 = vault.request({ session: 's2', name: 'gh token', reason: 'after revoke', path: 'other.env', cwd: ws });
  await answer('deny'); await p3;
});

test('paths: only under the allowed roots, no symlink out; unknown keys and silence fail cleanly', async () => {
  await assert.rejects(vault.request({ session: 's3', name: 'proj dev env', path: '/etc/passwd', cwd: ws }), /must be under/);
  fs.symlinkSync('/etc', path.join(ws, 'out'));
  await assert.rejects(vault.request({ session: 's3', name: 'proj dev env', path: 'out/x.env', cwd: ws }), /leads out/);
  await assert.rejects(vault.request({ session: 's3', name: 'nope', cwd: ws }), /no key named/);
  await assert.rejects(vault.request({ name: 'proj dev env', cwd: ws }), /no session/);
  const t = await vault.request({ session: 's3', name: 'proj dev env', reason: 'nobody answers', cwd: ws });
  assert.strictEqual(t.decision, 'timeout');
  assert.ok(vault.log().some((e) => e.decision === 'timeout'), 'decisions are logged');
});

test('every written path is recorded for cb-guard; a run-only key is never written', async () => {
  const w = JSON.parse(fs.readFileSync(process.env.WEB_VAULT_WRITTEN, 'utf8')).map((x) => x.path);
  assert.ok(w.includes(path.join(ws, 'proj', '.env')), 'the env file the Vault wrote is recorded');
  const k = vault.put({ name: 'prod db', kind: 'env', description: 'prod', value: 'PGPASSWORD=Pr0d-Secret-Value\n' });
  assert.strictEqual(k.runOnly, true, 'a new key is run only by default');
  await assert.rejects(vault.request({ session: 's9', name: 'prod db', path: 'x.env', cwd: ws }), /run only/);
  assert.strictEqual(vault.catalog().keys.find((x) => x.name === 'prod db').runOnly, true, 'sessions see it is run only');
});

test('vault_run: the owner allows the exact command, the keys are in its env and masked in the output', async () => {
  vault.put({ name: 'api token', kind: 'token', envName: 'API_TOKEN', value: 'tok-ABCDEF-123456' });
  vault.put({ name: 'kube', kind: 'file', envName: 'KUBECONFIG', value: 'apiVersion: v1\nclient-key-data: S3CR3TKEYDATA0123456789\n' });
  const cmd = 'echo "db=$PGPASSWORD tok=$API_TOKEN"; printf %s "$API_TOKEN" | base64; cat "$KUBECONFIG"; echo "file=$KUBECONFIG"; exit 3';
  const p = vault.run({ session: 'r1', keys: ['prod db', 'api token', 'kube'], command: cmd, cwd: ws, reason: 'check' });
  const rq = await answer('once');
  assert.strictEqual(rq.type, 'run'); assert.strictEqual(rq.command, cmd); assert.deepStrictEqual(rq.keys, ['prod db', 'api token', 'kube']);
  const r = await p;
  assert.strictEqual(r.exit, 3);
  assert.ok(!/Pr0d-Secret-Value|tok-ABCDEF-123456|S3CR3TKEYDATA/.test(r.output), 'no value in the output: ' + r.output);
  assert.ok(!r.output.includes(Buffer.from('tok-ABCDEF-123456').toString('base64').replace(/=+$/, '')), 'nor its base64');
  assert.match(r.output, /db=\[vault:PGPASSWORD\] tok=\[vault:API_TOKEN\]/);
  const f = /file=(\S+)/.exec(r.output)[1];
  assert.ok(!fs.existsSync(f), 'the file key\'s temp file is gone after the run');
  assert.ok(/cb-vault-run-/.test(f));
  // "this command for the session": the same command runs again without asking, another one asks
  const p2 = vault.run({ session: 'r1', keys: ['api token'], command: 'echo ok', cwd: ws });
  await answer('session');
  assert.strictEqual((await p2).output.trim(), 'ok');
  assert.strictEqual((await vault.run({ session: 'r1', keys: ['api token'], command: 'echo ok', cwd: ws })).decision, 'session (granted before)');
  const p3 = vault.run({ session: 'r1', keys: ['api token'], command: 'echo other', cwd: ws });
  await answer('deny');
  assert.match((await p3).error, /denied/);
  await assert.rejects(vault.run({ session: 'r1', keys: ['api token'], command: 'true', cwd: '/etc' }), /must exist under/);
  assert.match(vault.log()[0].decision, /deny/);
});

test('parseEnv and mask', () => {
  assert.deepStrictEqual(vault.parseEnv('export A=1\nB="x y" # c\nC=\'q\'\n# no\nD=plain # note\n'), { A: '1', B: 'x y', C: 'q', D: 'plain' });
  assert.strictEqual(vault.mask('a sec%2Fret b', [['K', 'sec/ret']]), 'a [vault:K] b');
});
