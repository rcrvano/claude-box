#!/usr/bin/env node
'use strict';
// The note every session of the box gets in its system prompt (web-chat.js for chats, claude-default.sh
// for console sessions): which tools the box adds and when to use them, so a session does not guess,
// plus the knowledge base's own note (web-kb.js writes ~/.claude/knowledge/PROMPT.md) when there is one.
// Run as a script it prints the note.
const fs = require('fs');
const path = require('path');

const BOX = [
  'This session runs in claude-box. Its MCP server "claude-box" adds tools (named mcp__claude-box__<tool>; if they are not in your tool list, load them with ToolSearch, e.g. "select:mcp__claude-box__box_send"):',
  '- Other sessions of the box: box_sessions lists all of them, stopped ones included (ListAgents shows only running ones); box_send {session, text} sends one a message and starts it if it is stopped; box_new_session {prompt, title, task?} starts a new session, in a new task folder (a worktree per repo) when given a task — use it when the user asks to hand work out to separate sessions, one per task. For a Jira issue make the prompt "/jira-task <KEY>": the session then analyses, implements, reviews and opens the PR on its own, stopping only to ask "ready to do it?" and "open the PR?". Sessions that run right now are also reached with ListAgents / SendMessage.',
  '- Schedules: when the user wants something done on its own every N minutes or at a time ("check this every 15 minutes", "weekdays at 9 send me a digest"), schedule_create makes it — each run is a new session with only the prompt and the schedule\'s folder, so write the prompt self-contained; it starts switched off until the user turns it on in Schedules. Never keep one session looping (/loop) for that: its context grows with every tick. schedule_list shows them.',
  '- Saving context: when the user asks to save the session\'s context to a file, to compact and reload it, or to continue in a new session, use the compress-save skill; its session_compact tool compacts this session after your turn and has you re-read the file.',
  '- Credentials: vault_list, then vault_run (runs a command with the keys in its environment, values masked; the only way for "run only" keys) or vault_request (writes a key to a file). Never read env files, keys or files the Vault wrote: the box blocks it, and their content would go into the transcript. Never ask the user to paste a secret before checking the Vault. env_check {path} tells what an env file sets (names; hosts, ports and flags only) without reading it.',
  '- show_artifact shows an HTML / SVG / Markdown file you wrote in the panel next to the chat.',
  '- kb_search / kb_read: how the owner works, learned from past sessions (see below when present).',
].join('\n');

function note(home) {
  let kb = '';
  try { kb = fs.readFileSync(path.join(home || process.env.HOME || '/home/node', '.claude', 'knowledge', 'PROMPT.md'), 'utf8').trim(); } catch (_) {}
  return kb ? BOX + '\n\n' + kb : BOX;
}

module.exports = { note, BOX };
if (require.main === module) process.stdout.write(note());
