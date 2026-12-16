'use strict';
// env_check (scripts/env-check.js, a cb-mcp tool): what an env file sets, its secrets never shown.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'env-check-'));
process.env.WEB_VAULT_WRITTEN = path.join(home, 'written.json');
const { envCheck, urlPlace } = require('../scripts/env-check.js');

test('names, places and switches shown; secrets hidden', () => {
  const f = path.join(home, '.env');
  fs.writeFileSync(f, [
    '# comment', 'TYPEORM_HOST=db.internal', 'TYPEORM_PORT="5432"', 'TYPEORM_PASSWORD=hunter2', 'TYPEORM_USERNAME=admin',
    'TYPEORM_DATABASE=app', 'REDIS_HOST=127.0.0.1', 'RMQ_URL=amqp://user:pa55@rmq.local:5672/vhost?x=1',
    'API_TOKEN=abc', 'export NODE_ENV=test', 'FEATURE_ON=true', 'SECRET_ENABLED=true', 'EMPTY=', 'REDIS_HOST_KEY=zzz',
    'WEIRD_HOST=a b;c$(x)',
  ].join('\n'));
  const out = envCheck(f);
  assert.match(out, /sets 14 variables/);
  for (const ok of ['TYPEORM_HOST: db.internal', 'TYPEORM_PORT: 5432', 'TYPEORM_DATABASE: app', 'REDIS_HOST: 127.0.0.1',
    'RMQ_URL: amqp://rmq.local:5672 (', 'NODE_ENV: test', 'FEATURE_ON: true', 'EMPTY: (empty)', 'TYPEORM_USERNAME: set (hidden)',
    'TYPEORM_PASSWORD: set (hidden)', 'API_TOKEN: set (hidden)', 'SECRET_ENABLED: set (hidden)', 'REDIS_HOST_KEY: set (hidden)',
    'WEIRD_HOST: set (hidden)']) assert.ok(out.includes(ok), ok + '\n' + out);
  for (const bad of ['hunter2', 'admin', 'pa55', 'user:', 'vhost', 'abc', 'zzz']) assert.ok(!out.includes(bad), bad);
});

test('urlPlace keeps scheme, host and port only', () => {
  assert.strictEqual(urlPlace('postgres://u:p@h:5432/db'), 'postgres://h:5432');
  assert.strictEqual(urlPlace('https://hooks.example.com/services/T0/B0/xyz'), 'https://hooks.example.com');
  assert.strictEqual(urlPlace('redis://[::1]:6379'), 'redis://[::1]:6379');
  assert.strictEqual(urlPlace('not a url'), '');
});

test('refused: Vault-written files, Vault run folders, keys, non-env files', () => {
  const w = path.join(home, 'billing.env');
  fs.writeFileSync(w, 'X_HOST=h\n');
  fs.writeFileSync(process.env.WEB_VAULT_WRITTEN, JSON.stringify([{ path: w }]));
  assert.throws(() => envCheck(w), /the Vault wrote this file/);
  const rd = path.join(home, 'cb-vault-run-abc'); fs.mkdirSync(rd); fs.writeFileSync(path.join(rd, 'e'), 'X_HOST=h\n');
  assert.throws(() => envCheck(path.join(rd, 'e')), /the Vault wrote/);
  fs.writeFileSync(path.join(home, 'k.pem'), '-----BEGIN RSA PRIVATE KEY-----\nA=B\n');
  assert.throws(() => envCheck(path.join(home, 'k.pem')), /key file/);
  fs.writeFileSync(path.join(home, 'notes.txt'), 'hello\n');
  assert.throws(() => envCheck(path.join(home, 'notes.txt')), /not an env file/);
  assert.throws(() => envCheck(path.join(home, 'missing')), /file not found/);
  assert.throws(() => envCheck(''), /path is required/);
});
