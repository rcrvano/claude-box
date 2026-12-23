#!/usr/bin/env node
'use strict';
// Credential store for clodex (@bman654/clodex) inside the box: the container has no OS keyring
// (Keychain / Secret Service), so web-clodex.js points CLODEX_CREDENTIAL_HELPER here and clodex
// keeps its OAuth tokens as 0600 files under ~/.clodex-cred-store/. Same trust level as the
// other provider keys in ~/.claude/web-providers.json (mode 600).
//
// Protocol (clodex docs, credential-helpers.md) — clodex invokes this file directly:
//   <this> set <service> <account>      credential bytes on stdin, no output
//   <this> get <service> <account>      the exact bytes on stdout, no newline added
//   <this> delete <service> <account>   remove the entry
// Exit 0 = ok, 2 = not found (get/delete), anything else = failed. clodex kills the helper ten
// seconds after it starts it, so everything here is synchronous, and the credential is never
// logged: stderr is drained and discarded by clodex anyway.
const fs = require('fs');
const path = require('path');

const [, , op, service, account] = process.argv;
// clodex identifiers carry colons (e.g. the account "oauth:provider:chatgpt::probe::<uuid>")
const bad = (s) => !s || !/^[A-Za-z0-9._:-]{1,200}$/.test(s);
if ((op !== 'get' && op !== 'set' && op !== 'delete') || bad(service) || bad(account)) process.exit(1);

const dir = path.join(process.env.HOME || '/home/node', '.clodex-cred-store');
const file = path.join(dir, `${service}::${account}`);

try {
  if (op === 'set') {
    const chunks = [];
    let size = 0;
    for (;;) {
      const b = Buffer.alloc(65536);
      const n = fs.readSync(0, b);
      if (!n) break;
      size += n;
      if (size > 1024 * 1024) process.exit(1);   // clodex itself caps credentials well below this
      chunks.push(b.subarray(0, n));
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, Buffer.concat(chunks), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);                    // atomic replace, as the protocol expects
  } else if (op === 'get') {
    let data;
    try { data = fs.readFileSync(file); } catch (e) { process.exit(e.code === 'ENOENT' ? 2 : 1); }
    fs.writeFileSync(1, data);                       // exact bytes, no trailing newline
  } else {
    try { fs.unlinkSync(file); } catch (e) { process.exit(e.code === 'ENOENT' ? 2 : 1); }
  }
} catch (_) { process.exit(1); }
