#!/usr/bin/env node
'use strict';
// cb-guard: keeps secret files out of Claude sessions. A PreToolUse check for every session of the
// box: console sessions run it as a command hook (/etc/claude-code/managed-settings.json), chat
// sessions call decide() in-process (web-chat.js). It denies a tool call that would put a secret
// file's content into the conversation:
//   - files the Vault wrote (web-vault.js records them in ~/.claude/web-vault-written.json), the
//     Vault's temporary run folders (/tmp/cb-vault-run-*), the box's API token;
//   - files that look like secrets: .env / .env.* (not .env.example and the like), *.env, keys and
//     certificates (*.pem, *.key, id_rsa…), kubeconfigs, .netrc, .pgpass, cloud credentials.
// Read / Edit / MultiEdit / NotebookEdit on such a file, Grep in it (or in a folder holding a Vault
// file), and Bash commands that name one together with something that prints it (cat, grep, head,
// cp, python…) or dump the environment after loading it. Writing such a file is allowed, and so is
// using it without reading (a tool that loads its own .env, `source` before a command).
// It is a guard against accidents, not a sandbox: a command that hides the name can still get
// through. For keys that must never be readable, the Vault's "run only" keys and vault_run keep
// the value off the disk altogether.
const fs = require('fs');
const path = require('path');

const HOME = process.env.HOME || '/home/node';
const WRITTEN = process.env.WEB_VAULT_WRITTEN || path.join(HOME, '.claude', 'web-vault-written.json');
const RUN_DIR = /\/cb-vault-run-[\w-]+/;

const SAFE_ENV = /^\.env\.(example|sample|template|dist|defaults?|schema)$|\.env\.(example|sample|template)$/i;
function secretName(p) {
  const b = path.basename(String(p || ''));
  if (!b || SAFE_ENV.test(b)) return false;
  if (/^web-(?:(?:providers|proxies)\.json|provider\.env)(?:\..*\.tmp)?$/.test(b) || /(^|\/)\.clodex-cred-store(\/|$)/.test(String(p))) return true;
  if (b === '.env' || /^\.env\.[\w.-]+$/.test(b) || /\.env$/i.test(b)) return true;
  if (/\.(pem|key|p12|pfx|jks|keystore|ppk)$/i.test(b) && !/\.pub$/i.test(b)) return true;
  if (/^id_(rsa|ed25519|ecdsa|dsa)$/.test(b)) return true;
  if (/^kubeconfig/i.test(b) || /^\.(netrc|pgpass|git-credentials)$/.test(b) || b === '.cb-api-token') return true;
  const s = String(p).replace(/\\/g, '/');
  return /(^|\/)\.kube\/config$/.test(s) || /(^|\/)\.aws\/credentials$/.test(s) ||
    /(^|\/)\.config\/gcloud\/(credentials\.db|application_default_credentials\.json)$/.test(s) || /(^|\/)\.docker\/config\.json$/.test(s);
}
function written() {
  try { const a = JSON.parse(fs.readFileSync(WRITTEN, 'utf8')); return Array.isArray(a) ? a.map((x) => x.path).filter(Boolean) : []; } catch (_) { return []; }
}
function abs(p, cwd) { return path.resolve(cwd || process.cwd(), String(p || '').replace(/^~(?=\/)/, HOME)); }
function real(p) { try { return fs.realpathSync(p); } catch (_) { return p; } }
// a secret file? -> why (or '')
function secretFile(p, cwd, w) {
  if (!p) return '';
  const a = abs(p, cwd), r = real(a);
  if (w.some((x) => x === a || x === r)) return a + ' was written by the Vault';
  if (RUN_DIR.test(a)) return a + ' is in a Vault run folder';
  if (secretName(a) || secretName(r)) return a + ' looks like a secrets file';
  return '';
}

const READERS = /(^|[\s;&|(`$])(cat|tac|nl|less|more|most|head|tail|bat|batcat|grep|egrep|fgrep|rg|ag|ack|awk|gawk|sed|cut|sort|uniq|wc|strings|xxd|od|hexdump|base64|base32|openssl|gpg|diff|cmp|comm|paste|join|column|fold|fmt|pr|tr|iconv|jq|yq|python[0-9.]*|node|deno|bun|perl|ruby|php|lua|cp|scp|rsync|dd|install|curl|wget|nc|vi|vim|nvim|nano|emacs|code|view|xargs|git\s+(?:diff|show|log|add|stash\s+show))(?=$|[\s;&|)])/;
const DUMPS = /(^|[\s;&|(])(printenv|declare\s+-[a-z]*p|export\s+-p|typeset|compgen\s+-v|set\s*($|[;&|>]))|(^|[\s;&|(])env\s*($|[;&|>])|\becho\b[^;&|]*\$|\bprintf\b[^;&|]*\$/;
// the first secret file a piece of a command names -> why (or '')
function wordsHit(seg, cwd, w, base) {
  const words = seg.split(/[\s<>()`'"]+/).map((t) => t.replace(/^[=:]+|[,]+$/g, '')).filter(Boolean);
  for (const t of words) {
    const v = t.includes('=') && !t.startsWith('/') && !t.startsWith('.') ? t.slice(t.indexOf('=') + 1) : t;
    if (!v || /^-/.test(v) || /^\$/.test(v)) continue;
    if (v.includes('/') || v.startsWith('.') || /\.\w+$/.test(v) || base.has(v) || secretName(v)) {
      const why = secretFile(v, cwd, w) || (base.has(path.basename(v)) ? v + ' has the name of a file the Vault wrote' : '');
      if (why) return why;
    }
  }
  return RUN_DIR.test(seg) ? 'the command reaches into a Vault run folder' : '';
}
function bashCheck(cmd, cwd, w) {
  const c = String(cmd || '');
  const base = new Set(w.map((x) => path.basename(x)).filter((b) => b.length > 4));
  let any = '';
  for (const seg of c.split(/&&|\|\||[;|&\n]/)) {
    const why = wordsHit(seg, cwd, w, base);
    if (!why) continue;
    any = any || why;
    // "cp template .env": the secret file is only where the copy goes
    const cp = /^\s*(?:cp|install)\s+(?:-\S+\s+)*(\S+)\s+(\S+)\s*$/.exec(seg);
    if (cp && !wordsHit(cp[1], cwd, w, base)) continue;
    if (READERS.test(seg) || /(^|[^<])<(?![<(])\s*\S/.test(seg)) return why + ', and the command would print or copy it';
  }
  if (any && DUMPS.test(c)) return any + ', and the command prints the environment it loads';
  return '';
}
function grepCheck(i, cwd, w) {
  const p = i.path ? abs(i.path, cwd) : abs('.', cwd);
  const f = secretFile(p, cwd, w);
  if (f) return f;
  const g = String(i.glob || '');
  if (g && ((/\.env/.test(g) && !/example|sample|template/.test(g)) || secretName(g.replace(/\*+/g, 'x').replace(/[{}]/g, '')))) return 'the search pattern ' + g + ' targets secrets files';
  const d = real(p).replace(/\/+$/, '') + '/';
  const inside = w.find((x) => x.startsWith(d) && fs.existsSync(x));
  return inside ? 'the folder holds ' + inside + ', a file the Vault wrote (search a narrower path)' : '';
}

// input: {tool_name, tool_input, cwd} -> '' (allow) or the reason for denying
function decide(input) {
  const t = (input && input.tool_name) || '', i = (input && input.tool_input) || {}, cwd = (input && input.cwd) || process.cwd();
  const w = written();
  if (t === 'Read' || t === 'Edit' || t === 'MultiEdit') return secretFile(i.file_path, cwd, w);
  if (t === 'NotebookEdit' || t === 'NotebookRead') return secretFile(i.notebook_path, cwd, w);
  if (t === 'Grep') return grepCheck(i, cwd, w);
  if (t === 'Bash') return bashCheck(i.command, cwd, w);
  return '';
}
function message(why) {
  return 'Blocked by claude-box: ' + why + '. Secret files must not be read into the session (their content would go into ' +
    'the transcript and to the model). Use the file without reading it: run the program that loads it itself, or, for keys ' +
    'from the Vault, run the command with vault_run (the box injects the keys and masks them in the output). To see which ' +
    'variables an env file sets and where hosts and ports point, call env_check {path} (secret values stay hidden). Do not look ' +
    'for another way to read it; if you really need a value, ask the user.';
}
// the PreToolUse answer, for the SDK hook and the command hook alike
function hookOutput(input) {
  const why = decide(input);
  return why ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: message(why) } } : {};
}

module.exports = { decide, hookOutput, secretName, message, WRITTEN };

if (require.main === module) {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { buf += d; });
  process.stdin.on('end', () => {
    let input = {}; try { input = JSON.parse(buf || '{}'); } catch (_) {}
    let out = {};
    try { out = hookOutput(input); } catch (_) {}
    process.stdout.write(JSON.stringify(out));
  });
}
