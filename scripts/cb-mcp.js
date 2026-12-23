#!/usr/bin/env node
'use strict';
// The box's own MCP server (stdio, no dependencies), registered as "claude-box" in
// claude-defaults/mcp.json. Tools:
//   show_artifact {path, title}  show an HTML page Claude wrote in the web UI's artifact panel.
//     The file is copied to a snapshot (so an earlier version stays viewable after the file is
//     rewritten); the launcher sees the call in the chat stream and opens the panel.
//   box_sessions {query?}               every session of the box, running or stopped (ListAgents sees only running ones)
//   box_send {session, text}            a message for another session; a stopped one is started to read it
//   box_new_session {prompt, title?, task?, cwd?, mode?}  start a new session (in a new task folder when
//     task is given: /workspace/tasks/<slug> with a worktree per repo), its first message being prompt
//   vault_list {}                       the keys in the owner's Vault: names, descriptions, usual places
//   vault_request {name, reason, path}  ask the owner for one; waits for their answer in the web UI, then
//     the box writes the key to the path itself (web-vault.js) — the value never comes back here.
//   vault_run {keys, command, reason, timeout?}  run a command with keys in its environment: the owner
//     allows the exact command; the output comes back with every value masked (for run-only keys).
//   env_check {path}                    an env file's variable names, with only hosts / ports / flags shown
//     (env-check.js): what a session may know about an env file it is not allowed to read
//   kb_search {query}                   the owner's knowledge base (web-kb.js): entries matching the words
//   kb_read {id | topic}                one entry, or every entry of a topic; no arguments: the index
//   schedule_create {name, prompt, kind, every?, from?, to?, weekdays?, at?, model?}  a prompt that runs on
//     its own (web-auto.js), a new session each run; made switched OFF: the owner turns it on in Schedules
//   schedule_list {}                    the box's schedules: when they run, on or off, the last run
//   session_compact {file}              compact THIS session once its turn ends, then have it re-read file
//     (the context it saved there): /compact and the reload message are queued by web-chat.js
// Snapshots: ~/.claude/web-artifacts/<16 hex of the path's sha1>/<epoch ms>-<6 hex>.<ext>
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');

const HOME = process.env.HOME || '/home/node';
const SNAP_DIR = process.env.CB_ARTIFACT_DIR || path.join(HOME, '.claude', 'web-artifacts');
const ROOTS = (process.env.CB_ARTIFACT_ROOTS || '/workspace:' + HOME).split(':').filter(Boolean);
const EXTS = new Set(['.html', '.htm', '.svg', '.md']);
const MAX = 8 << 20;

const TOOLS = [{
  name: 'show_artifact',
  description: 'Show an HTML page you wrote (a design, mockup, prototype, chart, diagram or report) to the user ' +
    'in the artifact panel next to the chat. Write ONE self-contained file first (inline CSS and JS, images as ' +
    'data: URIs; scripts from public CDNs are fine), usually in .artifacts/ of the session folder. Call again after ' +
    'each change: every call is a new version the user can switch between. .svg and .md files work too.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path of the file (or relative to the session folder).' },
      title: { type: 'string', description: 'A short name for what it shows, e.g. "Pricing page".' },
    },
    required: ['path'],
  },
}, {
  name: 'box_sessions',
  description: 'List the sessions of this claude-box, including the ones that are not running right now (ListAgents ' +
    'shows only running ones): title, token, folder, state, last activity. Use it when the user points you at another ' +
    'session by name ("ask the ClickHouse session") and ListAgents does not show it.',
  inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Only sessions whose title or folder contains this (case-insensitive).' } } },
}, {
  name: 'box_send',
  description: 'Send a message to another session of this claude-box. A stopped session is started (resumed with its ' +
    'whole history) to read it, so it does not need to be running; one that runs in the console is reached with ' +
    'SendMessage instead. The message arrives as a user turn that names you; the other session answers with ' +
    'SendMessage (you show up in its ListAgents), so say exactly what you need and that you are waiting.',
  inputSchema: {
    type: 'object',
    properties: {
      session: { type: 'string', description: 'The session\'s token (box_sessions) or its exact title.' },
      text: { type: 'string', description: 'The message.' },
    },
    required: ['session', 'text'],
  },
}, {
  name: 'box_new_session',
  description: 'Start a new session of this claude-box with a first message, e.g. one session per task when the user ' +
    'asks to hand several tasks out. With task, a task folder is made first (/workspace/tasks/<slug>, a git worktree ' +
    'of each repo on the task\'s branch, a CLAUDE.md with the rules; an existing folder for the same key is reused) and ' +
    'the session starts there. The session shows up in the sidebar and runs on its own; the prompt must carry ' +
    'everything it needs (what to do, links, limits such as "do not push without asking"). It is told you started ' +
    'it, so it can report back with box_send. Returns its token (box_send to talk to it later).',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'The first message, written as the user would.' },
      title: { type: 'string', description: 'The session\'s title in the sidebar (short).' },
      task: {
        type: 'object',
        description: 'Make (or reuse) a task folder and start there.',
        properties: {
          key: { type: 'string', description: 'An issue key such as PROJ-123: the branch becomes feature/<KEY>.' },
          title: { type: 'string', description: 'What the task is.' },
          url: { type: 'string', description: 'A link to the issue.' },
          repos: { type: 'array', items: { type: 'string' }, description: 'Repo folder names from /workspace/repos (ls it), or git URLs.' },
        },
      },
      cwd: { type: 'string', description: 'Without task: the folder to start in (default: a fresh folder).' },
      mode: { type: 'string', enum: ['default', 'acceptEdits', 'plan', 'auto'], description: 'Permission mode (default: the box\'s usual).' },
      category: { type: 'string', description: 'A sidebar category to file it under (made if missing).' },
    },
    required: ['prompt'],
  },
}, {
  name: 'vault_list',
  description: 'List the keys the user keeps in the box\'s Vault (API tokens, whole .env files for a project or ' +
    'environment, kubeconfigs, certificates): name, kind, what it is for and where it usually goes. Values are never ' +
    'shown. Use it when a task needs credentials (to run tests, reach a database or an environment) before asking ' +
    'the user to paste anything. Keys marked "run only" are used through vault_run, never written to a file.',
  inputSchema: { type: 'object', properties: {} },
}, {
  name: 'vault_request',
  description: 'Ask the user for one key from the Vault. The user sees your reason and the path in the web UI and ' +
    'allows it once, for this session, or denies; the call waits for that (up to 10 minutes). When allowed, the box ' +
    'itself writes the key to the path (mode 600): a whole file for an env file or a file, a NAME=value line in an ' +
    'env file for a token. You get back only where it was written, never the value: never read, print or commit ' +
    'that file (the box blocks reading it). Prefer vault_run; "run only" keys are refused here.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'The key\'s name, exactly as vault_list shows it.' },
      reason: { type: 'string', description: 'What you need it for, in one sentence the user will read, e.g. "run the integration tests of the api against dev".' },
      path: { type: 'string', description: 'Where to write it: absolute, or relative to the session folder (e.g. "api/.env"). Optional when the key has a usual place.' },
    },
    required: ['name', 'reason'],
  },
}, {
  name: 'vault_operation',
  description: 'Request one owner-approved read-only Vault operation. For pods or pod-metrics use a kubeconfig file key and one namespace as scope. For HTTPS status, alerts or metric use a token or one named env variable, the exact URL and (for metric) a numeric JSON field as scope. Never include credential values.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: { key: { type: 'string' }, operation: { type: 'string', description: 'pods, pod-metrics, status, alerts, metric, or installed:ID from vault_list' },
      scope: { type: 'string' }, url: { type: 'string' }, variable: { type: 'string' }, reason: { type: 'string' } },
    required: ['key','operation','reason'],
  },
}, {
  name: 'vault_run',
  description: 'Run a shell command with keys from the Vault in its environment, without the values ever reaching ' +
    'you: the user sees the exact command in the web UI and allows it (once, or this same command for the session) or ' +
    'denies; the box runs it in this session\'s folder and returns the exit code and output, with every key value ' +
    '(and its base64 / URL-encoded forms) replaced by [vault:NAME]. Env-file keys become their variables, a token ' +
    'becomes its variable (vault_list shows the name), a file key is written to a temporary file removed after the ' +
    'run, its variable (e.g. KUBECONFIG) pointing at it. Use it to run tests against an environment, a migration, ' +
    'kubectl, psql and the like. Never make the command print a key: the user will deny it.',
  inputSchema: {
    type: 'object',
    properties: {
      keys: { type: 'array', items: { type: 'string' }, description: 'Key names, exactly as vault_list shows them.' },
      command: { type: 'string', description: 'The bash command, e.g. "pnpm test:e2e" or "kubectl get pods -n api".' },
      reason: { type: 'string', description: 'What it is for, in one sentence the user will read.' },
      timeout: { type: 'number', description: 'Seconds before the command is stopped (default 600, at most 1800).' },
    },
    required: ['keys', 'command', 'reason'],
  },
}, {
  name: 'env_check',
  description: 'See what an env file (.env, .env.test...) sets without reading it (reading env files is blocked): ' +
    'every variable\'s name and whether it is empty; the value only of non-secret places and switches (*_HOST, ' +
    '*_PORT, *_DB, NODE_ENV, true/false); for a URL only scheme, host and port. Passwords, tokens and keys are ' +
    'never shown. Use it to check that a variable is there or where a database, cache or queue points. Files the ' +
    'Vault wrote are refused.',
  inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'The env file, absolute or relative to this session\'s folder.' } }, required: ['path'] },
}, {
  name: 'kb_search',
  description: 'Search the owner\'s knowledge base, learned from their past sessions: how tasks go end to end, the ' +
    'environments (dev, stage, prod) and how they are reached, how things are deployed and released, how production ' +
    'is monitored and investigated, how things are tested, facts about their projects, how they write and answer ' +
    'people. Use it at the start of a task, before working with an environment, deploying or touching production, ' +
    'before drafting anything the owner will send, and whenever you would otherwise guess or ask how things are done ' +
    'here. Learned, not authoritative: the owner\'s instructions win; check a fact before relying on it for anything risky.',
  inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Words to look for, e.g. "slack reply to a colleague" or "testing before merge".' } }, required: ['query'] },
}, {
  name: 'schedule_create',
  description: 'Make a schedule: a prompt claude-box runs on its own, e.g. when the user says "check this every 15 minutes" ' +
    'or "every weekday at 9 send me a digest". Each run is a NEW session in the schedule\'s folder ' +
    '(/workspace/automations/<name>/) that sees only the prompt and that folder (STATE.md keeps what runs remember), so ' +
    'write the prompt self-contained: what to check, where, what counts as worth telling the user. Runs that find ' +
    'nothing stay quiet; the others show up in the user\'s sidebar and Inbox. It is created switched OFF: tell the user ' +
    'to turn it on in Schedules (sidebar). Kinds: minutes (every N min, optional from/to hours and weekdays only), ' +
    'daily (at HH:MM), weekdays (at HH:MM).',
  inputSchema: { type: 'object', properties: {
    name: { type: 'string', description: 'Short name, e.g. "Monitoring".' },
    prompt: { type: 'string', description: 'What each run does, self-contained.' },
    kind: { type: 'string', enum: ['minutes', 'daily', 'weekdays'] },
    every: { type: 'number', description: 'For minutes: 15, 20, 30, 60, 120 or 240.' },
    from: { type: 'string', description: 'For minutes: active from HH:MM (host time).' },
    to: { type: 'string', description: 'For minutes: active until HH:MM.' },
    weekdays: { type: 'boolean', description: 'For minutes: Monday to Friday only.' },
    at: { type: 'string', description: 'For daily / weekdays: HH:MM (host time).' },
    model: { type: 'string', description: 'Optional "provider/model", e.g. "claude/claude-sonnet-5-5"; default: the box default.' },
  }, required: ['name', 'prompt', 'kind'] },
}, {
  name: 'schedule_list',
  description: 'The box\'s schedules (prompts that run on their own): name, when, on or off, the last run.',
  inputSchema: { type: 'object', properties: {} },
}, {
  name: 'session_compact',
  description: 'Compact THIS session and reload its saved context: once your current turn ends, claude-box sends this ' +
    'session /compact and then a message telling it to read the file in full and continue from its next step. Write the ' +
    'file first (the compress-save skill says how) and end your turn right after calling this; do not start other work. ' +
    'Web chat sessions only: in the console, ask the user to type /compact.',
  inputSchema: {
    type: 'object',
    properties: { file: { type: 'string', description: 'Absolute path of the saved context (.md) to re-read after compacting.' } },
    required: ['file'],
  },
}, {
  name: 'kb_read',
  description: 'Read the owner\'s knowledge base: one entry by id (e.g. "k12"), every entry of a topic (tasks, ' +
    'environments, deploy, operations, testing, projects, writing, replies, conflicts, workflow), or with no arguments ' +
    'the index of all entries.',
  inputSchema: { type: 'object', properties: { id: { type: 'string' }, topic: { type: 'string' } } },
}];

// ---- the knowledge base: read straight from ~/.claude/knowledge/kb.json (web-kb.js keeps it) ----
function kbCall(name, args) {
  args = args || {};
  const kb = require('./web-kb.js');
  let st = { entries: [] };
  try { st = JSON.parse(fs.readFileSync(path.join(process.env.WEB_KB_DIR || path.join(HOME, '.claude', 'knowledge'), 'kb.json'), 'utf8')); } catch (_) {}
  const live = (st.entries || []).filter((e) => e.status === 'active');
  if (!live.length) return 'The knowledge base is empty so far (it is built nightly from past sessions).';
  if (name === 'kb_search') {
    const hits = kb.search(live, String(args.query || ''), 6);
    return hits.length ? hits.map(kb.entryMd).join('\n') : 'Nothing matches "' + args.query + '". Topics: ' + Object.keys(kb.TOPICS).join(', ') + '.';
  }
  if (args.id) { const e = live.find((x) => x.id === String(args.id)); return e ? kb.entryMd(e) : 'No entry ' + args.id + '.'; }
  if (args.topic) { const es = live.filter((x) => x.topic === String(args.topic)); return es.length ? es.map(kb.entryMd).join('\n') : 'No entries in ' + args.topic + '.'; }
  return Object.keys(kb.TOPICS).map((k) => { const es = live.filter((x) => x.topic === k);
    return es.length ? '## ' + kb.TOPICS[k] + ' (' + k + ')\n' + es.map((e) => '- ' + e.id + ': ' + e.title).join('\n') : ''; }).filter(Boolean).join('\n\n');
}

// the box's sidecar, with the per-start API token (only /chat/api/* takes it)
const PORT = parseInt(process.env.WEB_TERMINAL_PORT || '7681', 10);
function api(method, p, body, timeoutMs) {
  let token = '';
  try { token = fs.readFileSync(path.join(HOME, '.claude', '.cb-api-token'), 'utf8').trim(); } catch (_) {}
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path: p,
      headers: { 'content-type': 'application/json', 'x-cb-api-token': token } }, (res) => {
      let out = ''; res.on('data', (d) => { out += d; });
      res.on('end', () => { try { resolve(JSON.parse(out)); } catch (_) { reject(new Error('HTTP ' + res.statusCode + ': ' + out.slice(0, 200))); } });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs || 30000, () => req.destroy(new Error('timeout')));
    if (data) req.write(data);
    req.end();
  });
}
function ago(sec) {
  const d = Math.max(0, Date.now() / 1000 - sec);
  return d < 3600 ? Math.round(d / 60) + 'm ago' : d < 86400 ? Math.round(d / 3600) + 'h ago' : Math.round(d / 86400) + 'd ago';
}
async function boxCall(name, args) {
  const a = args || {};
  if (name === 'box_sessions') {
    const o = await api('POST', '/chat/api/sessions', {});
    if (!o.ok) throw new Error(o.error || 'failed');
    const q = String(a.query || '').toLowerCase(), me = process.env.CB_SESSION || '';
    const list = o.sessions.filter((x) => x.token !== me && (!q || (x.title + ' ' + x.cwd).toLowerCase().includes(q))).slice(0, 60);
    if (!list.length) return 'No sessions' + (q ? ' match "' + a.query + '"' : '') + '.';
    return list.map((x) => '- ' + (x.title || '(untitled)') + ' [' + x.token + '] · ' + x.state + ' · ' + (x.lastActivity ? ago(x.lastActivity) : '?') + ' · ' + x.cwd).join('\n');
  }
  if (name === 'box_new_session') {
    const task = a.task && typeof a.task === 'object' ? Object.assign({}, a.task, {
      repos: (Array.isArray(a.task.repos) ? a.task.repos : []).map((r) => /^(https?:|git@|ssh:)/.test(String(r)) ? { url: String(r) } : String(r)) }) : null;
    const o = await api('POST', '/chat/api/new', { prompt: a.prompt, title: a.title, cwd: a.cwd, mode: a.mode, category: a.category,
      task, from: process.env.CB_SESSION || '' }, 10 * 60 * 1000);
    if (!o.ok) throw new Error(o.error || 'failed');
    return 'Started "' + (a.title || o.token) + '" [' + o.token + '] in ' + o.cwd +
      (o.task ? ' (task folder ' + o.task.slug + (o.task.created ? ', new' : ', existing') + ', branch ' + o.task.branch +
        (o.task.repos && o.task.repos.length ? ', repos: ' + o.task.repos.join(', ') : ', no repos') + ')' : '') +
      (o.task && o.task.errors && o.task.errors.length ? '\nRepo errors: ' + o.task.errors.join('; ') : '') +
      '. It runs on its own; box_send with this token to talk to it.';
  }
  const o = await api('POST', '/chat/api/send', { session: a.session, text: a.text, from: process.env.CB_SESSION || '' });
  if (!o.ok) throw new Error(o.error || 'failed');
  return 'Sent to "' + o.title + '"' + (o.woke ? ' (it was not running: started it to read the message)' : '') +
    '. Its answer comes back as a SendMessage from that session.';
}
async function scheduleCall(name, args) {
  if (name === 'schedule_list') {
    const o = await api('GET', '/chat/api/schedules');
    if (!o.ok) throw new Error(o.error || 'failed');
    if (!o.schedules.length) return 'No schedules yet.';
    return o.schedules.map((x) => '- ' + x.name + ' · ' + x.when + ' · ' + (x.enabled ? 'on' : x.proposedBy ? 'off, waits for the user to turn it on' : 'off') +
      (x.last ? ' · last run ' + new Date(x.last.at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC: ' + x.last.state + (x.last.summary ? ' (' + x.last.summary + ')' : '') : '') +
      ' · folder ' + x.folder).join('\n');
  }
  const o = await api('POST', '/chat/api/schedules', Object.assign({}, args || {}, { from: process.env.CB_SESSION || '' }));
  if (!o.ok) throw new Error(o.error || 'failed');
  return 'Made the schedule "' + o.schedule.name + '" (' + o.schedule.when + '), switched OFF. Tell the user to turn it on in ' +
    'Schedules in the sidebar. Its runs work in ' + o.schedule.folder + ' (STATE.md there is their memory).';
}
async function vaultCall(name, args) {
  if (name === 'vault_list') {
    const o = await api('POST', '/chat/api/vault/catalog', {});
    if (!o.keys || !o.keys.length) return 'The Vault has no keys yet. The user adds them in the web UI (🔐 Vault in the sidebar).';
    return (o.operations || []).map(p => `installed:${p.id} — ${p.title} (${p.input})\n`).join('') + (o.unlocked ? '' : 'The Vault is locked right now: a request will wait until the user unlocks it.\n') +
      o.keys.map((k) => '- ' + k.name + ' [' + k.kind + (k.envName ? ' ' + k.envName : '') + ']' + (k.project ? ' (' + k.project + ')' : '') +
        (k.description ? ': ' + k.description.replace(/\s+/g, ' ') : '') + (k.runOnly ? ' — run only: use vault_run' : k.defaultPath ? ' — usually goes to ' + k.defaultPath : '')).join('\n');
  }
  const a = args || {};
  if (name === 'vault_operation') {
    const o = await api('POST', '/chat/api/vault/operation', { ...a, session: process.env.CB_SESSION || '' }, 11 * 60 * 1000);
    if (!o.ok) throw new Error(o.error || 'not allowed');
    return JSON.stringify(o.result);
  }
  if (name === 'vault_run') {
    const secs = Math.min(1800, Math.max(10, Number(a.timeout) || 600));
    const o = await api('POST', '/chat/api/vault/run', { session: process.env.CB_SESSION || '', keys: a.keys, command: a.command,
      reason: a.reason, timeout: secs, cwd: process.cwd() }, 11 * 60 * 1000 + secs * 1000 + 60000);
    if (!o.ok) throw new Error(o.error || 'not allowed');
    return 'Ran (' + o.decision + '), exit ' + o.exit + '. Output (key values masked as [vault:NAME]):\n' + (o.output || '(none)');
  }
  const o = await api('POST', '/chat/api/vault/request', { session: process.env.CB_SESSION || '', name: a.name, reason: a.reason, path: a.path, cwd: process.cwd() }, 11 * 60 * 1000);
  if (o.written) return 'Allowed (' + o.decision + '): "' + a.name + '" was written to ' + o.written + '. Do not print it or commit it.' + (o.note ? '\n' + o.note : '');
  throw new Error(o.error || 'not allowed');
}

function under(p, roots) { return roots.some((r) => p === r || p.startsWith(r.replace(/\/+$/, '') + '/')); }

function showArtifact(args, cwd) {
  const raw = String((args && args.path) || '').trim();
  if (!raw) throw new Error('path is required');
  const abs = path.resolve(cwd || process.cwd(), raw);
  let real; try { real = fs.realpathSync(abs); } catch (_) { throw new Error('file not found: ' + abs); }
  if (!under(real, ROOTS)) throw new Error('the file must be under ' + ROOTS.join(' or '));
  const ext = path.extname(real).toLowerCase();
  if (!EXTS.has(ext)) throw new Error('show_artifact shows .html, .svg or .md files');
  const st = fs.statSync(real);
  if (!st.isFile()) throw new Error('not a file: ' + real);
  if (st.size > MAX) throw new Error('the file is over 8 MB');
  const dir = path.join(SNAP_DIR, crypto.createHash('sha1').update(real).digest('hex').slice(0, 16));
  fs.mkdirSync(dir, { recursive: true });
  const snap = path.join(dir, Date.now() + '-' + crypto.randomBytes(3).toString('hex') + ext);
  fs.writeFileSync(snap, fs.readFileSync(real), { flag: 'wx' });   // never over an earlier version
  const title = String((args && args.title) || path.basename(real)).replace(/\s+/g, ' ').trim().slice(0, 120);
  return { title, path: real, snapshot: snap };
}

function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'); }
function fail(id, code, message) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n'); }

function handle(msg) {
  const { id, method, params } = msg || {};
  if (method === 'initialize') {
    reply(id, { protocolVersion: (params && params.protocolVersion) || '2025-06-18', capabilities: { tools: {} },
      serverInfo: { name: 'claude-box', version: '1.0.0' } });
  } else if (method === 'tools/list') reply(id, { tools: TOOLS });
  else if (method === 'tools/call') {
    const name = params && params.name;
    if (name === 'box_sessions' || name === 'box_send' || name === 'box_new_session') {
      boxCall(name, params.arguments).then((text) => reply(id, { content: [{ type: 'text', text }] }),
        (e) => reply(id, { content: [{ type: 'text', text: 'claude-box: ' + e.message }], isError: true }));
      return;
    }
    if (name === 'vault_list' || name === 'vault_request' || name === 'vault_run' || name === 'vault_operation') {
      vaultCall(name, params.arguments).then((text) => reply(id, { content: [{ type: 'text', text }] }),
        (e) => reply(id, { content: [{ type: 'text', text: 'Vault: ' + e.message }], isError: true }));
      return;
    }
    if (name === 'kb_search' || name === 'kb_read') {
      try { reply(id, { content: [{ type: 'text', text: kbCall(name, params.arguments) }] }); }
      catch (e) { reply(id, { content: [{ type: 'text', text: 'Knowledge base: ' + e.message }], isError: true }); }
      return;
    }
    if (name === 'session_compact') {
      const f = String((params.arguments && params.arguments.file) || '');
      api('POST', '/chat/api/compact', { session: process.env.CB_SESSION || '', file: f }).then((o) => {
        if (!o.ok) throw new Error(o.error || 'failed');
        reply(id, { content: [{ type: 'text', text: 'Queued: when this turn ends, the session is compacted and then told to read ' + o.file +
          '. End your turn now with a short note to the user (where the file is); do not start other work.' }] });
      }).catch((e) => reply(id, { content: [{ type: 'text', text: 'claude-box: ' + e.message }], isError: true }));
      return;
    }
    if (name === 'schedule_create' || name === 'schedule_list') {
      scheduleCall(name, params.arguments).then((text) => reply(id, { content: [{ type: 'text', text }] }),
        (e) => reply(id, { content: [{ type: 'text', text: 'Schedules: ' + e.message }], isError: true }));
      return;
    }
    if (name === 'env_check') {
      try { reply(id, { content: [{ type: 'text', text: require('./env-check.js').envCheck(params.arguments && params.arguments.path, process.cwd()) }] }); }
      catch (e) { reply(id, { content: [{ type: 'text', text: 'env_check: ' + e.message }], isError: true }); }
      return;
    }
    if (name !== 'show_artifact') { fail(id, -32602, 'unknown tool: ' + name); return; }
    try {
      const r = showArtifact(params.arguments, process.cwd());
      // the launcher reads the JSON line; the sentence is for the model
      reply(id, { content: [{ type: 'text', text: 'Shown in the artifact panel: ' + r.title + '\n' + JSON.stringify(r) }] });
    } catch (e) {
      reply(id, { content: [{ type: 'text', text: 'Not shown: ' + e.message }], isError: true });
    }
  } else if (method === 'ping') reply(id, {});
  else if (id !== undefined && id !== null) fail(id, -32601, 'method not found: ' + method);
  // notifications (no id) need no answer
}

if (require.main === module) {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch (_) { continue; }
      try { handle(m); } catch (e) { if (m && m.id != null) fail(m.id, -32603, e.message); }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

module.exports = { showArtifact, handle, TOOLS, SNAP_DIR };
