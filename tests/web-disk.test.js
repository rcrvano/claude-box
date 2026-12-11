'use strict';
// web-disk.js: the box's disk usage from a gentle background walk. The total counts every file once
// (a hard link once, $HOME inside the workspace once), keeps the sizes of the top two workspace
// levels and of $HOME, saves the result so a restart shows it at once, and never runs two walks.
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbdisk-'));
const root = path.join(tmp, 'ws');
const home = path.join(root, 'box', 'home');          // $HOME inside the workspace, as in the box
const file = path.join(tmp, 'disk.json');
process.env.WORKSPACE_DIR = root;
process.env.HOME = home;
process.env.WEB_DISK_FILE = file;
process.env.WEB_DISK_WORK_RATIO = '0.01';               // keep the test fast
const disk = require('../scripts/web-disk.js');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const blocks = (p) => fs.lstatSync(p).blocks * 512;
function put(rel, kb) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(kb * 1024, 1));
  return p;
}

test('measures the workspace once, with folder sizes, $HOME and hard links counted once', async () => {
  const big = put('tasks/one/repo/a.bin', 256);
  put('tasks/one/repo/deep/x/y/b.bin', 64);
  put('tasks/two/c.bin', 32);
  put('repos/lib/d.bin', 16);
  put('box/home/.claude/projects/t.jsonl', 8);
  fs.linkSync(big, path.join(root, 'tasks/two/a-link.bin'));       // same file, counted once

  assert.strictEqual(disk.state().used, null, 'nothing measured yet');
  assert.strictEqual(disk.scan(), true);
  assert.strictEqual(disk.scan(), false, 'never two walks at once');
  for (let i = 0; i < 200 && disk.state().scanning; i++) await new Promise((r) => setTimeout(r, 20));
  const st = disk.state();
  assert.strictEqual(st.scanning, false);

  // the expected total: every file and folder once (a du -s with hard links counted once)
  let want = 0; const seen = new Set();
  (function walk(p) {
    const s = fs.lstatSync(p);
    if (s.isFile() && s.nlink > 1) { if (seen.has(s.ino)) return; seen.add(s.ino); }
    want += s.blocks * 512;
    if (s.isDirectory()) for (const e of fs.readdirSync(p)) walk(path.join(p, e));
  })(root);
  assert.strictEqual(st.used, want, '$HOME is inside the workspace: not counted twice');
  assert.ok(st.files >= 6);

  const tasks = disk.sizeOf(path.join(root, 'tasks'));
  const one = disk.sizeOf(path.join(root, 'tasks', 'one'));
  assert.ok(one >= blocks(big), 'a level-2 folder is kept');
  assert.ok(tasks > one, 'level 1 holds level 2');
  assert.strictEqual(disk.sizeOf(path.join(root, 'tasks', 'one', 'repo')), null, 'deeper folders are not kept');
  assert.ok(disk.sizeOf(path.join(home, '.claude')) > 0, "$HOME's own folders are kept");

  const b = disk.breakdown();
  assert.strictEqual(b.home, home);
  assert.deepStrictEqual(b.items.filter((x) => x.top).map((x) => path.basename(x.path)).sort(), ['box', 'home', 'repos', 'tasks']);
  for (let i = 1; i < b.items.length; i++) assert.ok(b.items[i - 1].size >= b.items[i].size, 'largest first');

  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(saved.used, want, 'the result is saved for the next start');
});
