---
name: compress-save
description: Save the whole context of the current session to one markdown file (goal, where things stand, decisions and why, what is done and shipped, what is not, how we work, everything learned, files, open questions, links), check nothing is missing, then compact the session and re-read the file to continue from the exact same place. Or hand it to a new session. Use when the user asks to "save the context", "сохрани контекст (сессии) в MD", "сохрани всё, чтобы продолжить в новой сессии", "сожми и загрузи", "compress", or invokes /compress-save.
argument-hint: "[compact (default) | new | save] [file path] [what to focus on]"
---

# compress-save: save everything, compact, reload

Goal: a fresh context (after `/compact`, or a new session) continues the work as if nothing happened:
same goal, same decisions, same next step, nothing re-asked, nothing re-done, nothing lost.

Arguments: `$ARGUMENTS`
- `compact` (default): save, then compact THIS session and re-read the file.
- `new`: save, then start a NEW session in the same folder that reads the file (the cleanest context).
- `save`: only save the file.
- A path (`.md`) picks the file; other words say what to stress.

## 1. Where the file goes

- The user named a path: that one.
- Else, in the session's folder (the task folder `/workspace/tasks/<task>/` when there is one, else the
  current folder): `SESSION-CONTEXT.md`. If this session already saved one (or the folder has an earlier
  context file the user pointed at), **rewrite that file in full** with the current state; do not append
  "update" sections, a reader must not have to merge them.
- Never inside a git repo's tracked tree unless the user says so (put it next to the repos, or add it to
  `.git/info/exclude`).

## 2. What goes in

Go through the WHOLE conversation, not only the last part: the summary of earlier compactions (if this
session was compacted before), every user message, every decision, every result. Write in English unless
the user's rules say otherwise. Facts only from this session (and what you checked just now); copy exact
identifiers: PR and issue numbers, commit shas, branch names, versions, file paths, commands, numbers.
Every PR, issue, commit or thread is a link with its title.

Use these sections (skip one only if it is truly empty):

```
# <Topic>: session context (<date, time>)

## Goal
What we are doing and why, the scope, what is out of scope.

## Where we are
Two to five lines: the current state in plain words.

## Next step
The exact first thing to do on resume (command, file, question), then the next few. If we wait for the
user or someone else, say who and for what.

## Decisions
Each: what was decided, why, who decided, which alternatives were dropped and why.

## Done
What is finished, merged, deployed, verified, with links, versions and how it was checked.

## Not done / in progress
Open PRs and their state (CI, reviews), branches, uncommitted changes, things running in the
background, half-finished edits, what is known broken.

## How we work here
Rules the user set in this session or that apply to it: what needs their "yes" (push, post, approve,
merge), language, formats, review flow, which box/env to use, what never to touch.

## Knowledge
Everything learned that is not obvious from the code: how the system behaves, data facts and numbers,
formulas, API quirks, root causes, dead ends tried and why they failed, gotchas.

## Files, commands, environments
Paths that matter (repos, worktrees, scripts, data, drafts), how to run tests and checks, endpoints,
dashboards; names of Vault keys or env files (never their values).

## Open questions
What is unclear or waits for an answer, and from whom.

## Links
Every PR, issue, thread, doc or dashboard mentioned, with its title.
```

As long as it needs to be, no longer: no transcript, no tool output dumps, no step-by-step history unless
the order matters. **Never write secrets**: no keys, tokens, passwords, connection strings with passwords
or private data values; name the Vault key or the env file instead.

## 3. Check before you trust it

Read the file back. Then list from the conversation every PR, issue, commit, branch, file, decision,
open question and user rule, and tick each off against the file; add what is missing. The test: could a
fresh session that never saw this conversation take the next step without asking the user anything they
already answered? If not, fix the file.

## 4. Then

- `compact` (default):
  - In claude-box (the `session_compact` tool is there): call `session_compact` with the file's absolute
    path, then end your turn at once with a short note (the file path, what is in it in three to five
    lines, "compacting now"). The box sends `/compact` and then tells you to read the file; when that
    message comes, read the file IN FULL, say in two or three lines where things stand, and continue from
    "Next step" (unless it says to wait for the user).
  - Elsewhere (or if the tool fails): tell the user to type exactly
    `/compact Context saved in <file>; after compacting read it in full and continue from its Next step`
    and, after it finishes, `read <file> and continue`.
- `new`: start a new session with `box_new_session` in the same folder (`cwd`), titled like this one,
  with the prompt `Read <file> in full: it is the saved state of the previous session. Then tell me in two
  or three lines where things stand and continue from its Next step (wait for me if it says so).`
  Tell the user its token / title. Outside claude-box: give the user that prompt to paste into a new
  session. If the folder has a CLAUDE.md with a "Read first" list, add the file there.
- `save`: tell the user where the file is and what is in it, in a few lines.

Talk to the user in the language they write in.
