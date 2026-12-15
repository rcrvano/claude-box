'use strict';
// cb-guard.js: secret files (what the Vault wrote, env files, keys) never get read into a session.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-guard-')));
const vaultFile = path.join(tmp, 'billing.env');
fs.writeFileSync(vaultFile, 'X=1\n');
fs.mkdirSync(path.join(tmp, 'src'));
process.env.WEB_VAULT_WRITTEN = path.join(tmp, 'written.json');
fs.writeFileSync(process.env.WEB_VAULT_WRITTEN, JSON.stringify([{ path: vaultFile, key: 'billing' }]));
const g = require('../scripts/cb-guard.js');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const bash = (command) => g.decide({ tool_name: 'Bash', tool_input: { command }, cwd: '/w' });
const tool = (tool_name, tool_input, cwd) => g.decide({ tool_name, tool_input, cwd: cwd || '/w' });

test('files: Read / Edit / Grep of a Vault file or a secrets file are denied, ordinary files are not', () => {
  assert.match(tool('Read', { file_path: vaultFile }), /written by the Vault/);
  assert.match(tool('Read', { file_path: 'api/.env' }), /looks like a secrets file/);
  assert.match(tool('Edit', { file_path: '/w/.env.local' }), /secrets/);
  assert.match(tool('Read', { file_path: '/home/u/.kube/config' }), /secrets/);
  assert.match(tool('Read', { file_path: '/w/certs/server.key' }), /secrets/);
  assert.strictEqual(tool('Read', { file_path: '/w/.env.example' }), '');
  assert.strictEqual(tool('Read', { file_path: '/w/src/app.ts' }), '');
  assert.strictEqual(tool('Read', { file_path: '/home/u/.ssh/id_ed25519.pub' }), '');
  assert.strictEqual(tool('Write', { file_path: '/w/.env', content: 'A=1' }), '', 'writing one is fine');
  assert.match(tool('Grep', { pattern: 'X', path: tmp }), /holds .*billing\.env/, 'a folder with a Vault file');
  assert.strictEqual(tool('Grep', { pattern: 'X', path: path.join(tmp, 'src') }), '');
  assert.match(tool('Grep', { pattern: 'X', glob: '*.env' }), /targets secrets/);
  assert.match(tool('Read', { file_path: '/tmp/cb-vault-run-abc123/kube' }), /run folder/);
});

test('bash: printing or copying a secret file is denied; using it without reading is not', () => {
  for (const c of ['cat ' + vaultFile, 'cat billing.env', 'grep TOKEN api/.env', 'cat .env | grep DB', 'head -3 < .env',
    'source ' + vaultFile + ' && env', 'source .env && echo $DB_URL', 'cp .env /tmp/x', 'cat ~/.kube/config',
    'python3 -c "print(open(\'' + vaultFile + '\').read())"', 'base64 id_rsa', 'git diff .env'])
    assert.ok(bash(c), 'should deny: ' + c);
  for (const c of ['set -a; . ' + vaultFile + '; set +a; pnpm test', 'cp .env.example .env', 'echo hi | tee .env', 'ls -la /tmp',
    'pnpm test', 'rm ' + vaultFile, 'git status', 'cat README.md', 'DOTENV_CONFIG_PATH=' + vaultFile + ' pnpm test', 'cat id_ed25519.pub'])
    assert.strictEqual(bash(c), '', 'should allow: ' + c);
});

test('as a command hook: JSON in, a PreToolUse deny out (nothing for an allowed call)', () => {
  const run = (input) => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'cb-guard.js')],
    { input: JSON.stringify(input), env: process.env }).toString();
  const out = JSON.parse(run({ tool_name: 'Bash', tool_input: { command: 'cat ' + vaultFile }, cwd: tmp }));
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /vault_run/);
  assert.deepStrictEqual(JSON.parse(run({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: tmp })), {});
  assert.deepStrictEqual(JSON.parse(run('garbage')), {});
});

test('wired in: managed settings for console sessions, the SDK hook for chats', () => {
  const root = path.join(__dirname, '..');
  const m = JSON.parse(fs.readFileSync(path.join(root, 'claude-defaults', 'managed-settings.json'), 'utf8'));
  const h = m.hooks.PreToolUse[0];
  assert.match(h.matcher, /Read/); assert.match(h.matcher, /Bash/); assert.match(h.matcher, /Grep/);
  assert.match(h.hooks[0].command, /\/usr\/local\/lib\/claude-web\/cb-guard\.js$/);
  assert.ok(m.permissions.deny.includes('Read(**/*.env)'));
  const df = path.join(root, 'Dockerfile');   // not mounted in the Linux test run
  if (fs.existsSync(df)) assert.match(fs.readFileSync(df, 'utf8'), /managed-settings\.json \/etc\/claude-code\/managed-settings\.json/);
  assert.match(fs.readFileSync(path.join(root, 'scripts', 'web-chat.js'), 'utf8'), /guardHook\(input\)/);
});
