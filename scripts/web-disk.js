'use strict';
// How much disk the box takes: /workspace (and $HOME, unless it already lies inside /workspace),
// measured in the background by a gentle walker instead of `du`.
//
// `du` over the workspace once jammed the file sharing between the VM and the host (virtiofs /
// Docker Desktop): every file is a round trip to the host, and several du's at once queued
// thousands of them. This walker is built so that cannot happen:
//   - one walk at a time, one filesystem call at a time (never a burst, never two walks);
//   - after each batch of calls it sleeps WORK_RATIO times as long as the batch took, so it keeps
//     the file sharing busy at most ~1/(1+WORK_RATIO) of the time (a third) and slows down by itself when
//     the host answers slowly;
//   - the first walk waits START_DELAY after the server starts, then one every INTERVAL; the result
//     is kept in ~/.claude/box-disk.json, so a restart shows the last numbers at once.
// Sizes are allocated blocks (what the disk really holds); a hard-linked file counts once; other
// mounts under the walked roots are skipped.
//
//   start()          schedule the walks (web-serve.js)
//   state()          {used, at, took, files, scanning, progress, sofar, since}   for /metrics and /disk
//   sizeOf(dir)      bytes of a folder from the last walk (top levels only), or null
//   breakdown()      the largest folders of the last walk, for Settings > Storage
//   scan()           start a walk now (unless one is running)
const fs = require('fs');
const path = require('path');

const ROOT = process.env.WORKSPACE_DIR || '/workspace';
const HOME = process.env.HOME || '/home/node';
const FILE = process.env.WEB_DISK_FILE || path.join(HOME, '.claude', 'box-disk.json');
const START_DELAY = Number(process.env.WEB_DISK_START_DELAY_MS) || 3 * 60 * 1000;
const INTERVAL = Number(process.env.WEB_DISK_INTERVAL_MS) || 6 * 3600 * 1000;
const BATCH = 64;                   // filesystem calls between two pauses
const WORK_RATIO = Number(process.env.WEB_DISK_WORK_RATIO) || 2;   // pause = this many times the batch's time
const MIN_PAUSE = 5, MAX_PAUSE = 5000;
const KEEP_DEPTH = 2;               // folder sizes kept: /workspace/<a> and /workspace/<a>/<b>

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let last = null;                    // {used, at, took, files, sizes:{abs dir: bytes}, roots:[...]}
let running = null;                 // {files, startedAt}
let timer = null;

function load() {
  if (last) return last;
  try { last = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (_) { last = null; }
  return last;
}
function save(o) {
  last = o;
  try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE + '.tmp', JSON.stringify(o)); fs.renameSync(FILE + '.tmp', FILE); } catch (_) {}
}

// one walk over the roots; resolves with the result object
async function walk(roots) {
  const sizes = {}, seen = new Set();
  let ops = 0, batchT = Date.now(), files = 0;
  async function pace() {
    if (++ops % BATCH) return;
    const took = Date.now() - batchT;
    await sleep(Math.max(MIN_PAUSE, Math.min(MAX_PAUSE, took * WORK_RATIO)));
    batchT = Date.now();
  }
  let homeId = null, home = null;
  try { const h = fs.statSync(HOME); homeId = h.dev + ':' + h.ino; } catch (_) {}

  // the size of folder p; keeps the sizes of its subfolders at depth < KEEP_DEPTH below a root,
  // of $HOME and of $HOME's own subfolders
  async function dir(p, dev, depth) {
    let ents;
    try { ents = await fs.promises.readdir(p, { withFileTypes: true }); } catch (_) { return 0; }
    await pace();
    let total = 0;
    for (const e of ents) {
      const q = path.join(p, e.name);
      let st;
      try { st = await fs.promises.lstat(q); } catch (_) { continue; }
      await pace();
      if (st.dev !== dev) continue;                                   // another mount
      const bytes = (st.blocks || 0) * 512;
      if (running) running.bytes += bytes;                            // the running total, for progress
      if (st.isDirectory()) {
        if (!home && homeId && st.dev + ':' + st.ino === homeId) home = q;
        const sub = bytes + await dir(q, dev, depth + 1);
        if (depth < KEEP_DEPTH || q === home || p === home) sizes[q] = sub;
        total += sub;
      } else {
        files++; if (running) running.files = files;
        if (st.nlink > 1) { const id = st.dev + ':' + st.ino; if (seen.has(id)) { if (running) running.bytes -= bytes; continue; } seen.add(id); }
        total += bytes;
      }
    }
    return total;
  }

  let used = 0;
  const done = [];
  for (const r of roots) {
    if (r === HOME && home) continue;                                // already counted inside /workspace
    let st; try { st = fs.statSync(r); } catch (_) { continue; }
    if (r === HOME) home = HOME;
    const n = (st.blocks || 0) * 512 + await dir(r, st.dev, 0);
    sizes[r] = n; used += n; done.push(r);
  }
  return { used, files, sizes, roots: done, home };
}

function scan() {
  if (running) return false;
  running = { files: 0, bytes: 0, startedAt: Date.now() };
  const t0 = Date.now();
  const roots = [ROOT, HOME].filter((r, i, a) => a.indexOf(r) === i);
  walk(roots).then((o) => { save(Object.assign(o, { at: Date.now(), took: Date.now() - t0 })); },
    () => {}).then(() => { running = null; });
  return true;
}

function start() {
  load();
  if (timer) return;
  const due = last && last.at ? Math.max(START_DELAY, last.at + INTERVAL - Date.now()) : START_DELAY;
  const tick = () => { scan(); timer = setTimeout(tick, INTERVAL); timer.unref && timer.unref(); };
  timer = setTimeout(tick, due); timer.unref && timer.unref();
}

function state() {
  const o = load();
  return { used: o ? o.used : null, at: o ? o.at : null, took: o ? o.took : null, files: o ? o.files : null,
    scanning: !!running, progress: running ? running.files : 0, sofar: running ? running.bytes : 0,
    since: running ? running.startedAt : null };
}

function sizeOf(dir) {
  const o = load();
  const v = o && o.sizes ? o.sizes[path.resolve(String(dir || ''))] : undefined;
  return typeof v === 'number' ? v : null;
}

// the biggest folders: every kept top level of /workspace with its largest children, and $HOME
function breakdown(max) {
  const o = load();
  if (!o || !o.sizes) return Object.assign(state(), { items: [] });
  const items = [];
  for (const [k, v] of Object.entries(o.sizes)) {
    if (typeof v !== 'number') continue;
    if (o.roots && o.roots.includes(k)) continue;
    const rel = path.relative(ROOT, k);
    const top = !rel.startsWith('..') && !rel.includes(path.sep);
    items.push({ path: k, size: v, top: top || k === o.home, home: k === o.home });
  }
  items.sort((a, b) => b.size - a.size);
  return Object.assign(state(), { root: ROOT, home: o.home, items: items.slice(0, max || 200) });
}

module.exports = { start, state, sizeOf, breakdown, scan, walk, FILE };
