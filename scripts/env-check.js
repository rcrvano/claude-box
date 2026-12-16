'use strict';
// What an env file sets, without its secrets: the cb-mcp `env_check` tool. Sessions may not read env
// files (cb-guard.js), yet they need to know which variables are there and where the database, cache or
// queue points. This reads the file here, in the MCP server, and returns only:
//   - every variable's name and whether it is empty;
//   - the value of a variable whose name says it is a place or a switch (*_HOST, *_PORT, *_DB, NODE_ENV...),
//     unless the name also hints at a secret;
//   - for a URL-like value (*_URL, *_URI, *_DSN or any value with "://"), only scheme, host and port;
//   - true / false / yes / no / on / off of any variable whose name does not hint at a secret.
// Everything else is "set (hidden)". Files the Vault wrote or a Vault run folder are refused outright.
const fs = require('fs');
const path = require('path');

const MAX = 1 << 20;
const SECRETISH = /PASS|PWD|SECRET|TOKEN|KEY|PRIVATE|CREDENTIAL|AUTH|SALT|SIGN|COOKIE|SESSION|CERT|MNEMONIC|SEED|API_?ID|CLIENT_ID|ACCOUNT_ID/i;
const PLACE = /(^|_)(HOST|HOSTNAME|HOSTS|PORT|PORTS|DB|DATABASE|DB_NAME|DATABASE_NAME|SCHEMA|NETWORK_NAME|REGION|ZONE|NAMESPACE|VHOST|ENV|ENVIRONMENT|STAGE|LOG_LEVEL|LEVEL|PROTOCOL|SCHEME|SSL|TLS|TIMEZONE|TZ|LOCALE|DIALECT|DRIVER|TYPE|MODE)$|^NODE_ENV$|^APP_ENV$/i;
const URLISH = /(^|_)(URL|URI|DSN|ENDPOINT|ADDR|ADDRESS)$/i;
const FLAG = /^(true|false|yes|no|on|off|enabled|disabled)$/i;

function unquote(v) {
  v = v.trim();
  if ((v.startsWith('"') && v.endsWith('"') && v.length > 1) || (v.startsWith("'") && v.endsWith("'") && v.length > 1)) return v.slice(1, -1);
  return v.replace(/\s+#.*$/, '');
}
// scheme://host:port of a URL-like value, never its user, password, path or query
function urlPlace(v) {
  const m = /^([a-z][\w+.-]*):\/\/(?:[^@/?#]*@)?(\[[^\]]+\]|[^/:?#,]+)(?::(\d+))?/i.exec(v);
  return m ? m[1] + '://' + m[2] + (m[3] ? ':' + m[3] : '') : '';
}
function shown(name, v) {
  if (v === '') return '(empty)';
  const secret = SECRETISH.test(name);
  if (URLISH.test(name) || /^[a-z][\w+.-]*:\/\//i.test(v)) {
    const p = urlPlace(v); return p ? p + ' (user, password, path and query hidden)' : 'set (hidden)';
  }
  if (secret) return 'set (hidden)';
  if (FLAG.test(v)) return v;
  if (PLACE.test(name) && v.length <= 100 && /^[\w.:,\-\/\[\] ]+$/.test(v)) return v;
  return 'set (hidden)';
}

function vaultWrote(file) {
  const home = process.env.HOME || '/home/node';
  const f = process.env.WEB_VAULT_WRITTEN || path.join(home, '.claude', 'web-vault-written.json');
  try { const a = JSON.parse(fs.readFileSync(f, 'utf8')); return Array.isArray(a) && a.some((x) => x && (x.path === file)); } catch (_) { return false; }
}

// -> text for the session; throws when the file cannot be checked
function envCheck(p, cwd) {
  const raw = String(p || '').trim();
  if (!raw) throw new Error('path is required');
  const abs = path.resolve(cwd || process.cwd(), raw.replace(/^~(?=\/)/, process.env.HOME || '/home/node'));
  let real; try { real = fs.realpathSync(abs); } catch (_) { throw new Error('file not found: ' + abs); }
  if (/\/cb-vault-run-[\w-]+/.test(real) || vaultWrote(abs) || vaultWrote(real)) throw new Error('the Vault wrote this file: its content stays out of sessions, even names');
  const st = fs.statSync(real);
  if (!st.isFile()) throw new Error('not a file: ' + abs);
  if (st.size > MAX) throw new Error('the file is over 1 MB: not an env file');
  const text = fs.readFileSync(real, 'utf8');
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) throw new Error('this is a key file, not an env file');
  const vars = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m) vars.set(m[1], unquote(m[2]));
  }
  if (!vars.size) throw new Error('no NAME=value lines: not an env file');
  const rows = [...vars].map(([k, v]) => '- ' + k + ': ' + shown(k, v));
  return abs + ' sets ' + vars.size + ' variable' + (vars.size === 1 ? '' : 's') + ' (secrets hidden):\n' + rows.join('\n');
}

module.exports = { envCheck, shown, urlPlace };
