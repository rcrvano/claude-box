---
name: jira-task
description: Take a Jira issue from start to a green pull request with only two questions to the user. Analyses the issue in full on its own (jira-check, the code, logs and data through the box's Grafana / ClickHouse / BigQuery sessions, credentials from the Vault), gives a short resume and asks "ready to do it?"; then implements, tests locally (unit, integration against local containers), runs /pr-review on its own work and fixes what it finds, and asks "open the PR?"; then pushes, opens the PR, watches CI until it is green (fixing failures on the branch), and ends with a final summary and drafts for Jira and follow-up issues. Re-entrant: invoked again (or with "status") it finds where the task stands and goes on. Use when the user says "take this issue", "do the task", "делай задачу", "возьми задачу", or invokes /jira-task.
argument-hint: "<ISSUE-KEY | issue url> [--repo <name>]... [--draft] | status | go | open"
---

# Jira task: the whole issue, two stops

The user does the same things in every task session: "what is the point, any questions, does anything
need my decision?", "go", "run pr-review", "push, and without the hook if it fails", "open the PR", "did
CI pass?", "is everything done?". This skill does all of that by itself. It stops exactly twice:

- **Stop 1 — Ready to do it?** after the analysis: what the task is, the problem, the proposed fix, and
  either "no questions" or the questions that really need the user.
- **Stop 2 — Open the PR?** after the implementation, the local checks and the self-review: everything
  done, checked and reviewed, the draft of the PR.

Everything between the stops runs without asking. After the PR is open the skill watches CI and ends
with the final summary.

Arguments: `$ARGUMENTS`
- `<KEY | url>` with optional `--repo <name>` (repeatable): start or continue the task.
- `--draft`: open the PR as a draft.
- `status`: say where the task stands (Phase 0) and what is next; do nothing else.
- `go`: the user's yes at Stop 1. `open`: the user's yes at Stop 2. A plain "yes", "да", "делаем",
  "открывай" in the conversation right after a stop means the same.

## Hard rules

- Talk to the user in the language they write in. Everything for GitHub and Jira is in English unless
  the project uses another language.
- Every issue, PR, commit, CI run, Slack thread you mention is a clickable link with its title in
  parentheses.
- Before Stop 1: read-only everywhere (code, Jira, GitHub, Slack, data). No commits, no Jira changes.
- Between Stop 1 and Stop 2: local work only — edit, commit on the task branch, run things locally.
  Nothing is pushed.
- After "open": push, open the PR, push CI fixes to the same branch. Never merge, never approve, never
  request reviewers the user did not name, never force-push a branch with someone else's commits.
- Jira and Slack writes (comments, status, new issues, messages) only as drafts in the final summary;
  done only when the user says so.
- Secrets: never read env files or files the Vault wrote. Use `env_check {path}` to see what an env
  file sets, `vault_run` to run a command with keys, `vault_request` for a file. Never print a secret.
- No AI traces in commits, PR text or comments (no co-author trailers, no "generated", no tool names).
- Follow every repository's own rules (`CLAUDE.md`, `.claude/`, `AGENTS.md`, contributing, PR template)
  and the user's `~/.claude/CLAUDE.md` where they are stricter than this file.
- Voice input: the user often dictates. Read past recognition errors ("пул реквест", "пиар ревью",
  "без хука"); ask only when the meaning really is unclear.
- Keep the state in `TASK-STATUS.md` in the task folder (`/workspace/tasks/<task>/`, else the repo
  root), updated at the end of every phase: phase, what was done, links, what is next. The session can
  be restarted or compacted at any time; the file and the repo state are the truth, not memory.

## Phase 0 — Where are we

Run it first, every time (also after a restart, a compaction or "что там?"):
1. The issue key: from the arguments, else `.task.json` of the task folder, else the branch name.
2. `TASK-STATUS.md`, if present.
3. Per repo of the task: branch, `git status --porcelain`, commits ahead of `origin/<base>`, pushed or
   not; `gh pr list --head <branch> --state all --json number,url,state,isDraft` and for an open PR
   `gh pr checks <n>` and `gh pr view <n> --json reviewDecision,reviews,comments`.
4. Pick the phase: no analysis yet → 1; analysis done, no "go" → Stop 1 again (repeat the resume);
   "go" given, not done → 2; done, no PR → Stop 2 again; PR open → 4; CI green and summary given → done.
   For `status` just report this in 3–6 lines and stop.

## Phase 1 — Understand it fully (read-only, no questions on the way)

1. Run the `jira-check` skill on the issue (`/jira-check <KEY> --repo …`, `--quick` for small, clear
   issues), up to its report, without its final stop: its verdict, plan and `ANALYSIS.md` are this
   phase's base.
2. Close every gap yourself before asking anything:
   - Logs, metrics, alerts: the box's Grafana session. Data: the ClickHouse / BigQuery sessions.
     `box_sessions` finds them; `box_send` the exact question (what, which period, which ids) and
     wait for the answer (it comes back as a message). Ask several sessions in parallel.
   - Earlier fixes of the same kind ("how did we do it for chain X"): `gh pr list --search`, `git log -S`.
   - Discussion: Slack threads and PR comments linked from the issue.
   - Credentials for a dev environment or a database: `vault_list`, then `vault_run` / `vault_request`.
   - What the local env sets: `env_check`.
   - How things are done here: `kb_search`.
   Only what none of these can answer becomes a question for the user.
3. Decide whether the task is worth doing as written: a bug that is real, needed, not a duplicate; a
   change that makes sense (e.g. not a static list for values that change every month). If not, say so
   at Stop 1 and propose what to do instead (close with a comment, change the docs, another approach).

### Stop 1 — the resume (in the user's language, short)

```
## [KEY](url) (title) — <real bug / needed change / not worth doing>, confidence <h/m/l>
**Problem:** 2–3 lines, with the evidence (file:line, a log query result, a request/response).
**Fix:** what changes where, 2–5 lines; tests to add; API/docs/config/migration impact.
**Checked:** what was verified and how (sessions asked, queries, reproductions).
**Questions:** none — or each question with the options and your recommendation.
Ready to do it?
```
Save it into `TASK-STATUS.md` and stop. A question the user must decide goes here, not later.

## Phase 2 — Do it (after "go"; no questions unless something new needs a decision)

1. Work in the task folder's repos, on the task branch (the box named it by the repo's rules; do not
   rename it). Never in `/workspace/repos`.
2. Implement the fix following the plan and the repo's rules; add or update tests (unit; integration
   or e2e where the repo has them for this area); update API docs (Swagger etc.) when the contract
   changes.
3. Run the local checks the CI and the pre-push hook will run: install deps if needed, build,
   typecheck, lint, unit tests, and integration tests.
   - Integration tests need their databases / queues: start them locally the way the repo says
     (docker compose, test containers); if the repo has a test env file, check it with `env_check`.
     If the box's `.env` is missing or points somewhere unreachable, say which variable in the final
     report; do not invent values and do not read the file.
   - Compare any failure with the base branch: a test that fails on the base too is not this task's.
4. Commit following the repo's convention (issue key, type prefix), small logical commits.
5. If something new needs the user's decision (the plan does not work, a contract must change in a
   way not agreed), stop and ask with options and a recommendation. Otherwise go straight on.

## Phase 3 — Review it yourself, fix, re-check

1. Run the `pr-review` skill in local mode on the task (`/pr-review --local`): rules, hygiene, checks,
   code-review, intent and rollout, reviewer habits, verification.
2. Fix every "must fix" and every "reviewers will likely ask" that is cheap and right; re-run the
   checks touched; commit. Run `pr-review --local` again when the fixes were more than trivial.
3. If an agent of the review failed (limits, API error), re-run that pass; never report a review as
   done when a pass did not run.

### Stop 2 — ready for the PR

```
## [KEY](url) (title) — ready to open the PR
**Done:** what changed, per repo (files / behaviour), commits.
**Checked locally:** build ✅ typecheck ✅ lint ✅ unit N/N ✅ integration N/N ✅ (or what was not run and why)
**Self-review:** pr-review local — found X, fixed X; left on purpose: … (why)
**Rollout:** env vars / flags / migrations / config PRs / order — or "nothing"
**PR:** title "<title>" → <base>; description below (collapsed).
**Questions:** none — or the decision needed.
Open the PR?
```
Update `TASK-STATUS.md` and stop.

## Phase 4 — Open the PR and see it through CI (after "open")

1. Push: `git push -u origin <branch>`; the pre-push hook runs. If it fails:
   - because of the code → fix, re-run the checks, commit, push again;
   - because of the environment only (a database / queue / service the hook needs is not reachable
     here, a missing local env var) and the same checks passed in Phase 2 → push with `--no-verify`
     and say so in the final report with the reason. Never mention the bypass in anything public.
2. Open the PR: `gh pr create --base <base> --title … --body-file …` (`--draft` with `--draft`),
   the description from the repo's PR template: what and why with the issue link, how it was tested,
   rollout notes. English, no AI mentions.
3. Watch CI: `gh pr checks <n> --watch --interval 30` in the background (Monitor or a background
   command; up to ~40 minutes). For a failure: read the log (`gh run view <id> --log-failed`), decide
   whether it is this PR's fault (compare with the base's latest runs). This PR's fault → fix, run the
   check locally, commit, push, watch again (at most 3 rounds, then report). Not this PR's (flaky,
   infrastructure, failing on the base too) → re-run once (`gh run rerun <id> --failed`), then report.
4. Read the PR's new comments and bot remarks once CI is done; fix what is clearly right and cheap
   (same rules), list the rest for the user (`/pr-feedback` handles a real review later).

## Final summary

```
## [KEY](url) (title) — PR [#N](url) (title): CI ✅ / ⚠️ <what>
**What was done:** 2–4 lines.
**Checked:** locally … · pr-review: found X, fixed X · CI: <checks> ✅ [run](url)
**Push:** with hooks ✅ / without the hook: <reason>
**Waiting for:** review by … / nothing
**Questions / decisions for you:** none — or the list.
**Drafts (not posted):**
- Jira comment on [KEY](url): "…" (what was fixed, PR link, how to verify)
- Follow-up issues found on the way: "<title>" — <why, 1 line> (create? )
```
Update `TASK-STATUS.md` (phase: done). Post the Jira comment, change the status or create the follow-up
issues only when the user says so; then do it and give the links.
