'use strict';
// Task workspaces for the launcher: one folder per task, so many parallel tasks never share files.
//
//   WORKSPACE_DIR/repos/<repo>/            base repos: mirrors kept fresh (fetch every few minutes),
//                                           nobody works in them
//   WORKSPACE_DIR/tasks/<slug>/.task.json  what the task is (id, title, link, repos, branch, state)
//   WORKSPACE_DIR/tasks/<slug>/CLAUDE.md   generated: the task's repos, branches and working rules
//   WORKSPACE_DIR/tasks/<slug>/<repo>/     a git worktree of repos/<repo> on branch <slug>
//
// A worktree is one more working folder of the base repo: its own files and branch, the history
// shared. So a fetch in repos/<repo> is seen by every task at once, and the task's commits are in
// the base repo right away. Worktree paths are absolute (/workspace/...), so they only work inside
// the box. Tasks made by older versions hold plain local clones instead; those keep working.
// Chat sessions of a task run in tasks/<slug>/ with every repo added as an extra directory, so
// each repo's CLAUDE.md and skills load (web-chat.js; claude-default.sh for console sessions).
//
// Lifecycle: create -> work -> archive (the worktree is removed, the branch stays in the base repo,
// .task.json stays) -> reopen (a worktree on the branch again) -> forget (remove the folder).
// Archiving refuses uncommitted changes, so nothing is lost by removing a worktree.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const ROOT = process.env.WORKSPACE_DIR || '/workspace';
const REPOS = path.join(ROOT, 'repos');
const TASKS = path.join(ROOT, 'tasks');
const META = '.task.json';

function git(args, opts) {
  opts = opts || {};
  return new Promise((res, rej) => execFile('git', args, {
    cwd: opts.cwd || ROOT, timeout: opts.timeout || 120000, maxBuffer: 16 << 20,
    env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' }),
  }, (e, out, err) => {
    if (e) { const m = String(err || e.message).trim().split('\n').pop(); rej(new Error(m || 'git failed')); }
    else res(String(out).trim());
  }));
}
const gitOk = (args, opts) => git(args, opts).then(() => true, () => false);
const gitOut = (args, opts) => git(args, opts).catch(() => '');

function safeName(n) {
  n = String(n == null ? '' : n).trim();
  if (!n || n.length > 120 || n === '.' || n === '..' || /[\/\\\0]/.test(n) || n.startsWith('.')) throw new Error('invalid name: ' + n);
  return n;
}
// "PROJ-123", "Fix grafana alerts!" -> "PROJ-123-fix-grafana-alerts"
function slugify(key, title) {
  const t = String(title || '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').split('-').slice(0, 6).join('-').slice(0, 48)
    .replace(/-+$/, '');
  const k = String(key || '').replace(/[^A-Za-z0-9_-]/g, '');
  return (k && t ? k + '-' + t : k || t || 'task').replace(/^[.-]+/, '');
}
const JIRA_KEY = /^[A-Z][A-Z0-9]+-\d+$/;

// The branch name for a task repo, from THAT repo's own convention (repos differ). The rules are read
// from the repo's CLAUDE.md, .claude/CLAUDE.md, AGENTS.md and CONTRIBUTING.md: templates such as
// "fix/<ticket-id>-<short-description>", "feature/{KEY}" or examples such as "feat/PROJ-1858-add-ton".
// - A pinned line wins: "branch-template: bugfix/{KEY}" (or ".../{KEY}-{desc}").
// - The prefix: for a bug (the issue type, or a title that reads like one) fix / bugfix; otherwise
//   feature / feat; otherwise the first one the repo declares (never hotfix / release by guess).
// - When the repo's template has a part after the key, the branch gets a short description from the
//   task's title ("fix/PROJ-12-sui-wrong-error-code").
// No rules -> feature/<KEY>; a manual task (no key) -> its folder slug.
const RULE_FILES = ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md', 'CONTRIBUTING.md', '.github/CONTRIBUTING.md', 'docs/CONTRIBUTING.md'];
const BUG_TYPE = /bug|defect|incident|problem/i;
const BUG_TITLE = /\b(fix|bug|wrong|error|errors|broken|fail|fails|failed|failing|dropped|stopped|missing|leak|leaks|crash|crashes|regression|incorrect|invalid|accepts?|returns?|ignored|not working|doesn'?t|does not)\b/i;
function branchDesc(title, key) {
  return String(title || '').replace(new RegExp(String(key).replace(/[^\w-]/g, ''), 'ig'), ' ').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').split('-').filter(Boolean).slice(0, 5)
    .reduce((acc, w) => (acc && (acc + '-' + w).length > 40 ? acc : acc ? acc + '-' + w : w.slice(0, 40)), '') || 'task';   // whole words only
}
function repoRules(repoDir) {
  let md = '';
  for (const f of RULE_FILES) { try { md += '\n' + fs.readFileSync(path.join(repoDir, f), 'utf8'); } catch (_) {} }
  return md;
}
function repoBranch(repoDir, key, slug, title, type) {
  if (!JIRA_KEY.test(key)) return slug;
  const md = repoRules(repoDir);
  const desc = () => '-' + branchDesc(title, key);
  const pinned = /^\s*branch-template:\s*([\w.-]+)\/(?:\{KEY\}|<KEY>)(-\S+)?/m.exec(md);
  if (pinned) return pinned[1] + '/' + key + (pinned[2] ? desc() : '');
  // prefix/<key placeholder or a real key>[-more]
  const re = /([A-Za-z][\w.-]*)\/(<[^>\s]*>|\{[^}\s]*\}|[A-Z][A-Z0-9]+-\d+)(-[<{\w])?/g;
  const found = new Map();   // prefix -> needs a description
  let m;
  while ((m = re.exec(md))) {
    const ph = m[2];
    if (/^[<{]/.test(ph) && !/key|ticket|issue|jira|id/i.test(ph)) continue;   // <short-description> etc.
    const p = m[1].replace(/[^A-Za-z0-9_-]/g, '');
    if (!p || /^(https?|www)$/i.test(p)) continue;
    found.set(p, found.get(p) || !!m[3]);
  }
  if (!found.size) return 'feature/' + key;
  const bug = type ? BUG_TYPE.test(String(type)) : BUG_TITLE.test(String(title || ''));
  const order = bug ? ['fix', 'bugfix', 'bug'] : ['feature', 'feat'];
  const p = order.find((x) => found.has(x)) || [...found.keys()].find((x) => !/^(hotfix|release)$/i.test(x)) || [...found.keys()][0];
  return p + '/' + key + (found.get(p) ? desc() : '');
}

function readMeta(dir) { try { return JSON.parse(fs.readFileSync(path.join(dir, META), 'utf8')); } catch (_) { return null; } }
function writeMeta(dir, m) {
  const f = path.join(dir, META), tmp = f + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(m, null, 2) + '\n'); fs.renameSync(tmp, f);
}
function taskDirs() {
  try { return fs.readdirSync(TASKS, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => path.join(TASKS, d.name)); }
  catch (_) { return []; }
}
function findTask(id) {
  for (const d of taskDirs()) { const m = readMeta(d); if (m && m.id === id) return { dir: d, meta: m }; }
  return null;
}
function bySlug(slug) {
  const dir = path.join(TASKS, safeName(slug)); const meta = readMeta(dir);
  if (!meta) throw new Error('no such task: ' + slug);
  return { dir, meta };
}

// ---------- base repos ----------
async function originUrl(dir) { return gitOut(['-C', dir, 'remote', 'get-url', 'origin']); }
function isRepo(dir) { return fs.existsSync(path.join(dir, '.git')); }
// a worktree has a .git FILE pointing at the base repo; an older task clone has a .git folder
function isWorktree(dir) { try { return fs.statSync(path.join(dir, '.git')).isFile(); } catch (_) { return false; } }
async function repos() {
  let ents = [];
  try { ents = fs.readdirSync(REPOS, { withFileTypes: true }); } catch (_) {}
  const out = [];
  for (const d of ents) {
    if (!d.isDirectory() || d.name.startsWith('.')) continue;
    const p = path.join(REPOS, d.name); if (!isRepo(p)) continue;
    out.push({ name: d.name, path: p, remote: (await originUrl(p)).replace(/\/\/[^@/]+@/, '//') });
  }
  return out;
}
// candidates for "add a base repo from an existing folder": top-level git repos in the workspace
function repoCandidates() {
  let ents = [];
  try { ents = fs.readdirSync(ROOT, { withFileTypes: true }); } catch (_) {}
  return ents.filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'repos' && d.name !== 'tasks' &&
    fs.existsSync(path.join(ROOT, d.name, '.git'))).map((d) => d.name).sort();
}
const JOBS = new Map(); let jobSeq = 0;
function job(name, fn) {
  const id = 'r' + (++jobSeq), j = { id, name, state: 'running', error: '', started: Date.now() };
  JOBS.set(id, j);
  fn().then(() => { j.state = 'done'; }, (e) => { j.state = 'error'; j.error = String(e.message || e).slice(0, 300); });
  return j;
}
// {url} clones a remote; {from} makes a local clone of an existing workspace folder (no network),
// then points origin at that folder's real remote.
function addRepo(o) {
  fs.mkdirSync(REPOS, { recursive: true });
  if (o.from) {
    const src = path.join(ROOT, safeName(o.from));
    if (!isRepo(src)) throw new Error('not a git repository: ' + o.from);
    const name = safeName(o.name || o.from.replace(/\.(develop\d*|main|master)$/, ''));
    const dst = path.join(REPOS, name); if (fs.existsSync(dst)) throw new Error('already exists: repos/' + name);
    return job(name, async () => {
      const url = await originUrl(src);
      await git(['clone', '-q', '--', src, dst], { timeout: 30 * 60000 });
      if (url) await git(['-C', dst, 'remote', 'set-url', 'origin', url]);
    });
  }
  const url = String(o.url || '').trim();
  if (!/^(https?:\/\/|ssh:\/\/|git@[\w.-]+:)[^\s]+$/.test(url)) throw new Error('unsupported git URL');
  const name = safeName(o.name || (/([^/:]+?)(?:\.git)?\/?$/.exec(url) || [])[1] || '');
  const dst = path.join(REPOS, name); if (fs.existsSync(dst)) throw new Error('already exists: repos/' + name);
  return job(name, () => git(['clone', '-q', '--', url, dst], { timeout: 30 * 60000 }));
}

// default branch of a base repo's origin, e.g. "main"
async function defaultBranch(base) {
  const h = await gitOut(['-C', base, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (h) return h.replace(/^origin\//, '');
  for (const b of ['main', 'master', 'develop']) if (await gitOk(['-C', base, 'rev-parse', '--verify', '-q', 'origin/' + b])) return b;
  return (await gitOut(['-C', base, 'rev-parse', '--abbrev-ref', 'HEAD'])) || 'main';
}

// Files git does not keep that a worktree needs to run (.env and the like), copied from the base copy:
// its .worktreeinclude lists them (a path per line, relative to the repo root, "*" matching within one
// path part, "#" comments), or just .env when there is none. Only git-ignored regular files up to 1 MB,
// never over a file already there. The bytes are copied, never read into anything a session sees.
const LOCAL_DEFAULT = ['.env'];
const LOCAL_MAX = 1 << 20;
function localPatterns(base) {
  let t; try { t = fs.readFileSync(path.join(base, '.worktreeinclude'), 'utf8'); } catch (_) { return LOCAL_DEFAULT; }
  return t.split('\n').map((x) => x.trim()).filter((x) => x && !x.startsWith('#') && !x.startsWith('!'))
    .map((x) => x.replace(/^\/+|\/+$/g, '')).filter((x) => x && !x.split('/').some((p) => p === '..' || p === '.git'));
}
function expandLocal(base, pat) {
  let cur = [''];
  for (const seg of pat.split('/')) {
    const next = [];
    for (const c of cur) {
      if (!seg.includes('*')) { next.push(c ? c + '/' + seg : seg); continue; }
      const re = new RegExp('^' + seg.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '[^/]*') + '$');
      let names = []; try { names = fs.readdirSync(path.join(base, c)); } catch (_) {}
      for (const n of names) if (n !== '.git' && re.test(n)) next.push(c ? c + '/' + n : n);
    }
    cur = next;
  }
  return cur;
}
async function copyLocal(base, dir) {
  const done = [];
  if (!isRepo(base) || !isRepo(dir)) return done;
  const rels = [...new Set(localPatterns(base).flatMap((p) => expandLocal(base, p)))].slice(0, 50);
  for (const rel of rels) {
    const src = path.join(base, rel), dst = path.join(dir, rel);
    let st; try { st = fs.lstatSync(src); } catch (_) { continue; }
    if (!st.isFile() || st.size > LOCAL_MAX) continue;
    try { fs.lstatSync(dst); continue; } catch (_) {}                                 // already there: theirs
    if (!(await gitOk(['-C', base, 'check-ignore', '-q', '--', rel]))) continue;     // tracked or not ignored
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL); fs.chmodSync(dst, st.mode & 0o777);
      done.push(rel);
    } catch (_) {}
  }
  return done;
}
// once a start: what open tasks are missing (made before this, or before the file was in the base copy)
async function fillLocal() {
  for (const d of taskDirs()) {
    const m = readMeta(d); if (!m || m.archived) continue;
    for (const r of m.repos || []) {
      try { await copyLocal(path.join(REPOS, safeName(r.name)), path.join(d, safeName(r.name))); } catch (_) {}
    }
  }
}

// a worktree of repos/<repo> at dir on `branch`: the branch if the base has it (reopen, or a
// branch pushed by someone), otherwise a new one from the base's freshest origin/<default>.
async function cutClone(repo, dir, branch) {
  const base = path.join(REPOS, safeName(repo));
  if (!isRepo(base)) throw new Error('base repo not found: repos/' + repo);
  await gitOk(['-C', base, 'worktree', 'prune']);                                   // forget removed folders
  await gitOk(['-C', base, 'fetch', '-q', '--prune', 'origin'], { timeout: 120000 }); // best effort (needs creds)
  if (await gitOk(['-C', base, 'rev-parse', '--verify', '-q', 'refs/heads/' + branch])) {
    await git(['-C', base, 'worktree', 'add', '-q', dir, branch]);
    await copyLocal(base, dir);
    return { name: repo, branch, base: 'saved' };
  }
  if (await gitOk(['-C', base, 'rev-parse', '--verify', '-q', 'refs/remotes/origin/' + branch])) {
    await git(['-C', base, 'worktree', 'add', '-q', '--track', '-b', branch, dir, 'origin/' + branch]);
    await copyLocal(base, dir);
    return { name: repo, branch, base: 'origin/' + branch };
  }
  const def = await defaultBranch(base);
  const from = (await gitOut(['-C', base, 'rev-parse', '--verify', '-q', 'origin/' + def])) || (await git(['-C', base, 'rev-parse', 'HEAD']));
  await git(['-C', base, 'worktree', 'add', '-q', '--no-track', '-b', branch, dir, from]);
  await copyLocal(base, dir);
  return { name: repo, branch, base: 'origin/' + def };
}

// tasks/<slug>/CLAUDE.md: what the folder is and how to work in it. Rewritten when the repos change,
// unless someone replaced it (no marker line).
const GUIDE_MARK = '<!-- claude-box: generated for this task, rewritten when its repos change -->';
function writeGuide(dir, meta) {
  const f = path.join(dir, 'CLAUDE.md');
  try { if (!fs.readFileSync(f, 'utf8').startsWith(GUIDE_MARK)) return; } catch (_) {}
  const rs = (meta.repos || []).map((r) => '- `' + r.name + '/`: repository ' + r.name + ', branch `' + (r.branch || meta.branch) + '`');
  const lines = [GUIDE_MARK, '', '# Task: ' + (meta.key ? meta.key + ' ' : '') + (meta.title || ''), ''];
  if (meta.url) lines.push('Link: ' + meta.url, '');
  lines.push('This folder is the workspace of one task. ' + (rs.length ? 'Each subfolder is a git worktree of a repository, on this task\'s branch:' : 'No repositories yet.'), '');
  if (rs.length) lines.push(...rs, '');
  lines.push('Rules:',
    '- Change code only inside these subfolders. /workspace/repos holds the shared base copies: never edit, commit or check out branches there.',
    '- Every repository has its own CLAUDE.md, .claude/ settings and skills. Inside a repository follow its rules, not another repository\'s.',
    '- Commit, push and open the pull request in each repository separately, on the task\'s branch.',
    '- Files git does not keep (.env, or what the base copy\'s .worktreeinclude lists) were copied here from /workspace/repos/<repo> when the folder was made. To see what an env file sets, call env_check {path}: names, hosts and ports, never secret values. Never read it yourself: the box blocks it. If a variable is missing or wrong, tell the user which one: they fix the file in /workspace/repos/<repo>, and new tasks get it.',
    '- Other tasks may work on the same repositories at the same time in their own folders; do not touch them.',
    '- To work on another repository, ask the user to add it to the task: the task row "⋯" menu > Add repo, then type the repo name, owner/name or a git URL. It appears here as a new folder on the task branch.', '',
    'Tools of this box (the claude-box MCP server):',
    '- Other sessions: box_sessions lists every session of the box (stopped ones too), box_send {session, text} messages one (a stopped one is started to read it), box_new_session starts a new one. If these tools are not in your list, load them with ToolSearch ("select:mcp__claude-box__box_send").',
    '- Credentials: when the work needs a token, a password, a kubeconfig or an .env file (to run tests, reach a database or an environment), call vault_list first: the Vault holds the owner\'s keys and env files, with what each is for (never the values). Prefer vault_run {keys, command, reason}: the owner allows the exact command, the box runs it with the keys in its environment and masks them in the output (the only way for "run only" keys). vault_request {name, reason, path} writes a key to a file instead. Never read, print or commit env files, keys or what the Vault wrote: the box blocks reading them. Ask the user to paste a secret only when the Vault has nothing that fits.',
    '- How things are done here: kb_search / kb_read look up the knowledge base learned from the owner\'s past sessions: how tasks go end to end, the environments (dev, stage, prod) and how they are reached, how things are deployed and released, how production is monitored and investigated, how things are tested, facts about the projects, and how the owner writes and answers people. Look it up at the start of this task, before working with an environment, deploying or touching production, before drafting anything the owner will send, and whenever you would otherwise guess or ask how something is done. The owner\'s instructions in the session win; check a fact before relying on it for anything risky.', '');
  try { fs.writeFileSync(f, lines.join('\n')); } catch (_) {}
}

// "https://github.com/Org/Repo.git", "git@github.com:org/repo" -> "github.com/org/repo" (to compare remotes)
function remoteId(u) {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[:/](.+?)(?:\.git)?\/?$/i.exec(String(u || '').trim());
  return m ? (m[1] + '/' + m[2]).toLowerCase() : '';
}
// The base repo for a remote URL: the one in repos/ whose origin is that URL, or a fresh clone of it
// there (named after the repo, or owner-repo when the short name is taken by another remote).
const BASE_BUSY = new Map();
async function ensureBase(url) {
  url = String(url || '').trim();
  if (!/^(https?:\/\/|ssh:\/\/|git@[\w.-]+:)[^\s]+$/.test(url)) throw new Error('unsupported git URL');
  const want = remoteId(url);
  for (const r of await repos()) if (remoteId(r.remote) === want) return r.name;
  if (BASE_BUSY.has(want)) return BASE_BUSY.get(want);
  const parts = want.split('/'), short = safeName(parts[parts.length - 1]);
  const name = fs.existsSync(path.join(REPOS, short)) ? safeName(parts.slice(-2).join('-')) : short;
  const p = (async () => {
    fs.mkdirSync(REPOS, { recursive: true });
    const dst = path.join(REPOS, name);
    if (fs.existsSync(dst)) throw new Error('already exists: repos/' + name);
    await git(['clone', '-q', '--', url, dst], { timeout: 30 * 60000 });
    return name;
  })().finally(() => BASE_BUSY.delete(want));
  BASE_BUSY.set(want, p);
  return p;
}

// ---------- tasks ----------
// o: {id?, key?, title, url?, text?, source?, repos: [name | {url}]}; returns the existing task for a
// known id. A {url} repo is taken from repos/ when it is there already, otherwise cloned there first.
async function open(o) {
  const key = String(o.key || '').trim().toUpperCase();
  const id = String(o.id || (JIRA_KEY.test(key) ? key : '') || '').trim().slice(0, 120);
  if (id) { const ex = findTask(id); if (ex) return Object.assign({ created: false }, await describe(ex.dir, ex.meta)); }
  const title = String(o.title || '').trim().slice(0, 200);
  if (!title && !key) throw new Error('a task needs a title or a key');
  fs.mkdirSync(TASKS, { recursive: true });
  // a title that is just the key again ("PROJ-456") adds nothing to the folder name
  let slug = slugify(key, title.toUpperCase() === key ? '' : title), dir = path.join(TASKS, slug);
  for (let i = 2; fs.existsSync(dir); i++) dir = path.join(TASKS, slug + '-' + i);
  slug = path.basename(dir);
  fs.mkdirSync(dir);
  const meta = {
    id: id || 'local:' + slug, key: key || '', title: title || key, url: String(o.url || '').slice(0, 500),
    source: String(o.source || (JIRA_KEY.test(key) ? 'jira' : 'manual')).slice(0, 40),
    text: String(o.text || '').slice(0, 20000), branch: JIRA_KEY.test(key) ? 'feature/' + key : slug, repos: [], created: Date.now(), archived: false,
  };
  if (o.type) meta.type = String(o.type).slice(0, 40);   // the issue type (Bug, Story…): picks fix/ vs feature/
  writeMeta(dir, meta);
  const want = (Array.isArray(o.repos) ? o.repos : []).filter(Boolean).slice(0, 10);
  const errors = [];
  for (const w of want) {
    const label = typeof w === 'object' ? String(w.url || '') : String(w);
    try {
      const r = typeof w === 'object' ? await ensureBase(w.url) : String(w);
      meta.repos.push(await cutClone(r, path.join(dir, safeName(r)), repoBranch(path.join(REPOS, r), key, slug, meta.title, o.type)));
    } catch (e) { errors.push(label + ': ' + e.message); }
  }
  if (meta.repos.length) meta.branch = meta.repos[0].branch;   // the repos' own convention, not the default
  writeMeta(dir, meta); writeGuide(dir, meta);
  return Object.assign({ created: true, errors }, await describe(dir, meta));
}

async function repoState(dir, branch) {
  if (!isRepo(dir)) return { present: false };
  const st = await gitOut(['-C', dir, 'status', '--porcelain']);
  const head = (await gitOut(['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'])) || branch;
  const unpushed = parseInt(await gitOut(['-C', dir, 'rev-list', '--count', 'HEAD', '--not', '--remotes=origin']), 10) || 0;
  const def = await defaultBranch(dir);
  const merged = await gitOk(['-C', dir, 'merge-base', '--is-ancestor', 'HEAD', 'origin/' + def]);
  return { present: true, branch: head, dirty: st ? st.split('\n').length : 0, unpushed, merged, def };
}
function lastTouched(dir) {
  let t = 0;
  try { t = fs.statSync(dir).mtimeMs; } catch (_) {}
  try { for (const n of fs.readdirSync(dir)) { try { t = Math.max(t, fs.statSync(path.join(dir, n)).mtimeMs); } catch (_) {} } } catch (_) {}
  return t;
}
async function describe(dir, meta) {
  const rs = [];
  for (const r of meta.repos || []) rs.push(Object.assign({ name: r.name }, await repoState(path.join(dir, r.name), r.branch || meta.branch)));
  const present = rs.filter((r) => r.present);
  let state = 'clean';
  if (meta.archived) state = 'archived';
  else if (present.some((r) => r.dirty)) state = 'dirty';
  else if (present.some((r) => r.unpushed && !r.merged)) state = 'unpushed';
  return { slug: path.basename(dir), path: dir, id: meta.id, key: meta.key, title: meta.title, url: meta.url,
    source: meta.source, branch: meta.branch, createdAt: meta.created, archived: !!meta.archived,
    touched: lastTouched(dir), state, repos: rs, text: meta.text };
}
async function list() {
  const out = [];
  for (const d of taskDirs()) { const m = readMeta(d); if (m) out.push(await describe(d, m)); }
  out.sort((a, b) => (a.archived - b.archived) || (b.touched - a.touched));
  return { root: ROOT, tasks: out, repos: await repos(), candidates: repoCandidates(),
    jobs: [...JOBS.values()].slice(-10) };
}

// save each repo's branch into its base (refs/heads/<branch>), then remove the clones
async function archive(slug, force) {
  const { dir, meta } = bySlug(slug);
  if (meta.archived) return describe(dir, meta);
  for (const r of meta.repos || []) {
    const rd = path.join(dir, r.name); if (!isRepo(rd)) continue;
    const s = await repoState(rd, meta.branch);
    if (s.dirty && !force) throw new Error(r.name + ' has ' + s.dirty + ' uncommitted change(s) — commit or discard them first');
  }
  for (const r of meta.repos || []) {
    const rd = path.join(dir, r.name); if (!isRepo(rd)) continue;
    const base = path.join(REPOS, r.name);
    if (isWorktree(rd)) {                       // the branch already lives in the base repo
      await git(['-C', base, 'worktree', 'remove'].concat(force ? ['--force'] : []).concat([rd]));
      continue;
    }
    const br = (await gitOut(['-C', rd, 'rev-parse', '--abbrev-ref', 'HEAD'])) || meta.branch;
    if (isRepo(base)) await git(['-C', base, 'fetch', '-q', rd, '+refs/heads/' + br + ':refs/heads/' + meta.branch]);
    else throw new Error('base repo missing: repos/' + r.name + ' — cannot save the branch');
    fs.rmSync(rd, { recursive: true, force: true });
  }
  meta.archived = true; meta.archivedAt = Date.now(); writeMeta(dir, meta);
  return describe(dir, meta);
}
async function reopen(slug) {
  const { dir, meta } = bySlug(slug);
  for (const r of meta.repos || []) {
    const rd = path.join(dir, r.name); if (isRepo(rd)) continue;
    await cutClone(r.name, rd, r.branch || meta.branch);
  }
  meta.archived = false; delete meta.archivedAt; writeMeta(dir, meta); writeGuide(dir, meta);
  return describe(dir, meta);
}
// What the user typed into "Add repo": a base repo name, a git URL, or GitHub "owner/name".
// Anything but a base name becomes {url} (cloned into repos/ first when it is not there).
const GIT_URL = /^(https?:\/\/|ssh:\/\/|git@[\w.-]+:)\S+$/;
function repoRef(w) {
  if (typeof w === 'object' && w) return w;
  const s = String(w || '').trim().replace(/\.git$/, '');
  if (GIT_URL.test(s)) return { url: s };
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) return { url: 'https://github.com/' + s + '.git' };
  return s;
}
// names, or {url} of a GitHub repo (cloned into repos/ first when it is not there)
async function addRepos(slug, names) {
  const { dir, meta } = bySlug(slug);
  for (const w0 of (names || []).slice(0, 10)) {
    const w = repoRef(w0);
    if (typeof w === 'string' && !isRepo(path.join(REPOS, safeName(w))))
      throw new Error('no base repo "' + w + '": give owner/name or a git URL');
    const n = typeof w === 'object' ? await ensureBase(w.url) : w;
    if ((meta.repos || []).some((r) => r.name === n)) continue;
    meta.repos.push(await cutClone(n, path.join(dir, safeName(n)), repoBranch(path.join(REPOS, n), meta.key, meta.branch, meta.title, meta.type)));
    writeMeta(dir, meta);
  }
  writeMeta(dir, meta); writeGuide(dir, meta); return describe(dir, meta);
}
// fetch every clone of the task from the real remote (updates the merged / unpushed state)
async function refresh(slug) {
  const { dir, meta } = bySlug(slug);
  for (const r of meta.repos || []) { const rd = path.join(dir, r.name); if (isRepo(rd)) await gitOk(['-C', rd, 'fetch', '-q', 'origin']); }
  return describe(dir, meta);
}
// only archived tasks can be forgotten (their branches stay in the base repos)
function forget(slug) {
  const { dir, meta } = bySlug(slug);
  if (!meta.archived) throw new Error('archive the task first');
  fs.rmSync(dir, { recursive: true, force: true });
  for (const r of meta.repos || []) { const base = path.join(REPOS, r.name); if (isRepo(base)) gitOk(['-C', base, 'worktree', 'prune']); }
  return { ok: true };
}

// Keep repos/ fresh: fetch every base repo, and fast-forward its checked-out default branch when
// nothing is changed there (nobody should work in repos/, but do not clobber it if someone did).
const SYNC_MIN = Math.max(1, parseInt(process.env.WEB_REPOS_SYNC_MIN || '15', 10) || 15);
let syncing = false;
async function syncBases() {
  if (syncing) return; syncing = true;
  try {
    for (const r of await repos()) {
      if (!(await gitOk(['-C', r.path, 'fetch', '-q', '--prune', 'origin'], { timeout: 180000 }))) continue;
      const def = await defaultBranch(r.path);
      const cur = await gitOut(['-C', r.path, 'rev-parse', '--abbrev-ref', 'HEAD']);
      if (cur === def && !(await gitOut(['-C', r.path, 'status', '--porcelain', '--untracked-files=no'])))
        await gitOk(['-C', r.path, 'merge', '-q', '--ff-only', 'origin/' + def]);
    }
  } finally { syncing = false; }
}
let syncTimer = null;
// every generated task guide again, so tasks made before a change of the template get it too
function refreshGuides() {
  for (const d of taskDirs()) { const m = readMeta(d); if (m) writeGuide(d, m); }
}
function startSync() {
  if (syncTimer) return;
  try { refreshGuides(); } catch (_) {}
  const fill = setTimeout(() => fillLocal().catch(() => {}), 5000);
  if (fill.unref) fill.unref();
  const first = setTimeout(() => syncBases().catch(() => {}), 60000);
  if (first.unref) first.unref();
  syncTimer = setInterval(() => syncBases().catch(() => {}), SYNC_MIN * 60000);
  if (syncTimer.unref) syncTimer.unref();
}
// the repo folders of the task a session runs in (tasks/<slug>/), for the session's extra directories
function taskRepoDirs(cwd) {
  const meta = readMeta(cwd || '');
  if (!meta) return [];
  return (meta.repos || []).map((r) => path.join(cwd, r.name)).filter((d) => isRepo(d));
}

module.exports = { copyLocal, fillLocal, repoBranch, refreshGuides, syncBases, startSync, taskRepoDirs, isWorktree, list, open, archive, reopen, addRepos, refresh, forget, addRepo, slugify, remoteId, repoRef, ensureBase, TASKS, REPOS };
