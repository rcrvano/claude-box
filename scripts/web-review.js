'use strict';
// PR review (web-review.js): automatic reviews of other people's pull requests in the repos the
// owner picks. Served at /review by web-sidecar.js; its own item in the launcher's menu.
//
// - The watcher is code, not a model: every N minutes (in the owner's hours) it lists the open PRs
//   of each repo with gh and compares their head commits with what was reviewed. Nothing changed:
//   nothing runs and nothing is spent.
// - A new PR, or new commits in one, waits until the author has been quiet for QUIET_MIN, then gets
//   a NEW chat session (web-chat.js apiNew) in its own clone with the PR checked out
//   (/workspace/pr-review/<owner>-<repo>-<n>). The session runs the pr-review or code-review skill
//   and writes .review/result.json; it never posts. A re-review after new commits gets the earlier
//   findings and the commit it saw, and looks at what changed since.
// - What reaches GitHub is decided here, by the mode: "watch" posts nothing (the owner can post a
//   review by hand from the page), "comment" posts the critical/high findings as a COMMENT review,
//   "approve" also approves when nothing blocks, CI is green and the diff does not touch migrations,
//   infra or secrets. Never twice the same finding, never to a PR that moved past the reviewed
//   commit, never the owner's own PRs. Nothing is ever merged or pushed.
// - PRs open when a repo is added are a baseline: reviewed only when they get new commits, or
//   when the owner presses Review.
// - Review sessions stay out of the sidebar and the Inbox (decorate()); the page shows them.
//
// Files: ~/.claude/web-review.json {settings, prs: {"owner/repo#n": {...}}, repoSeen: {...}}.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const HOME = process.env.HOME || '/home/node';
const FILE = process.env.WEB_REVIEW_FILE || path.join(HOME, '.claude', 'web-review.json');
const WORKSPACE = process.env.WORKSPACE_DIR || '/workspace';
const ROOT = process.env.WEB_REVIEW_DIR || path.join(WORKSPACE, 'pr-review');
const REPOS_DIR = process.env.WEB_REVIEW_REPOS || path.join(WORKSPACE, 'repos');
const ENABLED = process.env.WEB_REVIEW !== '0';
const TICK_MS = 20000;
const MAX_PARALLEL = 3, MAX_PER_DAY = 40, QUIET_MIN = 10, MAX_REVIEW_MIN = 90, MAX_AGE_DAYS = 14, KEEP_CLOSED_DAYS = 3;
const EVERY = [5, 10, 15, 20, 30, 60];
const SKILLS = ['pr-review', 'code-review'];
const LEVELS = ['low', 'medium', 'high', 'xhigh'];
const MODES = ['watch', 'comment', 'approve'];
const BLOCKING = ['critical', 'high'];
// a diff touching any of these is never approved automatically
const SENSITIVE = /(^|\/)(migrations?|migrate|db\/schema[^/]*|terraform|helm|charts|k8s|kubernetes|deploy(ment)?s?|infra(structure)?|\.github\/workflows)(\/|$)|(^|\/)(Dockerfile[^/]*|docker-compose[^/]*)$|(^|\/)\.env|secret|credential|\.(pem|key|p12|pfx)$/i;
const DEFAULTS = { enabled: false, repos: [], skill: 'pr-review', level: 'high', every: 15, from: '09:00', to: '20:00', weekdays: true, model: '', mode: 'watch' };

function log(...a) { console.error('[pr-review]', ...a); }
const clip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…' : s; };
const firstLine = (e) => String((e && e.message) || e || 'failed').split('\n')[0];

let deps = null;            // {apiNew, apiStatus, stop, slotAt}
let now = () => Date.now();
// every external command goes through run(): tests replace it
let run = (cmd, args, o) => new Promise((res, rej) => {
  o = o || {};
  const env = Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' });
  if (o.input != null) {
    const p = spawn(cmd, args, { cwd: o.cwd, env });
    let out = '', err = '';
    const t = setTimeout(() => p.kill('SIGKILL'), o.timeout || 60000);
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { clearTimeout(t); rej(e); });
    p.on('close', (c) => { clearTimeout(t); if (c === 0) res(out); else rej(new Error(err.trim() || cmd + ' failed')); });
    p.stdin.end(o.input);
    return;
  }
  execFile(cmd, args, { cwd: o.cwd, env, timeout: o.timeout || 60000, maxBuffer: 32 << 20 }, (e, out, err) => {
    if (e) rej(new Error(String(err || '').trim() || e.message)); else res(out);
  });
});
let state = { settings: Object.assign({}, DEFAULTS), prs: {}, repoSeen: {}, day: {}, skipped: [], errors: [], lastScan: 0, lastSlot: '', me: '' };
let timer = null, ticking = null;

function load() {
  let o = {};
  try { o = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (_) {}
  state = {
    settings: Object.assign({}, DEFAULTS, o.settings || {}), prs: o.prs && typeof o.prs === 'object' ? o.prs : {},
    repoSeen: o.repoSeen || {}, day: o.day || {}, skipped: o.skipped || [], errors: o.errors || [],
    lastScan: o.lastScan || 0, lastSlot: o.lastSlot || '', me: o.me || '',
  };
}
function save() {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state)); fs.renameSync(tmp, FILE);
}

// ---------- pure helpers ----------
const keyOf = (repo, n) => repo + '#' + n;
const fingerprint = (f) => crypto.createHash('sha1')
  .update(String(f.file || '') + '\n' + String(f.title || '').toLowerCase().trim()).digest('hex').slice(0, 12);
const isBot = (a) => !!a && (a.is_bot || /^app\//.test(a.login || '') || /\[bot\]$/.test(a.login || ''));
function parseRemote(url) {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(url || '').trim());
  return m ? m[1] + '/' + m[2] : '';
}
const today = (ms) => new Date(ms).toISOString().slice(0, 10);
const hmOk = (s) => /^\d{1,2}:\d{2}$/.test(String(s || '').trim());

function cleanSettings(o, prev) {
  o = o || {}; prev = prev || DEFAULTS;
  const repos = (Array.isArray(o.repos) ? o.repos : prev.repos).map((r) => String(r).trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, ''))
    .filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r));
  const s = {
    enabled: o.enabled != null ? !!o.enabled : !!prev.enabled,
    repos: [...new Set(repos)].slice(0, 30),
    skill: SKILLS.includes(o.skill) ? o.skill : prev.skill,
    level: LEVELS.includes(o.level) ? o.level : prev.level,
    every: EVERY.includes(+o.every) ? +o.every : prev.every,
    from: o.from != null ? (hmOk(o.from) ? String(o.from).trim() : '') : prev.from,
    to: o.to != null ? (hmOk(o.to) ? String(o.to).trim() : '') : prev.to,
    weekdays: o.weekdays != null ? !!o.weekdays : !!prev.weekdays,
    model: o.model != null ? String(o.model).slice(0, 120) : prev.model,
    mode: MODES.includes(o.mode) ? o.mode : prev.mode,
  };
  if (s.enabled && !s.repos.length) throw new Error('Pick at least one repository');
  return s;
}

// CI state from a statusCheckRollup: green | pending | failing | none
function ciState(rollup) {
  const checks = Array.isArray(rollup) ? rollup : [];
  if (!checks.length) return 'none';
  const v = (c) => String(c.conclusion || c.state || '').toUpperCase();
  if (checks.some((c) => ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(v(c)))) return 'failing';
  if (checks.some((c) => !v(c) || ['PENDING', 'IN_PROGRESS', 'QUEUED', 'EXPECTED', 'WAITING', 'REQUESTED'].includes(v(c))
    || ['IN_PROGRESS', 'QUEUED', 'PENDING', 'WAITING'].includes(String(c.status || '').toUpperCase()))) return 'pending';
  return 'green';
}
const sensitiveFiles = (files) => (files || []).map((f) => f.path || f.filename || f).filter((p) => SENSITIVE.test(String(p)));

// what a review result asks for, before the mode is applied
function plan(result, posted) {
  const all = (Array.isArray(result.findings) ? result.findings : []).filter((f) => f && f.title);
  const blocking = all.filter((f) => f.source !== 'habits' && BLOCKING.includes(String(f.severity).toLowerCase()));
  const toPost = blocking.filter((f) => !posted.has(fingerprint(f)));
  return { all, blocking, toPost };
}
const sevText = (f) => '**' + String(f.severity).toLowerCase() + ': ' + f.title + '**\n\n' + String(f.body || '').trim();
function reviewBody(sha, toPost, inline) {
  const ins = inline ? toPost.filter((f) => f.file && Number.isInteger(+f.line) && +f.line > 0) : [];
  const loose = toPost.filter((f) => !ins.includes(f));
  return {
    commit_id: sha, event: 'COMMENT',
    body: loose.length ? loose.map((f) => (f.file ? '`' + f.file + (f.line ? ':' + f.line : '') + '` ' : '') + sevText(f)).join('\n\n---\n\n')
      : toPost.length + ' issue' + (toPost.length > 1 ? 's' : '') + ' to look at before merge, see the inline comments.',
    comments: ins.map((f) => ({ path: f.file, line: +f.line, side: 'RIGHT', body: sevText(f) })),
  };
}

// ---------- settings / view ----------
function scanSlot(ms) {
  const s = state.settings;
  if (!deps || !deps.slotAt) return null;
  return deps.slotAt({ kind: 'minutes', every: s.every, from: s.from, to: s.to, weekdays: s.weekdays }, ms);
}
function nextScan() {
  if (!state.settings.enabled) return null;
  let t = Math.ceil(now() / 60000) * 60000;
  for (let i = 0; i < 8 * 1440; i++, t += 60000) { const sl = scanSlot(t); if (sl && sl.key !== state.lastSlot) return t; }
  return null;
}
function prView(p) {
  const last = (p.reviews || [])[0] || null;
  return {
    ref: p.ref, repo: p.repo, number: p.number, title: p.title, author: p.author, url: p.url, sha: p.sha, status: p.status,
    why: p.why || '', seenAt: p.seenAt, updated: p.updated, startedAt: p.startedAt || null, token: p.token || null,
    waitsFor: p.waitsFor || '', error: p.error || '', seen: !!p.seen, approved: p.approved || null, closed: !!p.closed,
    reviews: p.reviews || [], last,
  };
}
function list() {
  const out = [];
  for (const p of Object.values(state.prs)) {
    if (p.closed && now() - (p.closedAt || 0) > KEEP_CLOSED_DAYS * 864e5) continue;
    out.push(prView(p));
  }
  out.sort((a, b) => ((b.last && b.last.at) || b.seenAt || 0) - ((a.last && a.last.at) || a.seenAt || 0));
  const s = state.settings;
  return {
    enabled: ENABLED && !!deps, settings: s, every: EVERY, skills: SKILLS, levels: LEVELS, modes: MODES,
    next: nextScan(), lastScan: state.lastScan, me: state.me, errors: state.errors, skipped: state.skipped,
    running: out.filter((p) => p.status === 'running').length, maxParallel: MAX_PARALLEL, quietMin: QUIET_MIN,
    attention: out.filter((p) => !p.closed && ((p.status === 'done' && !p.seen) || p.status === 'error' || p.waitsFor)).length,
    prs: out,
  };
}
async function localRepos() {
  const found = [];
  let names = [];
  try { names = fs.readdirSync(REPOS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name); } catch (_) {}
  for (const n of names) {
    const dir = path.join(REPOS_DIR, n);
    if (!fs.existsSync(path.join(dir, '.git'))) continue;
    let url = ''; try { url = await run('git', ['-C', dir, 'remote', 'get-url', 'origin'], { timeout: 5000 }); } catch (_) {}
    const repo = parseRemote(url);
    if (repo && !found.some((f) => f.repo === repo)) found.push({ repo, dir });
  }
  return found;
}
async function saveSettings(o) {
  const prev = state.settings;
  state.settings = cleanSettings(o, prev);
  // a schedule change starts from the next slot, not at once ("Check now" is there for that)
  const sl = scanSlot(now()); if (sl) state.lastSlot = sl.key;
  save();
  if (state.settings.enabled && (!prev.enabled || state.settings.repos.some((r) => !state.repoSeen[r]))) scan().catch((e) => log('scan', e.message));
  return list();
}

// ---------- GitHub ----------
async function gh(args, o) { return run('gh', args, Object.assign({ timeout: 60000 }, o || {})); }
async function me() {
  if (state.me) return state.me;
  state.me = String(await gh(['api', 'user', '--jq', '.login'])).trim();
  return state.me;
}
const listPrs = async (repo) => JSON.parse(await gh(['pr', 'list', '-R', repo, '--state', 'open', '--limit', '100',
  '--json', 'number,title,author,isDraft,headRefOid,updatedAt,url,baseRefName']));
const prFacts = async (p) => JSON.parse(await gh(['pr', 'view', String(p.number), '-R', p.repo, '--json', 'state,headRefOid,author,files,statusCheckRollup']));

// one pass over the repos: new PRs and new commits go to the queue
async function scan() {
  const s = state.settings;
  if (!s.repos.length) return;
  let who;
  try { who = await me(); } catch (e) { state.errors = [{ repo: '', error: 'GitHub is not signed in: ' + firstLine(e) }]; save(); return; }
  const errors = [], skipped = [], t = now();
  for (const repo of s.repos) {
    let prs;
    try { prs = await listPrs(repo); } catch (e) { errors.push({ repo, error: firstLine(e) }); continue; }
    const first = !state.repoSeen[repo];
    const open = new Set();
    for (const pr of prs) {
      const ref = keyOf(repo, pr.number), login = (pr.author && pr.author.login) || '';
      open.add(ref);
      const why = pr.isDraft ? 'Draft' : isBot(pr.author) ? 'Bot' : login === who ? 'Your own PR'
        : t - Date.parse(pr.updatedAt) > MAX_AGE_DAYS * 864e5 ? 'No activity for ' + MAX_AGE_DAYS + ' days' : '';
      if (why) { skipped.push({ ref, repo, number: pr.number, title: pr.title, url: pr.url, why }); continue; }
      let p = state.prs[ref];
      if (!p) {
        p = state.prs[ref] = { ref, repo, number: pr.number, reviews: [], posted: [], errors: 0,
          status: first ? 'baseline' : 'waiting', why: first ? 'Open before the watch started' : 'New PR', seenAt: t, sha: pr.headRefOid };
      } else if (p.sha !== pr.headRefOid) {
        if (p.status === 'running') await cutRun(p, 'New commits came in during the review');
        p.sha = pr.headRefOid; p.seenAt = t; p.errors = 0; delete p.error; delete p.waitCi;
        if (p.status !== 'paused') { p.status = 'waiting'; p.why = 'New commits'; }
      }
      Object.assign(p, { title: pr.title, author: login, url: pr.url, base: pr.baseRefName, updated: pr.updatedAt });
      if (p.closed) { delete p.closed; delete p.closedAt; }
    }
    // gone from the open list: merged or closed
    for (const p of Object.values(state.prs)) {
      if (p.repo !== repo || open.has(p.ref) || p.closed) continue;
      if (p.status === 'running') await cutRun(p, 'The PR was closed');
      p.closed = true; p.closedAt = t; if (p.status === 'waiting' || p.status === 'baseline') p.status = 'closed';
    }
    state.repoSeen[repo] = state.repoSeen[repo] || t;
  }
  // repos taken off the list: forget their PRs that were never reviewed
  for (const [ref, p] of Object.entries(state.prs)) if (!s.repos.includes(p.repo) && p.status !== 'running' && !(p.reviews || []).length) delete state.prs[ref];
  for (const r of Object.keys(state.repoSeen)) if (!s.repos.includes(r)) delete state.repoSeen[r];
  // approvals waiting for CI
  for (const p of Object.values(state.prs)) if (p.waitCi && !p.closed) await approveWhenGreen(p);
  state.errors = errors; state.skipped = skipped; state.lastScan = t;
  save();
}

async function cutRun(p, why) {
  if (p.token) { try { await deps.stop(p.token); } catch (_) {} }
  const r = { sha: p.reviewSha || p.sha, at: now(), state: 'outdated', summary: why, token: p.token, cost: null, ms: now() - (p.startedAt || now()) };
  p.reviews = [r].concat(p.reviews || []).slice(0, 30);
  p.status = 'waiting'; delete p.token; delete p.waitsFor;
}

// ---------- reviewing ----------
const workDir = (p) => path.join(ROOT, p.repo.replace('/', '-') + '-' + p.number);
async function baseClone(repo) {
  try { return ((await localRepos()).find((r) => r.repo === repo) || {}).dir || ''; } catch (_) { return ''; }
}
// a clone of the repo with the PR's head checked out; returns the head sha
async function prepare(p) {
  const dir = workDir(p);
  if (!fs.existsSync(path.join(dir, '.git'))) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const local = await baseClone(p.repo);
    const ref = local ? ['--reference-if-able', local, '--dissociate'] : [];
    await run('git', ['clone', '-q', ...ref, 'https://github.com/' + p.repo + '.git', dir], { timeout: 600000 });
  }
  await run('git', ['-C', dir, 'reset', '-q', '--hard'], { timeout: 60000 });
  await run('git', ['-C', dir, 'clean', '-qfd', '-e', '.review'], { timeout: 60000 });
  if (p.base) { try { await run('git', ['-C', dir, 'fetch', '-q', 'origin', p.base], { timeout: 300000 }); } catch (_) {} }
  await gh(['pr', 'checkout', String(p.number), '-R', p.repo, '--force'], { cwd: dir, timeout: 300000 });
  fs.mkdirSync(path.join(dir, '.review'), { recursive: true });
  fs.rmSync(path.join(dir, '.review', 'result.json'), { force: true });
  const ex = path.join(dir, '.git', 'info', 'exclude');
  try { if (!/^\.review\/$/m.test(fs.existsSync(ex) ? fs.readFileSync(ex, 'utf8') : '')) fs.appendFileSync(ex, '\n.review/\n'); } catch (_) {}
  return { dir, sha: String(await run('git', ['-C', dir, 'rev-parse', 'HEAD'], { timeout: 10000 })).trim() };
}

const RESULT_FORMAT = '{"pr": <n>, "repo": "<owner/repo>", "sha": "<full head sha you reviewed>", "verdict": "ok" | "changes" | "blocked", ' +
  '"summary": "<one or two sentences>", "findings": [{"severity": "critical|high|medium|low", "source": "code-review|rules|intent|checks|habits", ' +
  '"file": "path/from/repo/root", "line": <line in the new version of the file, or null>, "title": "<one line>", ' +
  '"body": "<what is wrong, a concrete scenario, how to fix: 1-4 sentences, markdown>"}], "needs_human": ["<one line each>"], ' +
  '"rollout": ["<env var / flag / migration / release order, one line each>"], "checks": {"typecheck": "pass|fail|skipped", "lint": "...", "tests": "..."}}';

function prompt(p, sha, prev) {
  const s = state.settings, url = 'https://github.com/' + p.repo + '/pull/' + p.number;
  const lines = [];
  if (s.skill === 'code-review') {
    lines.push('Review pull request ' + url + ' (' + clip(p.title, 200) + ') with the code-review skill at level ' + s.level + ': run /code-review ' + s.level +
      ' on this PR\'s changes (the diff of HEAD against origin/' + (p.base || 'main') + ').');
    lines.push('Then write the result to .review/result.json, valid JSON in English, in this format: ' + RESULT_FORMAT + '.');
    lines.push('verdict: "blocked" for any critical, "changes" for any high or medium, else "ok". The body is what reviewers read on GitHub: concrete, polite, no mention of tools or AI.');
  } else {
    lines.push('Review pull request ' + url + ' (' + clip(p.title, 200) + ') with the pr-review skill in --auto mode at level ' + s.level + '.');
    lines.push('Write the result to .review/result.json as the pr-review skill describes for --auto.');
  }
  lines.push('The PR is already checked out in this folder at ' + sha + '; put that sha in the result. Do NOT post anything to GitHub, do NOT push, do NOT change the code. ' +
    'Never ask questions and never wait for an answer: nobody is watching this session. When done, reply with a one-line summary.');
  if (prev) {
    lines.push('');
    lines.push('This is a re-review after new commits. The previous review was at ' + prev.sha + '; look first at what changed since (git diff ' + prev.sha + '..HEAD), ' +
      'and check whether each previous finding is fixed: keep only those still present (same title) together with any new ones.');
    lines.push('Previous findings: ' + JSON.stringify((prev.findings || []).map((f) => ({ severity: f.severity, file: f.file, line: f.line, title: f.title }))));
  }
  return lines.join('\n');
}

const runningCount = () => Object.values(state.prs).filter((p) => p.status === 'running').length;
function startedToday() { return state.day.date === today(now()) ? state.day.count || 0 : 0; }

async function start(p, why) {
  p.status = 'running'; p.startedAt = now(); delete p.error; delete p.waitsFor;
  const d = today(now()); state.day = state.day.date === d ? state.day : { date: d, count: 0 }; state.day.count++;
  save();
  try {
    const { dir, sha } = await prepare(p);
    p.sha = sha; p.reviewSha = sha;
    const prev = (p.reviews || []).find((r) => r.state === 'done' && r.findings) || null;
    const r = await deps.apiNew({ prompt: prompt(p, sha, prev), cwd: dir, mode: 'auto', model: state.settings.model || '',
      title: 'Review ' + p.repo.split('/')[1] + '#' + p.number });
    p.token = r.token; p.kind = prev ? 'incremental' : 'full'; p.why = why || p.why;
  } catch (e) {
    fail(p, 'Did not start: ' + firstLine(e));
  }
  save();
}
function fail(p, msg) {
  p.errors = (p.errors || 0) + 1;
  p.reviews = [{ sha: p.reviewSha || p.sha, at: now(), state: 'error', summary: clip(msg, 400), token: p.token || null, ms: now() - (p.startedAt || now()) }].concat(p.reviews || []).slice(0, 30);
  p.status = 'error'; p.error = clip(msg, 400); p.seen = false; delete p.token;
}

function readResult(p) {
  try { return JSON.parse(fs.readFileSync(path.join(workDir(p), '.review', 'result.json'), 'utf8')); } catch (_) { return null; }
}

async function watchRun(p) {
  let st = null;
  try { st = await deps.apiStatus(p.token); } catch (_) {}
  const age = now() - (p.startedAt || now());
  if (st && st.pending && st.pending.length) { p.waitsFor = 'Waits for your permission: ' + st.pending[0]; return true; }
  if (p.waitsFor) { delete p.waitsFor; }
  const busy = st && (st.state === 'running' || st.state === 'starting' || st.state === 'requires_action');
  if (busy || (!st && age < 60000)) {
    if (age > MAX_REVIEW_MIN * 60000) {
      try { await deps.stop(p.token); } catch (_) {}
      fail(p, 'Stopped: ran longer than ' + MAX_REVIEW_MIN + ' min');
      return true;
    }
    return false;
  }
  if (!st) { fail(p, 'The review session is gone'); return true; }
  const res = readResult(p);
  if (!res) {
    if (age < 60000 && !st.last) return false;
    fail(p, 'No result: ' + clip(String(st.last || 'the session ended without writing .review/result.json').trim().split('\n').pop(), 300));
    return true;
  }
  const sha = String(res.sha || '');
  if (String(res.pr) !== String(p.number) || !sha || !p.reviewSha.startsWith(sha.slice(0, 7))) {
    fail(p, 'The result is for another PR or commit (' + clip(res.pr + ' ' + sha.slice(0, 7), 40) + ')');
    return true;
  }
  await finish(p, res, typeof st.cost === 'number' ? Math.round(st.cost * 10000) / 10000 : null);
  return true;
}

// a finished review: record it, then do what the mode allows
async function finish(p, res, cost) {
  const prevDone = (p.reviews || []).find((r) => r.state === 'done');
  const posted = new Set(p.posted || []);
  const { all, blocking, toPost } = plan(res, posted);
  const newFp = new Set(all.map(fingerprint));
  const fixed = prevDone ? (prevDone.findings || []).filter((f) => BLOCKING.includes(String(f.severity).toLowerCase()) && !newFp.has(fingerprint(f))).map((f) => f.title) : [];
  const r = {
    sha: p.reviewSha, at: now(), ms: now() - (p.startedAt || now()), cost, token: p.token, kind: p.kind || 'full', state: 'done',
    verdict: ['ok', 'changes', 'blocked'].includes(res.verdict) ? res.verdict : (blocking.length ? 'changes' : 'ok'),
    summary: clip(res.summary || '', 600),
    findings: all.slice(0, 40).map((f) => ({ severity: String(f.severity || 'low').toLowerCase(), source: f.source || '', file: f.file || '', line: f.line || null,
      title: clip(f.title, 200), body: clip(f.body || '', 2000) })),
    needs_human: (res.needs_human || []).slice(0, 10).map((x) => clip(x, 300)),
    rollout: (res.rollout || []).slice(0, 10).map((x) => clip(x, 300)),
    checks: res.checks || null, fixed,
  };
  // what it would post
  let facts = null;
  try { facts = await prFacts(p); } catch (_) {}
  r.ci = facts ? ciState(facts.statusCheckRollup) : 'unknown';
  const touchy = facts ? sensitiveFiles(facts.files) : [];
  if (blocking.length) r.would = toPost.length ? { action: 'comment', count: toPost.length } : { action: 'none', note: 'Its issues are posted already' };
  else if (touchy.length) r.would = { action: 'none', note: 'Touches ' + clip(touchy.slice(0, 3).join(', '), 200) + ': no automatic approve' };
  else r.would = { action: 'approve' };
  p.reviews = [r].concat(p.reviews || []).slice(0, 30);
  p.status = 'done'; p.seen = false; p.errors = 0; delete p.token; delete p.waitsFor; delete p.error;
  const mode = state.settings.mode;
  try {
    if (r.would.action === 'comment' && mode !== 'watch') await postComment(p, r);
    else if (r.would.action === 'approve' && mode === 'approve') await approveWhenGreen(p);
  } catch (e) { r.postError = firstLine(e); }
}

async function headCheck(p, sha) {
  const pr = JSON.parse(await gh(['pr', 'view', String(p.number), '-R', p.repo, '--json', 'state,headRefOid,author,statusCheckRollup']));
  if (pr.state !== 'OPEN') throw new Error('The PR is ' + String(pr.state).toLowerCase());
  if (pr.author && pr.author.login === (await me())) throw new Error('This is your own PR');
  if (pr.headRefOid !== sha) throw new Error('The PR has new commits since this review: review it again first');
  return pr;
}
async function postComment(p, r) {
  await headCheck(p, r.sha);
  const posted = new Set(p.posted || []);
  const toPost = (r.findings || []).filter((f) => f.source !== 'habits' && BLOCKING.includes(f.severity) && !posted.has(fingerprint(f)));
  if (!toPost.length) throw new Error('Nothing new to post');
  let url, inlineFailed = false;
  try { url = JSON.parse(await gh(['api', '-X', 'POST', 'repos/' + p.repo + '/pulls/' + p.number + '/reviews', '--input', '-'], { input: JSON.stringify(reviewBody(r.sha, toPost, true)) })).html_url; }
  catch (_) {   // a line outside the diff -> 422: everything into the review body
    url = JSON.parse(await gh(['api', '-X', 'POST', 'repos/' + p.repo + '/pulls/' + p.number + '/reviews', '--input', '-'], { input: JSON.stringify(reviewBody(r.sha, toPost, false)) })).html_url;
    inlineFailed = true;
  }
  toPost.forEach((f) => posted.add(fingerprint(f)));
  p.posted = [...posted];
  r.posted = { action: 'comment', count: toPost.length, url: url || p.url, at: now(), inlineFailed };
  delete r.postError;
}
function approveBody(r) {
  const fixed = (r.fixed || []).length;
  return fixed ? 'The issue' + (fixed > 1 ? 's' : '') + ' from the earlier review ' + (fixed > 1 ? 'are' : 'is') + ' fixed. Looks good to me.' : 'Looks good to me.';
}
async function approve(p, r, force) {
  const pr = await headCheck(p, r.sha);
  const ci = ciState(pr.statusCheckRollup);
  if (!force && ci !== 'green' && ci !== 'none') return ci;
  await gh(['pr', 'review', String(p.number), '-R', p.repo, '--approve', '--body', approveBody(r)]);
  p.approved = { sha: r.sha, at: now() };
  r.posted = { action: 'approve', url: p.url, at: now() };
  delete p.waitCi; delete r.postError;
  return 'approved';
}
// approve when CI is green; pending: try again on the next scans; failing: give up on it
async function approveWhenGreen(p) {
  const r = (p.reviews || [])[0];
  if (!r || r.state !== 'done' || r.sha !== p.sha || p.approved && p.approved.sha === r.sha) { delete p.waitCi; return; }
  let res;
  try { res = await approve(p, r, false); } catch (e) { r.postError = firstLine(e); delete p.waitCi; return; }
  if (res === 'pending') { p.waitCi = true; r.note = 'Approves when CI is green'; }
  else if (res === 'failing') { delete p.waitCi; r.note = 'CI is failing: not approved'; }
  else delete r.note;
}

// the owner's buttons
async function postNow(ref, what) {
  const p = state.prs[ref]; if (!p) throw new Error('no such PR');
  const r = (p.reviews || []).find((x) => x.state === 'done');
  if (!r) throw new Error('No review to post yet');
  if (what === 'approve') { const res = await approve(p, r, true); save(); return { result: res }; }
  await postComment(p, r); save();
  return { result: 'posted' };
}
async function reviewNow(ref) {
  const p = state.prs[ref]; if (!p) throw new Error('no such PR');
  if (p.status === 'running') throw new Error('A review is going already');
  if (runningCount() >= MAX_PARALLEL) throw new Error('All ' + MAX_PARALLEL + ' review slots are busy');
  await start(p, 'Asked by you');
  return { pr: prView(p) };
}
function setPaused(ref, paused) {
  const p = state.prs[ref]; if (!p) throw new Error('no such PR');
  if (paused) { if (p.status === 'running') throw new Error('It is being reviewed now'); p.status = 'paused'; p.why = 'Skipped by you'; }
  else { p.status = 'waiting'; p.why = 'Asked by you'; p.seenAt = 0; }
  save(); return { pr: prView(p) };
}
function markSeen(ref) { const p = state.prs[ref]; if (p && !p.seen) { p.seen = true; save(); } return {}; }
async function checkNow() { await scan(); await startDue(); return list(); }

async function startDue() {
  const t = now();
  const due = Object.values(state.prs).filter((p) => p.status === 'waiting' && !p.closed && (p.errors || 0) < 2
    && (t - (p.seenAt || 0) >= QUIET_MIN * 60000 || t - Date.parse(p.updated || 0) >= QUIET_MIN * 60000))
    .sort((a, b) => (a.seenAt || 0) - (b.seenAt || 0));
  for (const p of due) {
    if (runningCount() >= MAX_PARALLEL || startedToday() >= MAX_PER_DAY) break;
    await start(p);
  }
}

async function tick() {
  if (!deps || ticking) return ticking;
  ticking = (async () => {
    let dirty = false;
    for (const p of Object.values(state.prs)) if (p.status === 'running' && p.token) { if (await watchRun(p)) dirty = true; }
    if (dirty) save();
    if (!state.settings.enabled) return;
    const sl = scanSlot(now());
    if (sl && sl.key !== state.lastSlot) { state.lastSlot = sl.key; save(); await scan(); }
    await startDue();
  })().catch((e) => log('tick', e.message)).finally(() => { ticking = null; });
  return ticking;
}

// Sidebar / Inbox rows: review sessions are hidden from both (schedQuiet, as for quiet schedule
// runs) unless the owner opened one; the PR review page shows them.
function decorate(rows) {
  const by = new Map();
  for (const p of Object.values(state.prs)) {
    if (p.token) by.set(p.token, p);
    for (const r of p.reviews || []) if (r.token) by.set(r.token, p);
  }
  if (!by.size) return rows;
  return rows.map((row) => { const p = by.get(row.token); return p ? Object.assign({}, row, { reviewRef: p.ref, schedQuiet: true }) : row; });
}

function init(d, opts) {
  deps = d; opts = opts || {};
  if (opts.now) now = opts.now;
  if (opts.run) run = opts.run;
  load();
  let dirty = false;
  for (const p of Object.values(state.prs)) {
    if (p.status === 'running' && !opts.keepRunning) {   // cut off by a restart: review it again
      p.status = 'waiting'; p.why = 'Restarted after a box restart'; p.seenAt = 0; delete p.token; delete p.waitsFor; dirty = true;
    }
  }
  if (dirty) save();
  if (ENABLED && !opts.noTimer && !timer) { timer = setInterval(tick, TICK_MS); if (timer.unref) timer.unref(); }
}

function route(p, req, res, readJson, json) {
  if (!deps) { json(res, 503, { ok: false, error: 'PR review is off' }); return; }
  const ok = (fn) => { try { Promise.resolve(fn()).then((v) => json(res, 200, Object.assign({ ok: true }, v)), (e) => json(res, 400, { ok: false, error: firstLine(e) })); } catch (e) { json(res, 400, { ok: false, error: firstLine(e) }); } };
  if (p === '/review' && req.method === 'GET') { json(res, 200, list()); return; }
  if (p === '/review/repos' && req.method === 'GET') { ok(async () => ({ repos: (await localRepos()).map((r) => r.repo) })); return; }
  if (req.method !== 'POST') { json(res, 405, { ok: false }); return; }
  readJson(req, 64 << 10, (o) => {
    o = o || {};
    const ref = String(o.ref || '');
    if (p === '/review/settings') ok(() => saveSettings(o));
    else if (p === '/review/check') ok(() => checkNow());
    else if (p === '/review/now') ok(() => reviewNow(ref));
    else if (p === '/review/post') ok(() => postNow(ref, o.what === 'approve' ? 'approve' : 'comment'));
    else if (p === '/review/skip') ok(() => setPaused(ref, o.skip !== false));
    else if (p === '/review/seen') ok(() => markSeen(ref));
    else json(res, 404, { ok: false });
  });
}

module.exports = { init, route, tick, scan, list, decorate, saveSettings, reviewNow, postNow, setPaused, markSeen, checkNow,
  cleanSettings, ciState, sensitiveFiles, plan, fingerprint, parseRemote, prompt, reviewBody, ROOT, QUIET_MIN, MAX_PARALLEL };
