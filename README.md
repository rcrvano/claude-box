<p align="center">
  <img src="site/brand-mark.svg" alt="claude-box" width="84" height="84">
</p>

# claude-box

Isolated execution of **Claude Code** in Docker: access to a single folder only (`/workspace`),
with state and plugins preserved between runs.

<p align="center">
  <img src="docs/screenshots/02-chat.png" alt="claude-box: a web chat session with tool calls, the session sidebar and the Today panel" width="900">
</p>

## Running

```bash
./claude-box            # build (cached) and start the web UI, print its address
./claude-box --status   # is it running, where, which console sessions
./claude-box --stop     # stop it (running sessions come back on the next start)
./claude-box --restart  # rebuild (cached) and recreate the container
./claude-box --setup    # re-run the first-run setup
./claude-box --install  # print how to add claude-box to PATH (changes nothing)
./claude-box --env work # another box from .env.work (own home-work/, name, ports); combines with the above
```

<p align="center">
  <img src="docs/screenshots/00-start.png" alt="./claude-box starts the web UI; docker ps shows the claude-box-web container" width="760">
</p>

claude-box is a web UI: open the printed address (`https://localhost:8443`, which also enables clipboard
and notifications) and work with Claude in the browser — as a chat or in a real terminal.
The old `--web` / `--build` flags are still accepted and do the same as a plain `./claude-box`.

**First start.** `claude-box` asks one question in the terminal:

1. creates `.env` from `.env.example` if there is none (tokens and the rest live there);
2. asks for the **projects folder** — the host folder with your projects, mounted as `/workspace`
   (default `workspace/` next to the script, git-ignored, created if missing) and saves it as `PROJECT_DIR`;
3. prints a **one-time sign-in link** (`https://localhost:8443/?key=…`, valid 15 minutes, works once),
   plus the same key on plain http (`http://localhost:7681/?key=…`): the https one uses a self-signed
   certificate the browser warns about until you trust it, the http one has no warning (localhost is a
   secure context either way, so clipboard and notifications work on both). Open either: the browser is signed in, and a setup wizard walks through four steps:
   - **Login** (required): a login and password for your phone, other computers and the public tunnel;
   - **Model**: **Sign in with Claude** runs `claude auth login` in the box: open claude.ai, sign in,
     paste back the code it shows. Or pick GLM / Abliteration and paste an API key;
   - **GitHub**: the same device code as `gh auth login --web`;
   - **Jira**: the Atlassian sign-in for New session.
   Everything but the login can be skipped and done later in Settings.

Every start prints a fresh link; `./claude-box --login` prints one without restarting anything.

**Docker on the host** (test stacks: redis, postgres, `docker compose up`): `./claude-box --docker` lets the
box use the host's Docker (`--no-docker` takes it away; the first run asks). The box gets the `docker`
and `docker compose` CLIs and the host's socket — root-equivalent on that machine, so only where
everyone using the box is trusted. Containers started from the box run next to it, not inside: their
published ports are at `host.docker.internal:<port>` from the box, and bind mounts need host paths.
On macOS with Colima, set `docker: {ip: 127.0.0.1}` in `~/.colima/default/colima.yaml`
(then `colima restart`) so `-p 6379:6379` publishes on the Mac's 127.0.0.1 only, not on every network.

**VS Code** (`./claude-box --vscode`): that start builds the image with code-server (about 560 MB
more) and every session gets a **VS Code** tab next to Chat / Console / Terminal / Files: VS Code opened
on the session's folder (for a task, all its repo worktrees). Switching sessions switches the editor;
the last three stay loaded, and VS Code follows the light/dark theme. code-server starts on the first click, listens on a private unix socket
(no port) and is served at `/code/` behind the claude-box login. Claude Code and GitLens extensions
are installed on its first start. The flag is not remembered: a start without it has no VS Code.

**Artifacts**: ask for a design, mockup, chart or report and Claude writes one HTML file into
`.artifacts/` of the session's working directory and calls `show_artifact` (the box's own MCP server, `scripts/cb-mcp.js`). The
chat gets a card, and the page opens in a panel on the right: every call is a version (v1, v2, …), the
latest reloads when the file changes, ⤢ widens it, ↗ opens it in a tab. Everything stays in the box
(nothing goes to claude.ai) and works with any model. The page is served from `/artifact/f/…` in a CSP
sandbox: it runs its scripts but cannot read the box's cookies or call its API. Drag the panel's left
edge to resize it (kept per browser; double-click resets).

**Browser** (`./claude-box --browser`): that start builds the image with Chromium (a virtual display,
x11vnc and noVNC; a few hundred MB more) and every session gets a **Browser** tab: one Chromium for the
whole box, shown live, where you click, type and sign in like in any browser. The profile (logins,
cookies) is kept in `home/.config/claude-box-browser`, so a login survives restarts and serves every
session. **Each session has a window of its own** in that one Chromium: its PRs, issues and the pages
Claude opens; Slack lives in one **Shared** window for every session (one Slack, not one per session).
The Browser tab shows the session's window, the switch at its bottom left shows the shared one, and a
session's windows close when it is archived or deleted. Claude drives the same browser with its
`playwright` tools, but through a filtered DevTools view (`127.0.0.1:9334/s/<session>`, set by
`CB_SESSION`): it sees, opens and closes only its own session's tabs, never another session's or the
shared window; a new page it opens lands in its session's window. While it works, the tab shows a pill
with **Stop Claude**.
**Slack → claude-box**: in Slack in the box browser, a message's **More actions** menu (next to
**Copy link**) and a small bar on a hovered message offer **Start task in claude-box…** (the New
session dialog, filled in with the message; the Slack thread goes into the message box) and **Quick
session in claude-box** (a temp session that reads the thread at once). The box adds them through
DevTools in an isolated world: Slack's own scripts cannot see or call them, and only a real click
counts. It works only in the box browser, not in the Slack app or your own browser.

**Settings → Browser** controls access for web chats independently of the general permission mode.
**Ask every time** covers one request at a time, including all steps of a script. **Ask once per session**
(default) offers session access or **Allow once**. **Always allow** skips the browser prompt for interactive
chats on this box, including future chats after a restart. Scheduled runs, automatic PR reviews and
background messages do not get this automatic approval. Changing the mode clears previous session grants.
Access is not limited to the displayed page: Claude can act as you on other sites where you’re signed in.
Expand **View script** or **View details** to inspect a request before deciding.

Chromium is reinstalled once a week on start (security updates; the
logins stay), and `--tunnel` with `--browser` warns that the public address leads to that browser. The screen goes through
`/browser/` behind the claude-box login (VNC on a private unix socket, no port). Chromium keeps its own
sandbox: `docker-compose.browser.yml` runs the box with `seccomp-browser.json`, Docker's default profile
plus one rule for the namespaces it needs. Hardware keys (YubiKey, passkeys) do not reach it; sign in
with a password and a code. The screen follows the tab's size (no black bars, 1:1), and sites see
Google Chrome on Linux: the user-agent string already says Chrome, and the client hints list "Google
Chrome" next to "Chromium" (`CB_BROWSER_BRAND=0` turns that off; Google ships no Chrome for Linux on
ARM, so the real one cannot be installed on an Apple Silicon Mac). Its DevTools port is on 127.0.0.1 inside the container: in the Linux host
network mode that is the host's loopback, so other local users of that host could reach it. Like
`--vscode`, the flag is not remembered. On a Mac, Cmd works as Ctrl there (Cmd+C / V / A / L…), Cmd and
Option with the arrows and Backspace move and delete like on the Mac, held keys repeat, and the
clipboard goes both ways: Cmd+C takes the page's selected text straight onto your clipboard, Cmd+V types
yours into the focused field (a toast confirms either). On a tablet, or where a browser refuses, the
📋 button in the corner has a text box with **Copy from page** and **Paste into page**.

**Context strip**: under the session's header, the pull requests, Slack threads and Jira issues the
session deals with: links in what you and Claude wrote (not in what tools returned, such as a Slack search), plus a task folder's issue and the PRs of its
branches. A PR counts only if it is the session's business: you pasted it, the session opened it (`gh pr create`) or Claude kept
coming back to it (3+ messages); one Claude cited once or twice as an example, say during a review, is left out (the Current task card follows the same rule). An open PR shows `#number`, what it needs in words (changes requested, CI failed, approved, waiting for review, CI running, draft),
its title and comments; merged and closed PRs fold into one "N merged / closed" chip that shows them on a click. A Slack thread
shows its channel and the thread's first message, taken from what the session's Slack tools returned (`Channel: #name (ID: …)`
lines, a `slack_read_thread` result) or the Today panel; a Jira issue its status. One
line while there is at most one of each, a line per kind once there are more. A click, or a click on
such a link in the chat, opens it in the Browser tab (a PR or issue in its own tab of the session's
window, Slack in the one tab of the shared window),
or in a new tab of your browser without `--browser`.

**PR tab**: the session's pull requests laid out as on GitHub, read-only. **Overview** puts the state in
four tiles (checks, review, open threads, size), then what waits for an answer (open review threads and
change requests), the description and the biggest files. **Conversation** is the timeline: commits,
comments, reviews with their threads and the code each is about, the merge, and a side column of
reviewers, checks and labels. **Files changed** has a file tree (with 💬 on files that have threads) and
diffs with old / new line numbers, each review thread under its line; a file marked Viewed folds. A narrow
pane opens on Overview, a wide one on Conversation.

**Android** (`./claude-box --android`): test the app on an Android emulator or a USB phone. The emulator
needs the host's hypervisor, so it runs on the host (macOS: Apple Silicon or Intel; Linux: KVM), not in
the container; `scripts/android-host.sh` installs what it needs on the first run (Java via Homebrew on a
Mac, the Android command-line tools, platform-tools, the emulator and an Android 35 image, after asking
about Google's SDK licences; an existing Android Studio SDK is reused), creates a Pixel 7 AVD
`claude-box` and starts it. Inside the box `adb` talks to the host's adb server (127.0.0.1:5037, never
the LAN), so sessions install, open, tap and screenshot the app with plain adb (the `android` skill tells
them how, Expo included: Metro on port 8081, `adb reverse tcp:8081 tcp:8081`). The 📱 button in a
session's header opens the device beside the chat: its screen a few times a second, click to tap, drag
to swipe, hold for a long press, type to enter text, Back / Home / Recents. `scripts/android-host.sh
status | stop` on the host; on Linux the emulator runs without a window (`ANDROID_HEADLESS=0` for one).
Windows: run the box in WSL2 with mirrored networking and the emulator from Android Studio on Windows;
the box then reaches its adb server on 127.0.0.1 the same way (not tested yet).

**iOS** (`./claude-box --ios`, macOS only): the iOS Simulator from Xcode, in the same 📱 panel (Android
devices and simulators in one list, "Start the iPhone simulator" when none runs). Xcode with an iOS
runtime is needed on the Mac (`xcodebuild -downloadPlatform iOS`), and AXe for taps and typing
(`brew install cameroncooke/axe/axe`). `scripts/ios-host.py` runs on the Mac on 127.0.0.1:7690: it wraps
`xcrun simctl` and AXe, answers only a box's own token (in that box's `~/.claude/.ios-host-token`) and
installs apps only from that box's workspace folder. In the box the `ios` command drives it (`ios
devices`, `boot`, `screenshot`, `tap`, `swipe`, `text`, `key`, `ui`, `openurl`, `install`, `launch`,
`logs`); the `ios` skill tells sessions how, Expo Go included (`ios openurl exp://127.0.0.1:8081`, Metro
in the box). Native builds (`expo run:ios`, `xcodebuild`) need macOS, so build the simulator `.app`
elsewhere (EAS, CI) and `ios install` it.

**Knowledge base** (📚 in the sidebar): how you work, learned from your own sessions. Every night at 03:00 in
the host's time zone (or when the box is next up, if it was off), the box reads the sessions with new activity
and keeps only what shows you: your messages, with Claude's message just before each (so a correction reads as
one), your answers to Claude's questions, what went out to Slack, Jira and GitHub, and the checks that ran.
Tool results (other people's text, files, web pages) are left out, and obvious secrets (tokens, passwords,
keys) are masked before anything reaches the model. A model run with no tools turns that into
short entries: how tasks go end to end, the environments (dev, stage, prod) and how they are reached, how
things are deployed and released, how production is monitored and investigated, how things are tested, facts
about your projects, how you write per channel and answer people, what you expect from Claude; each cites the sessions it comes from, and a new one stays a
candidate until two sessions back it. Sessions get a short note in their system prompt and look entries up
with the `kb_search` / `kb_read` tools of the box's MCP server. In the view you search, pin, edit or delete
entries (a pinned or edited entry is never rewritten, a deleted one is not added back) and start a run by
hand. Everything stays in `~/.claude/knowledge/` in the box's home. `WEB_KB=0` turns it off; `WEB_KB_MODEL`,
`WEB_KB_HOUR` and `WEB_KB_SESSIONS` (sessions per run, 40) tune it.

**Schedules** (sidebar): prompts that run on their own — a monitor every 15 minutes between 8:00 and 21:00 on
weekdays, a digest every weekday at 9. A schedule is a name, what to do, when, and optionally a model. Every run
is a new session in the schedule's folder `/workspace/automations/<name>/`, so no context piles up from run to
run: what a run must remember for the next one it keeps in `STATE.md` there. A run ends with `[quiet]` (nothing
for you) or `[attention] …`. Scheduled sessions stay out of Active and the sidebar, even when opened.
Findings can still appear in the Inbox. **Schedules → Results** lists the runs, their answers and any errors;
you can reply to a run or open the whole conversation. Runs are unattended: missing access or a question
stops the run instead of leaving it waiting. The next scheduled run can still start.

**Schedules → Permissions**: use **Test run** to discover missing access. This is a real run, even for a
paused schedule: approved actions can make changes and update `STATE.md`. Review the requested operations,
select them, then **Save permissions** and confirm. Repeat if a later step needs more. Results shows the
operations authorized during each run. Grants belong to one schedule, survive restarts and reset on prompt
changes, not timing changes. Turning a permission off and saving blocks subsequent calls, not work already sent.

- By default a run can maintain `STATE.md`, discover tools and list Vault metadata. Approve other workspace
  reads separately. Shell commands, Vault file requests and subagents are not available to unattended runs.
- Integration permissions cover one named MCP tool **with any arguments**, not just a channel or repository.
  Browser access is separate from Settings and allows actions across signed-in sites, not unsafe scripts.
- **Add Vault operation** binds one key, operation and scope. Test and scheduled runs use `vault_check`;
  an interactive chat can request the same checks with `vault_operation`, with separate one-time approval.
  A locked Vault stops a scheduled check. Replacing the key invalidates the grant. No Vault value is put
  into the chat process's environment. Legacy `vault_run` remains a separate interactive shell approval.

**Kubernetes:** store a self-contained kubeconfig as a run-only **File** in Vault. Pick **Kubernetes pod
health and restarts** or **Kubernetes CPU and memory**, select that file and enter one namespace. Approve
both operations for both kinds of data. Use a dedicated read-only identity that can list `pods` and, for
usage, `pods.metrics.k8s.io` there. The worker uses the current context's HTTPS API with an embedded token
or embedded client certificate and key, and an optional embedded CA. It does not write a kubeconfig,
run credential plugins, follow external file references or disable TLS verification. The model gets pod
names, phases, readiness and restart counts or per-container usage, not raw Kubernetes objects. YAML
requires the updated image; JSON kubeconfigs work without the YAML package.

**HTTP:** choose a Token or one named variable from a Vault Env entry. Verify the exact HTTPS destination:
that server receives the selected value as Bearer authorization. No query strings, redirects or raw bodies.
Choose status/latency, a numeric JSON path such as `service.count`, or counts from a Grafana alert array
(entries whose `state` is `alerting`). Use a read-only token. URLs, field names, namespaces and credential
names are reviewable metadata, so never put secrets in them.

**Other tools:** an administrator can provision trusted, fixed operations inside the Linux image. Install a
self-contained executable `/etc/claude-box/vault-operations/<id>` and a sibling `<id>.json` descriptor,
root-owned and not writable by group/others (including parent directories). Example descriptor:
`{"title":"Queue depth","input":"env","variables":["BROKER"],"fields":["depth"]}`. The executable runs
without arguments or a shell, with a fresh environment, and must print one JSON object such as `{"depth":7}`.
Only the listed finite numeric fields are returned. Changing the program or descriptor requires reapproval.
Each profile consumes one Vault entry:

- `env`: listed variables only, prefixed with `CB_INPUT_`; `token`: `CB_INPUT_TOKEN`.
- `file`: `CB_INPUT_FILE` points to a private temporary file on `/dev/shm` (verified tmpfs, no disk fallback).
- `agent`: a File containing an unencrypted SSH private key is loaded over stdin into a dedicated short-lived
  SSH agent. The executable gets its socket, not the key. Pin the host and restrict the remote account and
  command in the installed integration. No general-purpose SSH shell is provided.

Profiles are trusted code, not an OS sandbox. Do not install user-writable programs, source workspace files,
spawn daemons or log credentials. Processes in the same box may share a UID. The runner removes temporary
files on completion or timeout; a hard crash can leave tmpfs data until the container is destroyed. For
strict memory-only deployments also account for swap, core dumps and application caches.

One run of a schedule at a time, at
most two at once, a run is stopped after 15 minutes, and a slot missed while the box was off runs once when it
is back (a daily one only if less than 6 hours late). Times are the host's (`HOST_TZ`). A session can make one
with the `schedule_create` tool ("check this every 15 minutes"), but it starts switched off until you turn it on.
Stored in `~/.claude/web-schedules.json`; `WEB_SCHEDULES=0` turns the timer off.

**PR review** — its own item in the menu: pick repos (clones in `/workspace/repos`, or any `owner/repo`), the skill (`pr-review` or `/code-review`), its level, how often to check and the model. A check is code, not a model: it lists the open PRs with `gh` and costs nothing when none changed. A new PR, or new commits in one, waits until the author has been quiet for 10 minutes, then gets a new session in its own checkout (`/workspace/pr-review/<owner>-<repo>-<n>`); a re-review gets the earlier findings and looks at what changed since. The mode decides what reaches GitHub: *Only watch* posts nothing (post a review by hand from the page), *Comment* posts critical/high issues as a COMMENT review, *Comment + approve* also approves when nothing blocks, CI is green and the diff has no migrations, infra or secrets files. Never the same issue twice, never past the reviewed commit, never your own PRs, never a merge. Review sessions stay out of the sidebar and the Inbox; the page lists each PR with its reviews, findings and what was posted.

**Sessions talk to each other, sleeping ones too**: Claude Code's `ListAgents` / `SendMessage` reach only
sessions that run right now. The box's MCP server adds `box_sessions` (every session, stopped ones included)
and `box_send`: a message for a stopped chat session resumes it with its whole history, it reads the message
as a turn that names the sender, and answers with `SendMessage`. So "ask the ClickHouse session" works even
when that session has been idle since yesterday. `box_new_session` starts a new one with a first message,
in a new task folder (a worktree per repo, on the task's branch) when given a task, so one session can hand
several tasks out, one session each; the new session is told who started it, to report back with `box_send`.

**Vault** (🔐 in the sidebar): your keys for sessions to use: tokens and passwords, whole env files
(say, the `.env` that runs a project's tests against dev), kubeconfigs and other files, each with a
description of what it is and where it usually goes. Everything is encrypted (AES-256-GCM, a scrypt key)
with a **Vault password** of its own, typed once per box start; on disk, and to any session reading the
disk, there is only the catalog and ciphertext. A session lists the catalog (`vault_list`) and asks for a
key (`vault_request`, with a reason and a path); a dialog pops up with **Allow once**, **Allow for this
session** or **Deny**, and on yes the box itself writes the key to that path (mode 600; a token as a
`NAME=value` line of an env file), warning when the file is not git-ignored. The value never comes back
as a tool result, so it stays out of the transcript and the model's context. The API token sessions use
reaches only the request door, never the owner's side. The dialog also lists the session grants (Revoke)
and the recent decisions.

Keys are **run only** by default: such a key is never written to a file for a session. The session asks
to run a command with it (`vault_run`, e.g. `pnpm test:e2e` or `kubectl get pods`); you see the exact
command and choose **Run once**, **Allow this command for this session** or **Deny**; the box runs it with
the keys in its environment (a file key as a temporary file its variable, say `KUBECONFIG`, points at,
removed after the run) and returns the output with every value, and its base64 / URL-encoded forms, masked
as `[vault:NAME]`. Untick "Run only" for a key a session must have as a file.

**Secret files stay out of sessions**: every session (chat and console) runs a check before each tool
call (`scripts/cb-guard.js`; `/etc/claude-code/managed-settings.json` for the console, an SDK hook for
chats). It denies reading files the Vault wrote, `.env` / `*.env` and other env files (not `.env.example`),
keys, certificates and kubeconfigs: Read, Edit and Grep on them, and shell commands that name one together
with something that prints or copies it (`cat`, `grep`, `head`, `cp`, `python`…) or dump the environment
after loading it. Using a file without reading it (`source` before a command, a program that loads its own
`.env`) still works. It guards against accidents, not against a command written to hide the file's name:
for keys that must stay unreadable, keep them run only.
To still know what an env file sets, a session calls `env_check {path}` (`scripts/env-check.js`): every
variable's name and whether it is empty, the values only of places and switches (`*_HOST`, `*_PORT`, `*_DB`,
`NODE_ENV`, `true` / `false`), for a URL only scheme, host and port; passwords, tokens and keys never, and
files the Vault wrote not at all.

**Archive, restore, delete**: a session's menu has **Archive…**: it stops the session, removes the
session's own folder (a task's worktrees go through the task archive, so the branches stay in
`/workspace/repos`; a temp folder is deleted) and gzips the conversation into
`home/.claude/web-archive/`. Archived sessions sit in the closed **Archived** group at the bottom of the
sidebar; a click or **Restore…** brings the conversation back and makes the folder again. **Delete…**
removes the session, its conversation and checkpoints, and its own folder. Only a folder under
`/workspace/tasks/` or `/workspace/tmp/` that no other session uses is ever removed, never a project
folder; when work would be lost (uncommitted changes, commits on no remote, files of a temp folder) the
dialog lists it and asks first. Nothing is archived or deleted automatically. **Settings → Storage**
lists the sessions by folder size, with Archive / Restore / Delete on each row; above them, what the
box's folders take in all and the largest ones. The sizes come from a background walk (never `du`:
it once jammed the file sharing with the host) that touches one file at a time and pauses twice
as long as it works, three minutes after a start and then every 6 hours; the **Box disk** bar
in the sidebar footer shows the total (while the first walk runs, the count so far with a “…”) and
opens Storage on a click. The box sets Claude
Code's `cleanupPeriodDays` to 365 (unless you set it), so old conversations stay resumable for a year.
The **Active** group lists every session, newest activity first, five at a time (**Load more** adds
five more); a session marked **⋯ → Hide from Active** (a loop, a monitor) stays out of it.
The login and password can be changed later in **Settings → Access**; they are kept as a scrypt hash
in `home/.claude/web-auth.json`. An older `WEB_TERMINAL_PASSWORD` in `.env` still works until one is
set in the UI. `--tunnel` refuses to start until a login exists.

Later starts ask nothing; `./claude-box --setup` asks for the folder again. Without a terminal (a script,
CI) it does not ask: a missing `.env` or projects folder is an error with a hint.

To call `claude-box` from anywhere, add it to PATH (`./claude-box --install` shows how).

## What's already set up inside

- **Claude authentication** — **Sign in with Claude** in the setup wizard or Settings (credentials stay in `./home/.claude`), or `CLAUDE_CODE_OAUTH_TOKEN` in `.env` (obtained via `claude setup-token`; used first when set), or another provider (see [Model providers and proxy profiles](#model-providers-and-proxy-profiles)).
- **Settings** — the host's `settings.json` is copied (auto mode, theme, etc.).
- **superpowers plugin** — lives in `home/.claude/plugins/`, active right away.
- **MCP servers** — user-scope, seeded from `claude-defaults/mcp.json` into `~/.claude.json` at startup: `atlassian`, `github`, `sentry`, `context7`, `kubernetes`, `figma`, `playwright`, `grafana`. Remote ones (`atlassian`/`sentry`/`figma`) are authorized once via `/mcp`; `github` takes `GH_TOKEN`, `context7` takes `CONTEXT7_API_KEY`, `grafana` takes `GRAFANA_URL`+`GRAFANA_SERVICE_ACCOUNT_TOKEN` from `.env`. A server `url` in `mcp.json` may use `${VAR}` / `${VAR:-default}` from `.env` (filled in at startup).
- **git** — identity set in `home/.gitconfig`.
- **Skills** — skills shipped with the box live in `claude-defaults/skills/<name>/` and are copied into `~/.claude/skills/` on every start, so every box gets them and an image update brings new versions. Each copy holds a `.claude-box-managed` marker; delete it to keep your own edits (the box then leaves that folder alone). A skill of the same name that you made yourself (no marker) is never touched. Included: **`/pr-review <PR url | number> [--level high|xhigh|max] [--no-run] [--refresh-habits]`** — a full pull request review: it reads every project rule (`CLAUDE.md` files, `.claude/`, `AGENTS.md`, contributing, lint and CI config), checks PR hygiene (AI co-author trailers, history, behind base / conflicts, draft state, issue key in the title), runs the project's own typecheck / lint / tests for the changed files (comparing failures against the base), runs `code-review` plus three agents — project-rules compliance, "does it do what the issue asks and what does the rollout need" (env vars, flags, migrations, deployment config PRs, release order), and the team reviewers' recurring remarks (learned from ~90 days of their reviews, cached in `~/.claude/review-habits/` for 14 days) — re-verifies every finding with independent agents, and reports in your language. It publishes review comments or approves only when you say so. **`/pr-feedback <PR> [--ready]`** — the other side: works through the remarks on your own PR (unresolved threads, review summaries, bot comments, failing CI), verifies each against the code, proposes fix / reply / decline with a short reply, then fixes, runs the checks and self-reviews the fixes; it pushes, replies in the threads and re-requests review only on your command, and with `--ready` gets the PR ready to merge (rebase, clean history, description, draft off). **`/pr-release-plan <PRs | issue key> [status]`** — a release checklist from merge to verified on production: env vars and flags per environment, migrations and backfills, deployment config PRs, services that must ship first, sync/restart steps, code freeze; each step with an owner, a concrete verification and a rollback, plus drafts for the people who must act. It saves `RELEASE-PLAN.md` in the task folder and on later calls re-checks the real state (merged, deployed version, flag values) and says what is next. It never merges, deploys or runs SQL itself. **`/jira-check <ISSUE-KEY> [--repo …] [--quick]`** — takes an issue apart before work starts: the issue in full (comments, epic, sub-tasks, linked issues, attachments, linked specs), the related PRs and discussion, a map of the code involved and its history, a harmless reproduction (tests, dev requests, read-only queries); then a verdict (real and needed / works as designed / duplicate / obsolete / unclear) with evidence and a plan — approach, files, tests, API/docs, data/config, split, risks, size, open questions, how to verify. Saves `ANALYSIS.md` in the task folder; posts to Jira or starts coding only on your command. **`/jira-task <ISSUE-KEY> [--repo …] [--draft]`** — the whole issue with two stops: it analyses the issue on its own (`/jira-check`, logs and data through the box's Grafana / ClickHouse / BigQuery sessions, credentials from the Vault) and stops with a short resume — problem, fix, questions or none — asking *ready to do it?*; then implements, runs the checks locally (integration tests against local containers), reviews its own work with `/pr-review --local` and fixes what it finds, and stops again asking *open the PR?*; then pushes (without the hook only when the hook fails for environment reasons and the same checks passed locally), opens the PR, watches CI and fixes failures on the branch, and ends with a summary plus drafts of the Jira comment and follow-up issues. Its state is in `TASK-STATUS.md`, so `/jira-task status` (or the same command after a restart) picks up where it stopped. New sessions for a Jira issue get it in the message box. **`/pr-watch`** — an automatic reviewer for other people's PRs. Run it in its own session in a folder that holds clones of the repos to watch (e.g. `/workspace/reviews/api`, `/workspace/reviews/web`): it loops every few minutes, and for each new PR or new commits it starts a separate session running `/pr-review --auto`, then posts the confirmed critical/high findings as a COMMENT review (never twice, never on a commit it did not review) and lists the PRs that are ready to approve. It approves only when you tell it to in that session (`approve api#2261`). PRs open at the start are a baseline and are not reviewed unless they get new commits; `.pr-watch/config.json` sets the limits (parallel reviews, reviews per day, only PRs where your review is requested, which severities to post, report-only). State and the per-PR clones live in `.pr-watch/`; the Today panel shows each PR's review status when the folder is `/workspace/reviews`. **`/compress-save [compact | new | save]`** — saves the whole context of the session to one markdown file (goal, where things stand, next step, decisions and why, done and not done, how we work, what was learned, files, open questions, links), checks it against the conversation, then has the box compact the session after the turn and send it "read the file and continue" (the `session_compact` tool); `new` hands the file to a new session in the same folder instead.
- **Completion signals** — when Claude finishes a response (or is waiting for input/permission), a bell rings and the tab title changes to `✅/❓/⏳ <session>`; from another tab you can see which Claude has become free. To disable — `CLAUDE_NOTIFY_DISABLE=1` in `.env` (hooks already seeded remain until you manually clear `home/.claude/settings.json`).
- **Web terminal (Console)** — the in-browser terminal is ttyd on `127.0.0.1:7682`, behind the same port and login as the rest of the UI; it opens a picker of tmux sessions (different tabs = different claude sessions, which survive closing the tab; a new one asks for its folder). Port / login / password — `WEB_TERMINAL_PORT` / `WEB_TERMINAL_USER` / `WEB_TERMINAL_PASSWORD` in `.env`. Several concurrent sessions share `~/.claude.json` (a shared `./home`); simultaneous active work in the same folder/session from different tabs is not recommended.
- **Several boxes on one machine** — each env file is one box: `.env` by default, or `.env.NAME` with `./claude-box --env NAME` (`--env .env.NAME`, `--env path/to/file` and `CLAUDE_BOX_ENV=NAME` work too; every other flag combines with it, e.g. `./claude-box --env work --restart`). Each box has its own home — `home/` for `.env`, `home-NAME/` for `.env.NAME` (`BOX_HOME` in the env file overrides) — so its own sessions, history and login. Boxes share a docker daemon (several env files, two checkouts, two users of one Mac) only with their own names and ports: set `CLAUDE_BOX_NAME` (container `<name>-web`, image `<name>`, compose project `<name>`), `WEB_TERMINAL_PORT`, `WEB_TLS_PORT` and `TTYD_PORT` in each box's env file. When `claude-box` creates `.env.NAME` from the template it asks for them (`.env` only when another box is already there), and it refuses to start or stop a same-named container that another checkout or another env file owns. All `.env*` files but `.env.example` are git-ignored.
- **Web chat (HTML mode)** — the launcher shows a Claude Code-style sidebar of sessions grouped by folder. Each session opens as a native web chat by default: messages stream in over a WebSocket (`/chat/ws`), Markdown/code render as real HTML (select and copy normally), tool calls show as collapsible rows with their results and diffs, and permission requests / Claude's questions appear as buttons. Under the hood the sidecar drives Claude through the **Claude Agent SDK** (`scripts/web-chat.js`), on the same session files as the CLI. The **Chat / Console** switch in the top bar hands the same session over to the classic terminal (`claude --resume` in tmux, for slash commands and anything TUI-only) and back — one owner at a time, so switching to the console stops the chat process and switching back closes the console. New sessions start from a folder picker; the classic console menu is still one click away. Idle chat processes stop after `WEB_CHAT_IDLE_MINUTES` (default 60) and resume on the next message. Files can be attached with the paperclip, by pasting (e.g. a screenshot) or by dropping them on the chat (up to 20 files / 30 MB per message): they are saved under `~/.claude/web-uploads/` (override with `WEB_CHAT_UPLOADS`), images are also sent inline, and every file is listed by path so Claude can read it. Typing `/` in the composer lists the slash commands and skills of that folder with their descriptions and argument hints (↑/↓, Enter or Tab to pick); the list comes from Claude itself and is cached in `~/.claude/web-commands.json`. The **Tools:** button in the composer folds tool calls into one line per run (compact), shows them all, or hides them. Self-paced loops survive restarts: on startup the sidecar finds chat sessions whose last `ScheduleWakeup` was not a stop and re-sends its prompt when the wakeup is due (`WEB_RESUME_LOOPS=0` disables, `WEB_RESUME_LOOPS_MAX_HOURS` — default 12 — limits how old a loop may be).
- **Workspace — a file manager** — **Workspace** in the sidebar browses `/workspace`: click a folder to go in (breadcrumbs and the browser's Back button go up), click a file to open it: pictures, PDFs, Word (docx) and spreadsheets (xlsx, xls, ods) in a viewer (office files render in a sandboxed page that can fetch nothing; the libraries are in `html/vendor`, no CDN), text in the editor, other media in a tab; every file row also has a ⇩ download button. **Start session** (on hover, or **Start session in this dir** for the open folder) starts Claude in that folder. A folder with sessions shows a sessions button (count, and a dot for the one that needs you most); it opens the list of them and **New session here**. The **Size** column shows folder sizes for the top two levels of the workspace, from the background disk walk (see Settings → Storage). **Clone from Git** lists the repos your GitHub account can reach (own, shared, your organizations'), searchable as you type; a pasted URL works too. Drop files — or whole folders — from your computer onto the list or onto a folder to upload them (no size limit by default, `WEB_UPLOAD_MAX_MB` sets one; existing names are asked about), or use **Upload**. Drag rows onto a folder or a breadcrumb to move them (⌥/Alt copies); select several with the checkboxes, ⌘/Ctrl-click or Shift-click, then Copy / Cut and **Paste here** in another folder, Rename, Download, **Zip** (an archive next to them; also **Add to archive (zip)** in a row's ⋯ menu) or Delete (⌫ with ⌘/Ctrl, or Delete). Delete moves things to `/workspace/.trash/<time>/`, so they can be restored. Dotfiles are listed too. Every path is confined to the workspace (no `..`, no symlinks out of it).
- **New session — one folder per task** — **New session** in the sidebar opens a dialog with three fields. *Session name*: how the session is called in the sidebar (it is also the task's title and folder name, and is written into the session like a rename, so Claude's generated title does not replace it). *Jira issue* (optional): your issues in work (from the Today panel), recent issues of your projects, and all of Jira as you type (a short read-only run through the Jira connector); ↑↓ and Enter pick; picking one fills an empty name with its title; or **Create a new Jira issue** (the session creates it first thing). *Repositories*: a field that opens a searchable list with checkboxes — the selected ones first, then the repos already in the workspace, then everything your GitHub account can reach; the list scrolls inside the dialog and its group headers stay on top. **Start session** creates `/workspace/tasks/<KEY-title>/` with a `.task.json` (id, title, link, branch), a generated `CLAUDE.md` (the task's repos, branches and rules) and a **git worktree** of each repository on a branch named after the task. Repositories are cloned once into `/workspace/repos/` — mirrors that nobody works in, fetched every 15 minutes (`WEB_REPOS_SYNC_MIN`; the default branch is fast-forwarded when nothing is changed there) — and every task works in its own worktree, so several tasks can change the same repository at once on different branches and pull requests. The session runs in the task folder with each repository added as an extra directory, so every repository's `CLAUDE.md` and `.claude/skills` load; a repository added later (task menu → **Add repo**) joins with the next message. For a Jira issue the message box gets `/jira-task <KEY> --repo …` (you send it); otherwise a short brief. Status dots show what is safe to clean up: uncommitted changes, commits not pushed, or nothing unsaved. **Archive** removes the worktrees (the branches stay in the base repos, the folder keeps `.task.json`, sessions stay), **Reopen** makes the worktrees again, **Forget** removes an archived task's folder. Files git does not keep but a worktree needs to run come along: a git-ignored `.env` in the base copy (`/workspace/repos/<repo>/.env`) is copied into every new worktree of that repo, or whatever the base copy's `.worktreeinclude` lists (a path per line, `*` within one path part); never a tracked file, never over a file already there, and tasks still open get what they miss at the next start. Worktrees hold absolute paths, so task folders are meant to be used inside the box; tasks made by older versions keep their plain clones. **New temp session** starts a throwaway chat in a fresh `/workspace/tmp/<date-time>/`. A link opens or creates a task from anywhere (a task tracker, a bookmarklet, Slack): `/?task=PROJ-123&title=…&url=…&repos=api,specs` — a Jira-style key becomes the id and branch prefix; any other id (e.g. `tracker:<id>`) works too. A link to a task that does not exist yet and has no `repos=` opens a prefilled form, so the repos are picked on the server itself.
- **Today panel (right)** — the ◧ button in the top bar opens a panel that gathers the day in one place. **Needs me** on top: 3–5 items where you have to act (a question in Slack, a review requested from you, your PR with failing CI or changes requested, a meeting about to start, a blocking Jira issue), plus live ones — sessions waiting for your answer and meetings starting within 15 minutes. Below, collapsible: **Calendar** (the rest of today), **GitHub** (review requests addressed to you, those that came through a team, and your open PRs with CI state, review decision and a dot for new activity; PRs checked by the PR reviewer show its status), **Jira** (your issues that are not done — a click opens or creates the task workspace), **Slack** (mentions, thread replies and DMs of the last 24 hours) and **Gmail** (unread mail from people, no notifications). Each block shows only when its source is connected (the MCP connector exists; GitHub: `gh` is logged in). **✕** on an item hides it until something about it changes — a draft PR comes back when it is ready for review or its CI / review state changes, a Jira issue when its status changes, a meeting when it moves; "N hidden · show" lists them to bring one back. Hidden items are kept on the server (`~/.claude/web-panel-hidden.json`), so every browser sees the same. GitHub comes straight from `gh` (refreshed every minute). Calendar, Jira, Slack and Gmail come through Claude's MCP connectors: a short **read-only** run on a cheap model (`WEB_PANEL_MODEL`, default `claude-haiku-5-5`; any MCP call that is not a read is refused) collects them and picks the "Needs me" items, on ↻ and on the interval picked at the bottom of the panel (5 min … 1 h, or only on ↻; `WEB_PANEL_MINUTES`, default 15, is the initial value) while the panel has been opened in the last two hours. A run takes about a minute and costs a few cents of usage. `WEB_PANEL=0` turns the agent part off. The snapshot is kept in `~/.claude/web-panel.json`.
- **One ssh-agent for the box** — the box starts one `ssh-agent` (socket in `/tmp`, set as `SSH_AUTH_SOCK` for every session, terminal and Claude's tools). When git signs commits with an ssh key that has a passphrase (`gpg.format ssh`) and the key is not loaded, the sidebar shows **🔑 Unlock signing key**: enter the passphrase once and every session signs until the box restarts. The passphrase goes to `ssh-add` only, through a one-shot FIFO (not an environment variable, which other processes of the box could read), and is not stored; the field is not a password form, so the browser does not offer to save it.
- **Current task card** — the top of the right panel describes the open session, so switching between sessions you see at once what each one is about: a title (what the session works on, with its issue key), a 2–4 word status with a colour (working / needs you / waiting / done / blocked), the kind (task, review, research, logs, Slack, ops, chat), one or two lines on what the task or question is, and the `/resume` table — done (for research: the findings), in progress, needs you, next. Below it, facts the box collects itself: the session's PRs with CI, review state and the last reviewer comments (`gh`), unpushed or uncommitted work in its repos, the Slack threads and Jira issues it touched, its open questions and waiting permissions, and buttons that send a ready prompt to the session (the model's suggested next step, fix review comments, push, merge, continue, `/resume`). The text is written by the box's default model from a digest of the whole conversation (its start, your requests over time, the latest exchange, the last compaction summary and the last `/resume` answer — tool output is not sent); it runs again only when the transcript has grown, at most every 3 minutes, or on ↻ (`WEB_BRIEF_MODEL` sets a Claude model for this card alone, `0` turns the model off and a template is used). **🤖 … · log** at the bottom shows every build of the card: what was collected, the prompt, the model's answer and the timings. Cards are kept in `~/.claude/web-briefs/`.
- **Sessions started by an agent (`cb-session`)** — inside the box, `cb-session new --cwd DIR --prompt TEXT [--title T] [--mode auto] [--category NAME]` starts a chat session that works on its own and prints its token; `cb-session status TOKEN` reports its state (`running`, `requires_action`, `idle`, …), cost and last answer. They are ordinary chat sessions — listed in the sidebar (filed under `--category` if given), open and continue like any other. This is how one agent can hand work out to many sessions, e.g. a reviewer that starts one session per pull request. Backed by `POST /chat/api/new` and `GET /chat/api/status?token=` (same login as the UI).
- **Sessions survive a container restart** — the web container keeps the list of running sessions on disk (`home/.claude/web-live-sessions.json`, refreshed every 15s and on shutdown). On the next start every one of them is brought back automatically (`claude --resume` in its original folder, same tmux name), so the launcher shows them live again. The web service also has `restart: unless-stopped`, so it comes back by itself after a Docker/host restart. A session is remembered once Claude has fired its first hook in it (i.e. after the first prompt). Set `WEB_RESTORE_SESSIONS=0` in `.env` to turn this off.

## Tests

macOS and Linux are separate runs, and both must pass:

```bash
bash tests/run.sh               # every suite on this machine (macOS or Linux)
bash tests/run.sh --linux       # every suite on Linux, inside the test box's image (.env.test: ./claude-box --env test)
```

The Linux run is where the web server really lives (tmux, `/proc`); the host run checks `./claude-box`
against the host's own tools (BSD userland on macOS). Suites that need a tool the host lacks (tmux) skip.
`tests/private-words.test.js` keeps private words (an employer's name, issue keys, Slack ids) out of
the repo: it fails when a tracked file, or a commit not pushed yet, matches a regex from a list that
stays on your machine (`~/.config/claude-box/private-words`, or a gitignored `.private-words`); without
the list it skips.
The suites on their own:

```bash
node --test tests/*.test.js     # web server modules: registry, search, preview, metrics, startup
bash tests/web-menu.test.sh     # console deep links / resume (needs tmux, jq)
bash tests/claude-box.test.sh   # host entry point: first-run setup, docker calls (docker is stubbed)
```

---

## Running on macOS

Works out of the box: `./claude-box` detects Docker Desktop and switches the network mode to
explicit port mapping (`WEB_BIND=ports`), so the UI opens at `https://localhost:8443` on the Mac.
No plugins needed. On Linux (and WSL2) nothing changes — the container keeps sharing the host
network directly.

Caveat of the mapped mode: the container cannot reach services bound to the Mac's `127.0.0.1`
(Tailscale socket, local databases). Address those via `host.docker.internal`, the LAN or the
tailnet IP. Force a mode explicitly with `WEB_BIND=ports` or `WEB_BIND=host` in `.env`
(host networking on macOS requires an engine with real host support, e.g. OrbStack).

---

## Model providers and proxy profiles

claude-box can keep several Anthropic-compatible providers connected at once and let every chat pick
its own model. **Settings → Models**:

- **Claude** — **Sign in with Claude** (`claude auth login` in the box) or `CLAUDE_CODE_OAUTH_TOKEN` in `.env`;
- **OpenAI · ChatGPT plan** — connect a ChatGPT subscription through [Clodex](https://github.com/bman654/clodex), without an OpenAI API key;
- **GLM via z.ai**, **DeepSeek**, **Abliteration** — paste the API key;
- **Custom endpoint** — any Anthropic-compatible base URL, model name and key;
- **Default for new sessions** — also used by console (tmux) sessions.

The model button next to the chat status switches models. Changing provider or proxy requires
restarting the chat process and resuming the same conversation. Wait for the answer to finish
before switching. Other providers do not support everything Claude does, so a long conversation
may not carry over cleanly. Settings saves API keys in `~/.claude/web-providers.json` (mode 600)
and displays only their last four characters.

### Connect ChatGPT

1. If the box needs a proxy, configure it below and select it under **OpenAI · ChatGPT plan →
   Provider proxy** before signing in. This route is used for the box's sign-in requests and
   catalog refreshes, not for the browser on your laptop.
2. Choose **Connect ChatGPT** and open the approval link in your browser. If the browser lands on
   an unreachable loopback page, copy the **entire address** from its address bar into the same
   Settings card and choose **Complete sign-in**. Never send that address in chat. After a new
   sign-in attempt, only the latest redirect works.
3. Pick a model from your account's catalog. Use **Refresh models** to update the list.

Claude Code still runs the session, tools and MCP connections. Clodex runs inside the same box,
sharing one local gateway per route. This is not a general-purpose OpenAI API. The credential
helper stores the sign-in in `~/.clodex-cred-store/` in the persistent home (directory mode 700,
files 600). **Disconnect** removes the local sign-in.

### Route models through proxies

In **Settings → Proxies**, add a named HTTP, HTTPS or SOCKS5 profile with a host, port, optional
location and credentials. For a private HTTPS proxy, use the hostname on its certificate and upload
one trusted **public PEM certificate**, never a private key — or, after a failed test, choose
**Trust this certificate**: the box reads the certificate the proxy presents and pins it, showing
its fingerprint so it can be checked against the proxy server. The edit form also accepts a
connection string (`https://user:pass@host:port`) and can **Test** it before saving, fetching
the certificate automatically. HTTP and SOCKS5 do not encrypt proxy
credentials on the connection to the proxy. **Test connection** makes an HTTPS request through the
profile to `api.ipify.org` and displays the exit IP and elapsed time. This checks the route, not
whether your model provider accepts it.

In **Settings → Models**, choose a **Provider proxy**:

- **Box default** keeps the box's proxy environment.
- **Direct (no proxy)** clears the inherited proxy variables.
- A **named profile** uses that proxy without retrying directly if it fails.

Expand **Model overrides** to choose **Inherit from provider**, **Direct** or a named profile for
an individual model. Changes apply to the next idle chat turn and new console sessions. Remove all
assignments before deleting a profile. Model traffic recording skips sessions that use an outbound
proxy or a custom provider endpoint. These settings do not configure the box browser or GitHub.

The box stores profiles in `~/.claude/web-proxies.json` (mode 600). Settings never returns saved
passwords or certificate contents. Leave the password blank to keep it when renaming a profile.
These files and the Clodex credential store use filesystem permissions, not Vault encryption.

**Upgrading from the temporary ChatGPT relay?** Edit the imported profile marked **Replace relay**
in **Proxies**. Enter the actual upstream details and trusted certificate, save and test the route,
then refresh models. The box keeps the existing catalog and does not read old tunnel scripts.

### Existing provider settings

The older way still works: a provider block in `.env` applies to the whole box and shows up in
Settings as connected "from .env":

```env
ANTHROPIC_BASE_URL=https://api.z.ai/api/anthropic
ANTHROPIC_AUTH_TOKEN=<your z.ai key>
ANTHROPIC_DEFAULT_SONNET_MODEL=GLM-5.3-Flash
ANTHROPIC_DEFAULT_OPUS_MODEL=GLM-5.3-Flash
ANTHROPIC_DEFAULT_HAIKU_MODEL=GLM-5.3-Flash
```

A provider kept in `home/.claude/settings.json` `"env"` by an older version is moved into
Settings → Models on the first start.

---

## How to get a `GH_TOKEN` (for `gh` — creating PRs, etc.)

`gh` (GitHub CLI) requires a token to work. The simplest way is to set it via the
`GH_TOKEN` variable in `.env` (it's picked up automatically, so `gh auth login` isn't needed).
The easier way is **Connect GitHub** in the UI (first visit or Settings → GitHub): it runs `gh auth login --web`
for you, shows the code to enter at github.com/login/device, and fills in the commit name and email.
Who the box commits as is filled in by itself: the host's git name and email (`./claude-box` copies
them into `.env` as `GIT_USER_NAME` / `GIT_USER_EMAIL` once), else the GitHub account's; change it in
**Settings → GitHub**. A rule in `/etc/claude-code/CLAUDE.md` makes Claude ask when there is none,
never borrow an author from a repository's history.

### Classic token

1. **GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic)**
   → **Generate new token (classic)**.
   Direct creation link: <https://github.com/settings/tokens/new>
   (list of all tokens: <https://github.com/settings/tokens>).
2. **Note** — a name (e.g. `claude-box`), **Expiration** — the lifetime.
3. Check the scopes:
   - ✅ **`repo`** — the whole block (Full control of private repositories). This is enough: pushing branches + creating PRs.
   - Everything else (read:org, workflow, packages, admin, gist, user, delete_repo, etc.) is **not needed** — leave it unchecked.
4. **Generate token** → copy it (it starts with `ghp_…`).
5. If your organization has SSO enabled — click **Enable SSO / Authorize** next to the token.

### Set the token

Open `.env`, uncomment the line and paste the token:

```env
GH_TOKEN=ghp_xxx
```

Restart claude-box (`./claude-box --restart`) — and `gh` is ready:

```bash
# in the web terminal:
gh auth status     # should show "Logged in ... (GH_TOKEN)"
gh pr create ...
```

> Alternative without `GH_TOKEN`: run `gh auth login` once inside the container —
> the authorization is saved in `home/.config/gh` and survives restarts.

### Token security

- The token lives in `.env` (permissions `600`) — this file **must not be committed** or shown.
- Use minimal permissions and a shorter lifetime.
- If the token leaks — revoke it on the same GitHub page and generate a new one.

---

## Connecting to JIRA (Atlassian MCP)

Jira/Confluence connect via Atlassian's official remote MCP server.

Authorization — **once**:

1. Start claude-box (`./claude-box`) and open a session in the **Console** (the terminal).
2. In Claude type `/mcp` → choose **atlassian** → **Authenticate**.
3. Claude will show an OAuth link — open it in a browser, log in to Atlassian, grant access.
4. The authorization is saved in the passed-through `home/` (`~/.claude`) — no need to log in again on restarts.

**Check:** `/mcp` shows `atlassian — connected`; you can ask Claude to search/read/comment on Jira issues.
