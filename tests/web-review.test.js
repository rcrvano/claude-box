'use strict';
// scripts/web-review.js: PR review. The watcher lists PRs with gh (faked here), queues new PRs and
// new commits after a quiet time, starts one session per PR in its own checkout, and posts what the
// mode allows: nothing in "watch", a COMMENT review in "comment", an approve in "approve" (CI green,
// no sensitive files). Never twice, never past the reviewed commit, never the owner's own PR.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-review-'));
process.env.HOST_TZ = 'UTC';
process.env.WEB_REVIEW_FILE = path.join(TMP, 'web-review.json');
process.env.WEB_REVIEW_DIR = path.join(TMP, 'pr-review');
process.env.WEB_REVIEW_REPOS = path.join(TMP, 'repos');
const auto = require('../scripts/web-auto.js');
const rv = require('../scripts/web-review.js');
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const MON_10 = Date.UTC(2026, 11, 21, 10, 0);      // Monday 21 Dec 2026, 10:00 UTC
const min = (n) => n * 60000;
const REPO = 'acme/api';

// a fake box + GitHub: PRs per repo, facts per PR, sessions with a status each
function world() {
  const w = { t: MON_10, prs: { [REPO]: [] }, facts: {}, posts: [], approvals: [], started: [], status: {}, stopped: [], n: 0, dirHead: {}, calls: [] };
  const pr = (n, sha, extra) => Object.assign({ number: n, title: 'PR ' + n, author: { login: 'alex' }, isDraft: false, headRefOid: sha,
    updatedAt: new Date(w.t - min(30)).toISOString(), url: 'https://github.com/' + REPO + '/pull/' + n, baseRefName: 'main' }, extra || {});
  w.pr = pr;
  w.setPr = (n, sha, extra) => {
    const list = w.prs[REPO].filter((p) => p.number !== n);
    list.push(pr(n, sha, extra)); w.prs[REPO] = list;
    w.facts[n] = Object.assign({ state: 'OPEN', headRefOid: sha, author: { login: (extra && extra.author && extra.author.login) || 'alex' },
      files: [{ path: 'src/app.js' }], statusCheckRollup: [{ conclusion: 'SUCCESS' }] }, w.facts[n] && w.facts[n].keep ? w.facts[n] : {});
    w.facts[n].headRefOid = sha;
  };
  w.run = async (cmd, args, o) => {
    o = o || {}; w.calls.push([cmd].concat(args).join(' '));
    if (cmd === 'git') {
      if (args[0] === 'clone') { fs.mkdirSync(path.join(args[args.length - 1], '.git'), { recursive: true }); return ''; }
      if (args[2] === 'rev-parse') return w.dirHead[args[1]] + '\n';
      return '';
    }
    if (args[0] === 'api' && args[1] === 'user') return 'me\n';
    if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(w.prs[args[3]] || []);
    if (args[0] === 'pr' && args[1] === 'checkout') { const p = w.prs[REPO].find((x) => String(x.number) === args[2]); w.dirHead[o.cwd] = p.headRefOid; return ''; }
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(w.facts[+args[2]]);
    if (args[0] === 'api' && args[2] === 'POST') { const body = JSON.parse(o.input); w.posts.push({ path: args[3], body }); return JSON.stringify({ html_url: 'https://github.com/x/review/' + w.posts.length }); }
    if (args[0] === 'pr' && args[1] === 'review') { w.approvals.push({ n: +args[2], body: args[args.indexOf('--body') + 1] }); return ''; }
    throw new Error('unexpected ' + cmd + ' ' + args.join(' '));
  };
  w.deps = {
    apiNew: async (o) => { const token = 'tok' + (++w.n); w.started.push(Object.assign({ token }, o)); w.status[token] = { state: 'running', live: true }; return { token, cid: 'c' + w.n }; },
    apiStatus: async (token) => { if (!w.status[token]) throw new Error('unknown session'); return w.status[token]; },
    stop: async (token) => { w.stopped.push(token); },
    slotAt: auto.slotAt,
  };
  w.reset = () => {
    try { fs.unlinkSync(process.env.WEB_REVIEW_FILE); } catch (_) {}
    fs.rmSync(process.env.WEB_REVIEW_DIR, { recursive: true, force: true });
    rv.init(w.deps, { now: () => w.t, noTimer: true, run: w.run });
  };
  // the session of a PR writes its result and goes idle
  w.finish = (n, result, cost) => {
    const s = w.started.filter((x) => x.cwd.endsWith('-' + n)).pop();
    fs.mkdirSync(path.join(s.cwd, '.review'), { recursive: true });
    fs.writeFileSync(path.join(s.cwd, '.review', 'result.json'), JSON.stringify(Object.assign({ pr: n, repo: REPO, sha: w.dirHead[s.cwd] }, result)));
    w.status[s.token] = { state: 'idle', live: true, last: 'Reviewed.', cost: cost == null ? 0.25 : cost };
    return s;
  };
  w.pr0 = (n) => rv.list().prs.find((p) => p.number === n);
  w.reset();
  return w;
}
const HIGH = { severity: 'high', source: 'code-review', file: 'src/app.js', line: 12, title: 'Retry loop has no upper bound', body: 'It never stops.' };
const LOW = { severity: 'low', source: 'code-review', file: 'src/app.js', line: 3, title: 'Name could be clearer', body: 'Nit.' };

async function setup(w, mode, opts) {
  w.setPr(1, 'aaa1111');                                   // open before the start: baseline
  await rv.saveSettings(Object.assign({ enabled: true, repos: [REPO], mode, skill: 'pr-review', level: 'high' }, opts || {}));
  await rv.scan();
}

test('settings are checked; a repo needs to be picked to switch on', async () => {
  assert.throws(() => rv.cleanSettings({ enabled: true, repos: [] }), /at least one repository/);
  const s = rv.cleanSettings({ enabled: true, repos: ['https://github.com/acme/api.git', 'bad repo', 'acme/web'], skill: 'nope', level: 'xhigh', every: 7, mode: 'approve', from: '9:00', to: 'x' });
  assert.deepStrictEqual(s.repos, ['acme/api', 'acme/web']);
  assert.strictEqual(s.skill, 'pr-review', 'unknown skill keeps the default');
  assert.strictEqual(s.level, 'xhigh');
  assert.strictEqual(s.every, 15, 'unknown interval keeps the default');
  assert.strictEqual(s.mode, 'approve');
  assert.strictEqual(s.from, '9:00'); assert.strictEqual(s.to, '');
});

test('helpers: CI state, sensitive files, what blocks', () => {
  assert.strictEqual(rv.ciState([]), 'none');
  assert.strictEqual(rv.ciState([{ conclusion: 'SUCCESS' }, { state: 'SUCCESS' }]), 'green');
  assert.strictEqual(rv.ciState([{ conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS', conclusion: '' }]), 'pending');
  assert.strictEqual(rv.ciState([{ conclusion: 'FAILURE' }, { status: 'IN_PROGRESS' }]), 'failing');
  assert.deepStrictEqual(rv.sensitiveFiles([{ path: 'src/a.js' }, { path: 'db/migrations/001.sql' }, { path: 'deploy/values.yaml' }, { path: '.env.example' }, { path: 'Dockerfile' }]),
    ['db/migrations/001.sql', 'deploy/values.yaml', '.env.example', 'Dockerfile']);
  const p = rv.plan({ findings: [HIGH, LOW, Object.assign({}, HIGH, { title: 'Habit', source: 'habits' })] }, new Set());
  assert.strictEqual(p.blocking.length, 1, 'habits never block'); assert.strictEqual(p.all.length, 3);
  assert.strictEqual(rv.plan({ findings: [HIGH] }, new Set([rv.fingerprint(HIGH)])).toPost.length, 0, 'posted ones are not posted again');
});

test('scan: baseline, skips, a new PR waits for a quiet author, then one session in its checkout', async () => {
  const w = world();
  w.setPr(9, 'ddd', { isDraft: true }); w.setPr(8, 'eee', { author: { login: 'me' } }); w.setPr(7, 'fff', { author: { login: 'dependabot[bot]', is_bot: true } });
  await setup(w, 'watch');
  assert.strictEqual(w.pr0(1).status, 'baseline');
  assert.deepStrictEqual(rv.list().skipped.map((s) => s.why).sort(), ['Bot', 'Draft', 'Your own PR']);
  w.setPr(2, 'bbb2222', { updatedAt: new Date(w.t).toISOString() });   // a fresh push
  await rv.scan(); await rv.tick();
  assert.strictEqual(w.pr0(2).status, 'waiting', 'the author pushed just now');
  assert.strictEqual(w.started.length, 0);
  w.t += min(rv.QUIET_MIN);
  await rv.tick();
  assert.strictEqual(w.pr0(2).status, 'running');
  assert.strictEqual(w.started.length, 1, 'baseline PR 1 is not reviewed');
  const s = w.started[0];
  assert.ok(s.cwd.endsWith(path.join('pr-review', 'acme-api-2')), s.cwd);
  assert.strictEqual(s.mode, 'auto');
  assert.match(s.prompt, /pr-review skill in --auto mode at level high/);
  assert.match(s.prompt, /bbb2222/); assert.match(s.prompt, /Do NOT post/);
  assert.strictEqual(s.title, 'Review api#2');
});

test('watch mode: a finished review posts nothing and says what it would do', async () => {
  const w = world();
  await setup(w, 'watch');
  w.setPr(2, 'bbb2222'); await rv.scan(); await rv.tick();
  w.finish(2, { verdict: 'changes', summary: 'One real bug.', findings: [HIGH, LOW] });
  await rv.tick();
  const p = w.pr0(2);
  assert.strictEqual(p.status, 'done');
  assert.strictEqual(p.last.verdict, 'changes');
  assert.deepStrictEqual(p.last.would, { action: 'comment', count: 1 });
  assert.strictEqual(p.last.cost, 0.25);
  assert.strictEqual(w.posts.length + w.approvals.length, 0, 'watch mode never posts');
  assert.strictEqual(rv.list().attention, 1);
  rv.markSeen(p.ref); assert.strictEqual(rv.list().attention, 0);
  // the owner posts it by hand
  await rv.postNow(p.ref, 'comment');
  assert.strictEqual(w.posts.length, 1);
  assert.strictEqual(w.posts[0].body.event, 'COMMENT');
  assert.strictEqual(w.posts[0].body.comments[0].path, 'src/app.js');
  await assert.rejects(rv.postNow(p.ref, 'comment'), /Nothing new to post/);
});

test('comment mode posts the high findings once; new commits get an incremental re-review', async () => {
  const w = world();
  await setup(w, 'comment', { skill: 'code-review', level: 'medium' });
  w.setPr(2, 'bbb2222'); await rv.scan(); await rv.tick();
  assert.match(w.started[0].prompt, /\/code-review medium/);
  assert.match(w.started[0].prompt, /origin\/main/);
  w.finish(2, { verdict: 'changes', summary: 'Bug.', findings: [HIGH, LOW] });
  await rv.tick();
  assert.strictEqual(w.posts.length, 1);
  assert.strictEqual(w.posts[0].body.comments.length, 1, 'only the high one');
  assert.ok(w.pr0(2).last.posted.url);
  // new commits: the same issue still there is not posted again
  w.setPr(2, 'ccc3333'); w.t += min(15); await rv.scan(); await rv.tick();
  const s2 = w.started[1];
  assert.match(s2.prompt, /re-review after new commits/); assert.match(s2.prompt, /git diff bbb2222\.\.HEAD/);
  assert.match(s2.prompt, /Retry loop has no upper bound/);
  w.finish(2, { verdict: 'changes', summary: 'Still there.', findings: [HIGH] });
  await rv.tick();
  assert.strictEqual(w.posts.length, 1, 'never twice');
  assert.strictEqual(w.pr0(2).last.would.action, 'none');
  assert.strictEqual(w.pr0(2).reviews.length, 2);
});

test('approve mode: approves when clean and green; waits for pending CI; never with sensitive files', async () => {
  const w = world();
  await setup(w, 'approve');
  w.setPr(2, 'bbb2222'); await rv.scan(); await rv.tick();
  w.finish(2, { verdict: 'ok', summary: 'Fine.', findings: [LOW] });
  await rv.tick();
  assert.strictEqual(w.approvals.length, 1);
  assert.strictEqual(w.pr0(2).last.posted.action, 'approve');
  // pending CI: approve on a later scan once green
  w.setPr(3, 'ggg'); w.facts[3].statusCheckRollup = [{ status: 'IN_PROGRESS' }];
  await rv.scan(); await rv.tick();
  w.finish(3, { verdict: 'ok', summary: 'Fine.', findings: [] }); await rv.tick();
  assert.strictEqual(w.approvals.length, 1);
  assert.strictEqual(w.pr0(3).last.note, 'Approves when CI is green');
  w.facts[3].statusCheckRollup = [{ conclusion: 'SUCCESS' }];
  await rv.scan();
  assert.strictEqual(w.approvals.length, 2);
  // a migration in the diff: no approve
  w.setPr(4, 'hhh'); w.facts[4].files = [{ path: 'db/migrations/002.sql' }];
  await rv.scan(); await rv.tick();
  w.finish(4, { verdict: 'ok', summary: 'Fine.', findings: [] }); await rv.tick();
  assert.strictEqual(w.approvals.length, 2);
  assert.match(w.pr0(4).last.would.note, /migrations.*no automatic approve/);
});

test('never past the reviewed commit; new commits during a review cut it and queue again', async () => {
  const w = world();
  await setup(w, 'comment');
  w.setPr(2, 'bbb2222'); await rv.scan(); await rv.tick();
  const tok = w.started[0].token;
  w.setPr(2, 'ccc3333'); await rv.scan();
  assert.deepStrictEqual(w.stopped, [tok]);
  assert.strictEqual(w.pr0(2).status, 'waiting');
  assert.strictEqual(w.pr0(2).reviews[0].state, 'outdated');
  // a result for an old commit is refused at post time
  w.t += min(15); await rv.tick();
  w.facts[2].headRefOid = 'zzz9999';         // pushed again between the review and the post
  w.finish(2, { verdict: 'changes', summary: 'Bug.', findings: [HIGH] });
  await rv.tick();
  assert.strictEqual(w.posts.length, 0);
  assert.match(w.pr0(2).last.postError, /new commits since this review/);
});

test('errors, the parallel limit, restart, skip and review now; sessions hidden from the sidebar', async () => {
  const w = world();
  await setup(w, 'watch');
  for (const n of [2, 3, 4, 5]) w.setPr(n, 'sha' + n);
  await rv.scan(); await rv.tick();
  assert.strictEqual(rv.list().running, rv.MAX_PARALLEL, 'at most 3 at once');
  assert.strictEqual(w.pr0(5).status, 'waiting');
  await assert.rejects(rv.reviewNow(w.pr0(5).ref), /slots are busy/);
  // a session that ends without a result
  const s2 = w.started.find((x) => x.cwd.endsWith('-2'));
  w.status[s2.token] = { state: 'idle', live: true, last: 'I could not check out the code.' };
  await rv.tick();
  assert.strictEqual(w.pr0(2).status, 'error');
  assert.match(w.pr0(2).error, /could not check out/);
  // sidebar rows of review sessions are hidden
  const rows = rv.decorate([{ token: s2.token }, { token: 'other' }]);
  assert.strictEqual(rows[0].schedQuiet, true); assert.strictEqual(rows[0].reviewRef, REPO + '#2');
  assert.strictEqual(rows[1].schedQuiet, undefined);
  assert.strictEqual(w.pr0(5).status, 'running', 'the freed slot starts the next one');
  // skip
  rv.setPaused(w.pr0(1).ref, true); assert.strictEqual(w.pr0(1).status, 'paused');
  // restart: running ones go back to the queue
  rv.init(w.deps, { now: () => w.t, noTimer: true, run: w.run });
  assert.strictEqual(rv.list().running, 0);
  assert.strictEqual(w.pr0(3).status, 'waiting');
  assert.strictEqual(w.pr0(1).status, 'paused');
  await rv.reviewNow(w.pr0(1).ref);
  assert.strictEqual(w.pr0(1).status, 'running');
  assert.strictEqual(w.pr0(1).why, 'Asked by you');
});

test('closed PRs leave the queue; scans follow the hours; routes', async () => {
  const w = world();
  await setup(w, 'watch', { every: 15, from: '09:00', to: '20:00', weekdays: true });
  w.setPr(2, 'bbb'); await rv.scan();
  w.prs[REPO] = w.prs[REPO].filter((p) => p.number !== 2);
  await rv.scan();
  assert.strictEqual(w.pr0(2).closed, true);
  assert.strictEqual(w.pr0(2).status, 'closed');
  // a scan runs once per slot
  const before = w.calls.filter((c) => c.startsWith('gh pr list')).length;
  w.t += min(15); await rv.tick(); await rv.tick();
  assert.strictEqual(w.calls.filter((c) => c.startsWith('gh pr list')).length, before + 1);
  w.t = Date.UTC(2026, 11, 21, 21, 0); await rv.tick();
  assert.strictEqual(w.calls.filter((c) => c.startsWith('gh pr list')).length, before + 1, 'no scans after 20:00');
  // routes
  const call = (p, method, body) => new Promise((res) => {
    const req = { method, url: p }, out = {};
    rv.route(p, req, { writeHead() {}, end() {} }, (_r, _n, cb) => cb(body), (_res, code, o) => { out.code = code; out.o = o; res(out); });
  });
  let r = await call('/review', 'GET'); assert.strictEqual(r.code, 200); assert.strictEqual(r.o.settings.mode, 'watch');
  r = await call('/review/settings', 'POST', { mode: 'comment' }); assert.strictEqual(r.o.ok, true); assert.strictEqual(r.o.settings.mode, 'comment');
  r = await call('/review/now', 'POST', { ref: 'nope#1' }); assert.strictEqual(r.code, 400);
  r = await call('/review/nothing', 'POST', {}); assert.strictEqual(r.code, 404);
});
