'use strict';
// Task workspaces (scripts/web-tasks.js) against throwaway git repos: a bare "remote", a base
// clone in repos/, then the full lifecycle create -> commit -> archive -> reopen -> forget.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// the test repos are throwaway: never sign their commits (a global commit.gpgsign with a hardware
// key would ask for a PIN and fail here)
Object.assign(process.env, { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false',
  GIT_CONFIG_KEY_1: 'tag.gpgsign', GIT_CONFIG_VALUE_1: 'false' });
const W = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-tasks-'));
process.env.WORKSPACE_DIR = path.join(W, 'ws');
fs.mkdirSync(process.env.WORKSPACE_DIR);
// no commit signing in the throwaway repos (a host config may sign with a hardware key)
const G = (args, cwd) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, encoding: 'utf8',
  env: Object.assign({}, process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }) }).trim();

// remote with one commit on main
const remote = path.join(W, 'remote.git');
G(['init', '-q', '--bare', '-b', 'main', remote]);
const seed = path.join(W, 'seed');
G(['clone', '-q', remote, seed]);
fs.writeFileSync(path.join(seed, 'README.md'), 'hello\n');
G(['add', '.'], seed); G(['commit', '-q', '-m', 'init'], seed); G(['push', '-q', 'origin', 'HEAD:main'], seed);
// an existing workspace folder that becomes a base repo via {from}
G(['clone', '-q', remote, path.join(process.env.WORKSPACE_DIR, 'api.develop')]);

const tasks = require('../scripts/web-tasks.js');
const until = async (f) => { for (let i = 0; i < 100; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error('timeout'); };

test('slugify: key + title, unicode, no leading dots', () => {
  assert.strictEqual(tasks.slugify('PROJ-123', 'Paging for /v1/items!'), 'PROJ-123-paging-for-v1-items');
  assert.strictEqual(tasks.slugify('', 'Починить алерты Grafana'), 'починить-алерты-grafana');
  assert.strictEqual(tasks.slugify('', '...'), 'task');
});

test('lifecycle: base repo, open, commit, archive, reopen, forget', async () => {
  const l0 = await tasks.list();
  assert.deepStrictEqual(l0.candidates, ['api.develop']);
  const j = tasks.addRepo({ from: 'api.develop' });                 // ".develop" suffix dropped
  assert.strictEqual(j.name, 'api');
  await until(() => j.state !== 'running');
  assert.strictEqual(j.state, 'done', j.error);
  const base = path.join(tasks.REPOS, 'api');
  assert.strictEqual(G(['remote', 'get-url', 'origin'], base), remote);   // real remote, not the folder

  const t = await tasks.open({ key: 'proj-123', title: 'Paging', url: 'https://jira/PROJ-123', repos: ['api'] });
  assert.strictEqual(t.created, true); assert.deepStrictEqual(t.errors, []);
  assert.strictEqual(t.slug, 'PROJ-123-paging'); assert.strictEqual(t.id, 'PROJ-123');
  const clone = path.join(t.path, 'api');
  assert.strictEqual(G(['rev-parse', '--abbrev-ref', 'HEAD'], clone), 'feature/PROJ-123');   // the reviewers' naming
  assert.strictEqual(G(['remote', 'get-url', 'origin'], clone), remote);
  assert.strictEqual(t.state, 'clean');                                  // nothing new yet
  assert.ok(tasks.isWorktree(clone), 'a worktree of the base repo, not a copy');
  assert.match(G(['worktree', 'list'], base), /feature\/PROJ-123/);
  const guide = fs.readFileSync(path.join(t.path, 'CLAUDE.md'), 'utf8');
  assert.match(guide, /`api\/`: repository api, branch `feature\/PROJ-123`/);
  assert.match(guide, /never edit, commit or check out branches there/);
  assert.match(guide, /call vault_list first[\s\S]*vault_request/, 'the guide points at the Vault for credentials');
  assert.match(guide, /kb_search \/ kb_read[\s\S]*environments \(dev, stage, prod\)[\s\S]*deploying or touching production/, 'and at the knowledge base, for more than drafts');
  // a guide written by an older template is brought up to date on start; a hand-written one is left alone
  fs.writeFileSync(path.join(t.path, 'CLAUDE.md'), guide.split('Tools of this box')[0]);
  tasks.refreshGuides();
  assert.match(fs.readFileSync(path.join(t.path, 'CLAUDE.md'), 'utf8'), /vault_list/);
  assert.deepStrictEqual(tasks.taskRepoDirs(t.path), [clone]);           // the session's extra directories
  assert.deepStrictEqual(tasks.taskRepoDirs(path.join(t.path, 'api')), []);

  const again = await tasks.open({ key: 'PROJ-123', title: 'whatever' });     // same id -> same task
  assert.strictEqual(again.created, false); assert.strictEqual(again.slug, t.slug);

  fs.writeFileSync(path.join(clone, 'a.txt'), 'x');
  let d = (await tasks.list()).tasks[0];
  assert.strictEqual(d.state, 'dirty');
  await assert.rejects(tasks.archive(t.slug), /uncommitted/);
  G(['add', '.'], clone); G(['commit', '-q', '-m', 'work'], clone);
  assert.strictEqual(G(['log', '-1', '--format=%s', 'feature/PROJ-123'], base), 'work');   // shared history: in the base at once
  d = (await tasks.list()).tasks[0];
  assert.strictEqual(d.state, 'unpushed'); assert.strictEqual(d.repos[0].unpushed, 1);

  const a = await tasks.archive(t.slug);
  assert.strictEqual(a.state, 'archived');
  assert.ok(!fs.existsSync(clone)); assert.ok(fs.existsSync(path.join(t.path, '.task.json')));
  assert.strictEqual(G(['log', '-1', '--format=%s', 'feature/PROJ-123'], base), 'work');   // branch kept in base

  const r = await tasks.reopen(t.slug);
  assert.strictEqual(r.archived, false);
  assert.strictEqual(G(['log', '-1', '--format=%s'], clone), 'work');
  assert.strictEqual(G(['rev-parse', '--abbrev-ref', 'HEAD'], clone), 'feature/PROJ-123');

  assert.throws(() => tasks.forget(t.slug), /archive the task first/);
  await tasks.archive(t.slug);
  tasks.forget(t.slug);
  assert.ok(!fs.existsSync(t.path));
});

test('a title equal to the key does not repeat in the folder name', async () => {
  const t = await tasks.open({ key: 'PROJ-456', title: 'PROJ-456' });
  assert.strictEqual(t.slug, 'PROJ-456');
});

test('tasks without a Jira key get a local id; unknown repos are reported, not fatal', async () => {
  const t = await tasks.open({ title: 'Fix grafana alerts', repos: ['nope'] });
  assert.match(t.id, /^local:fix-grafana-alerts$/);
  assert.strictEqual(t.errors.length, 1);
  await assert.rejects(tasks.open({}), /title or a key/);
});

test.after(() => fs.rmSync(W, { recursive: true, force: true }));

test('a repo picked by URL: remotes compare by host/owner/name, a bad URL is reported, not cloned', async () => {
  assert.strictEqual(tasks.remoteId('https://x:tok@github.com/Org/Repo.git'), 'github.com/org/repo');
  assert.strictEqual(tasks.remoteId('git@github.com:org/repo'), 'github.com/org/repo');
  const t = await tasks.open({ title: 'url repo check', repos: [{ url: 'file:///etc' }] });
  assert.strictEqual(t.errors.length, 1);
  assert.match(t.errors[0], /unsupported git URL/);
  assert.strictEqual((t.repos || []).length, 0);
});

test('branch rules come from each repo\'s own CLAUDE.md (repos differ): pinned line, templates, default', async () => {
  // a second base repo whose CLAUDE.md pins the convention exactly
  G(['clone', '-q', remote, path.join(process.env.WORKSPACE_DIR, 'api2.develop')]);
  const j2 = tasks.addRepo({ from: 'api2.develop' });
  await until(() => j2.state !== 'running');
  const repo2 = path.join(tasks.REPOS, 'api2');
  fs.writeFileSync(path.join(repo2, 'CLAUDE.md'), '# api2 rules\nbranch-template: hotfix/{KEY}\n');
  G(['add', 'CLAUDE.md'], repo2); G(['commit', '-q', '-m', 'rules'], repo2);   // committed, like a real repo
  // a third base repo whose CLAUDE.md declares templates in the guidelines prose style
  G(['clone', '-q', remote, path.join(process.env.WORKSPACE_DIR, 'api3.develop')]);
  const j3 = tasks.addRepo({ from: 'api3.develop' });
  await until(() => j3.state !== 'running');
  const repo3 = path.join(tasks.REPOS, 'api3');
  fs.writeFileSync(path.join(repo3, 'CLAUDE.md'), '# api3\nBranch naming: `feature/<KEY>-<desc>`, `bugfix/<KEY>-<desc>` from develop.\n');
  G(['add', 'CLAUDE.md'], repo3); G(['commit', '-q', '-m', 'rules'], repo3);

  const pin = await tasks.open({ key: 'PROJ-990', title: 'Pinned', repos: ['api2'] });
  assert.strictEqual(G(['rev-parse', '--abbrev-ref', 'HEAD'], path.join(pin.path, 'api2')), 'hotfix/PROJ-990', 'the pinned branch-template wins');
  const tmpl = await tasks.open({ key: 'PROJ-991', title: 'Templates', repos: ['api3'] });
  assert.strictEqual(G(['rev-parse', '--abbrev-ref', 'HEAD'], path.join(tmpl.path, 'api3')), 'feature/PROJ-991-templates', 'feature wins for a non-bug, with the description its template asks for');
  const none = await tasks.open({ key: 'PROJ-992', title: 'No rules', repos: ['api'] });   // api has no CLAUDE.md rules
  assert.strictEqual(G(['rev-parse', '--abbrev-ref', 'HEAD'], path.join(none.path, 'api')), 'feature/PROJ-992', 'the default when the repo states nothing');
  for (const tk of [pin, tmpl, none]) { try { tasks.forget(tk.slug); } catch (_) {} }
});

test('branch naming: feature/<KEY> for jira tasks, slug for manual ones; late-added repos too', async () => {
  const base2 = path.join(tasks.REPOS, 'api');
  const tJ = await tasks.open({ key: 'PROJ-999', title: 'Branch naming', repos: ['api'] });
  const cJ = path.join(tJ.path, 'api');
  assert.strictEqual(G(['rev-parse', '--abbrev-ref', 'HEAD'], cJ), 'feature/PROJ-999', 'jira task: feature/<KEY> from the start');
  // a repo added AFTER the task was created lands on the same feature branch
  const tJ2 = await tasks.open({ key: 'PROJ-998', title: 'No repos yet' });
  await tasks.addRepos(tJ2.slug, ['api']);
  const cJ2 = path.join(tJ2.path, 'api');
  assert.strictEqual(G(['rev-parse', '--abbrev-ref', 'HEAD'], cJ2), 'feature/PROJ-998', 'late-added repo: same feature branch');
  // a manual task (no jira key) keeps the folder-slug branch, as before
  const tM = await tasks.open({ title: 'Manual task no key', repos: ['api'] });
  const cM = path.join(tM.path, 'api');
  const brM = G(['rev-parse', '--abbrev-ref', 'HEAD'], cM);
  assert.ok(brM === tM.slug || brM.startsWith(tM.slug + '-'), 'manual task: the slug branch, unchanged behavior: ' + brM);
  // the guide tells the agent which branch the task works on
  const guide = fs.readFileSync(path.join(tJ.path, 'CLAUDE.md'), 'utf8');
  assert.match(guide, /branch `feature\/PROJ-999`/);
  // cleanup: forget the three tasks (their worktrees + branches stay in the base repo)
  for (const tk of [tJ, tJ2, tM]) { try { tasks.forget(tk.slug); } catch (_) {} }
});

test('repos/ stays fresh: fetch + fast-forward of the default branch; a guide someone rewrote is kept', async () => {
  const base = path.join(tasks.REPOS, 'api');
  fs.writeFileSync(path.join(seed, 'NEW.md'), 'new\n');
  G(['add', '.'], seed); G(['commit', '-q', '-m', 'upstream change'], seed); G(['push', '-q', 'origin', 'HEAD:main'], seed);
  await tasks.syncBases();
  assert.strictEqual(G(['log', '-1', '--format=%s'], base), 'upstream change');
  const t = await tasks.open({ title: 'Second task', repos: ['api'] });
  assert.ok(fs.existsSync(path.join(t.path, 'api', 'NEW.md')), 'new tasks start from the fresh default branch');
  fs.writeFileSync(path.join(t.path, 'CLAUDE.md'), '# my own notes\n');
  await tasks.addRepos(t.slug, ['api']);
  assert.strictEqual(fs.readFileSync(path.join(t.path, 'CLAUDE.md'), 'utf8'), '# my own notes\n');
});

test('Add repo input: base name, owner/name and URLs; an unknown bare name is refused', async () => {
  assert.strictEqual(tasks.repoRef('api'), 'api');
  assert.deepStrictEqual(tasks.repoRef(' acme/widgets '), { url: 'https://github.com/acme/widgets.git' });
  assert.deepStrictEqual(tasks.repoRef('git@github.com:acme/widgets.git'), { url: 'git@github.com:acme/widgets' });
  assert.deepStrictEqual(tasks.repoRef('https://github.com/acme/widgets'), { url: 'https://github.com/acme/widgets' });
  assert.deepStrictEqual(tasks.repoRef({ url: 'x' }), { url: 'x' });
  const t = await tasks.open({ title: 'add repo input', repos: [] });
  await assert.rejects(tasks.addRepos(t.slug, ['no-such-repo']), /no base repo "no-such-repo": give owner\/name or a git URL/);
  await assert.rejects(tasks.addRepos(t.slug, [{ url: 'file://' + remote }]), /unsupported git URL/);
  const ok = await tasks.addRepos(t.slug, ['api']);
  assert.deepStrictEqual(ok.repos.map((r) => r.name), ['api']);
});

test('local files: an ignored .env of the base copy goes into new worktrees, .worktreeinclude picks more', async () => {
  const base = path.join(tasks.REPOS, 'api');
  fs.appendFileSync(path.join(base, '.git', 'info', 'exclude'), '.env\n.env.test\nconfig/*.local.json\n');
  fs.writeFileSync(path.join(base, '.env'), 'A=1\n', { mode: 0o600 });
  fs.writeFileSync(path.join(base, 'README.md'), 'a tracked file, never copied over\n');
  const t = await tasks.open({ title: 'local env', repos: ['api'] });
  const wt = path.join(t.path, 'api');
  assert.strictEqual(fs.readFileSync(path.join(wt, '.env'), 'utf8'), 'A=1\n');
  assert.strictEqual(fs.statSync(path.join(wt, '.env')).mode & 0o777, 0o600, 'the mode is kept');
  assert.strictEqual(fs.readFileSync(path.join(wt, 'README.md'), 'utf8'), 'hello\n', 'tracked files come from git');
  assert.ok(!fs.existsSync(path.join(wt, '.env.test')), 'without .worktreeinclude only .env');
  // .worktreeinclude: more files, globs; never a tracked file, never over one already there
  fs.writeFileSync(path.join(base, '.worktreeinclude'), '# local files\n.env\n.env.test\nconfig/*.local.json\nREADME.md\n../outside\n');
  fs.writeFileSync(path.join(base, '.env.test'), 'T=1\n');
  fs.mkdirSync(path.join(base, 'config'), { recursive: true });
  fs.writeFileSync(path.join(base, 'config', 'db.local.json'), '{}');
  fs.writeFileSync(path.join(wt, '.env'), 'MINE=1\n');
  assert.deepStrictEqual((await tasks.copyLocal(base, wt)).sort(), ['.env.test', 'config/db.local.json']);
  assert.strictEqual(fs.readFileSync(path.join(wt, '.env'), 'utf8'), 'MINE=1\n', 'a file already there stays');
  // tasks opened before the file was in the base copy get it at the next start
  fs.rmSync(path.join(wt, '.env.test'));
  await tasks.fillLocal();
  assert.ok(fs.existsSync(path.join(wt, '.env.test')));
  assert.match(fs.readFileSync(path.join(t.path, 'CLAUDE.md'), 'utf8'), /env_check \{path\}/);
  for (const f of ['.env', '.env.test', '.worktreeinclude']) fs.rmSync(path.join(base, f));
  fs.rmSync(path.join(base, 'config'), { recursive: true });
  G(['checkout', '-q', '--', 'README.md'], base);
  await tasks.archive(t.slug);                                          // copied files are ignored: still clean
  tasks.forget(t.slug);
});

test('repoBranch: rules in .claude/CLAUDE.md, <ticket-id> templates, a description, fix/ for bugs', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-'));
  fs.mkdirSync(path.join(d, '.claude'));
  fs.writeFileSync(path.join(d, '.claude', 'CLAUDE.md'), [
    'All branches MUST follow this naming convention: `<type>/<ticket-id>-<short-description>`',
    '- **Feature branches**: `feat/<ticket-id>-<short-description>` - merge target: `main`',
    '  - Example: `feat/PROJ-1858-add-ton-support`',
    '- **Bug-fix branches**: `fix/<ticket-id>-<short-description>`',
    '- **Hot-fix branches**: `hotfix/<ticket-id>-<short-description>`',
    '- Docs: `docs/<short-description>`', 'See https://example.com/PROJ-1 for more.'].join('\n'));
  const rb = tasks.repoBranch;
  assert.strictEqual(rb(d, 'PROJ-2435', 's', 'Sui wrong error code'), 'fix/PROJ-2435-sui-wrong-error-code');
  assert.strictEqual(rb(d, 'PROJ-2465', 's', 'validate email addresses for signup and invite forms'), 'feat/PROJ-2465-validate-email-addresses-for-signup');
  assert.strictEqual(rb(d, 'PROJ-7', 's', 'Add a page', 'Bug'), 'fix/PROJ-7-add-a-page', 'the issue type beats the title');
  assert.strictEqual(rb(d, 'PROJ-8', 's', 'PROJ-8 fix: crash', 'Story'), 'feat/PROJ-8-fix-crash', 'the key is not repeated');
  assert.strictEqual(rb(d, '', 'my-slug', 'whatever'), 'my-slug', 'a manual task keeps its slug');
  assert.strictEqual(rb(d, 'PROJ-9', 's', 'TON transaction status intermittently returns 500'), 'fix/PROJ-9-ton-transaction-status-intermittently', 'cut at a whole word');
  // examples only, no placeholders
  fs.rmSync(path.join(d, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(d, 'CONTRIBUTING.md'), 'e.g. `bugfix/PROJ-1-broken-login` or `feature/PROJ-2`\n');
  assert.strictEqual(rb(d, 'PROJ-3', 's', 'Login fails on Safari'), 'bugfix/PROJ-3-login-fails-on-safari');
  assert.strictEqual(rb(d, 'PROJ-4', 's', 'New dashboard'), 'feature/PROJ-4', 'feature/<KEY> without a description, as its example');
  fs.rmSync(d, { recursive: true, force: true });
});
