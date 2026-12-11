'use strict';
// Files > Zip (scripts/web-workspace.js zip()): an archive of one or several entries of a folder
// lands next to them, never over an existing file, with the folder's contents inside.
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const has = (c) => { try { execFileSync('sh', ['-c', 'command -v ' + c], { stdio: 'ignore' }); return true; } catch (_) { return false; } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-zip-'));
process.env.WORKSPACE_DIR = tmp;
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const ws = require('../scripts/web-workspace.js');
const names = (zip) => execFileSync('python3', ['-c', 'import sys,zipfile; print("\\n".join(sorted(zipfile.ZipFile(sys.argv[1]).namelist())))', zip], { encoding: 'utf8' }).trim().split('\n');

test('zip: one folder -> <name>.zip next to it, a second time -> "<name> copy.zip"; several -> Archive.zip', { skip: !has('python3') && 'no python3' }, async () => {
  fs.mkdirSync(path.join(tmp, 'docs/report/img'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'docs/report/a.md'), '# hi');
  fs.writeFileSync(path.join(tmp, 'docs/report/img/p.png'), 'png');
  fs.writeFileSync(path.join(tmp, 'docs/-notes.txt'), 'n');

  const r = await ws.zip(['docs/report']);
  assert.strictEqual(r.rel, 'docs/report.zip');
  assert.deepStrictEqual(names(r.path).filter((n) => !n.endsWith('/')), ['report/a.md', 'report/img/p.png']);
  const r2 = await ws.zip(['docs/report']);
  assert.strictEqual(r2.rel, 'docs/report copy.zip', 'never over an existing archive');

  const r3 = await ws.zip(['docs/report', 'docs/-notes.txt']);
  assert.strictEqual(r3.rel, 'docs/Archive.zip');
  assert.ok(names(r3.path).includes('-notes.txt'), 'a name starting with "-" is a file, not an option');
  assert.ok(!fs.readdirSync(path.join(tmp, 'docs')).some((n) => n.endsWith('.part')), 'no part file left');

  await assert.rejects(ws.zip(['docs/report', 'docs/report/a.md']), /one folder at a time/);
  await assert.rejects(ws.zip(['../etc']), /./);
});
