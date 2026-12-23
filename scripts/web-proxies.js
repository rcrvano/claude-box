'use strict';
// One private catalog per box. Callers get IDs and loopback addresses, never upstream credentials.
const fs = require('fs');
const path = require('path');
const net = require('net');
const { randomUUID, X509Certificate } = require('crypto');
const transport = require('./clodex-proxy-tunnel');
const dir = process.env.WEB_MODELS_DIR || path.join(process.env.HOME || '/home/node', '.claude');
const file = path.join(dir, 'web-proxies.json');
const bridges = new Map(), checks = new Map();
let state;
function data() {
  if (!state) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(parsed.profiles) || !parsed.routes || typeof parsed.routes !== 'object') throw Error();
      state = parsed;
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error('Cannot read proxy settings. Check the private proxy store.');
      state = { profiles: [], routes: {} };
    }
  }
  return state;
}
function persist(next) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
    state = next;
  } catch (_) { try { fs.unlinkSync(tmp); } catch (_) {} throw new Error('Could not save proxy settings.'); }
}
function find(id) {
  const p = data().profiles.find(x => x.id === id);
  if (!p) throw new Error('Proxy not found. Choose another route.');
  return p;
}
function list() {
  return { routes: { ...data().routes }, profiles: data().profiles.map(p => ({
    id: p.id, name: p.name, location: p.location, type: p.type, host: p.host, port: p.port,
    username: p.username, hasPassword: !!p.password, hasCertificate: !!p.certificate,
    legacy: !!p.legacy, check: checks.get(p.id),
  })) };
}
function save(input) {
  const old = input.id ? find(input.id) : {};
  const id = old.id || randomUUID();
  const name = String(input.name || '').trim(), location = String(input.location || '').trim();
  const host = String(input.host || '').trim().toLowerCase(), port = Number(input.port), type = input.type;
  if (!name || name.length > 64 || location.length > 64) throw new Error('Enter a name and location of at most 64 characters each.');
  if (data().profiles.some(p => p.id !== id && p.name.toLowerCase() === name.toLowerCase())) throw new Error('Choose a unique proxy name.');
  if (!['http', 'https', 'socks5'].includes(type)) throw new Error('Select HTTP, HTTPS or SOCKS5.');
  if (!net.isIP(host) && (host.length > 253 || !host.split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)))) throw new Error('Enter a host without a scheme or credentials.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Enter a port between 1 and 65535.');
  const username = String(input.username || '');
  const changed = old.id && (old.host !== host || old.port !== port || old.type !== type || old.username !== username);
  if (changed && old.password && !input.password && !input.clearPassword) throw new Error('Re-enter or clear the password for the new endpoint.');
  const password = input.clearPassword ? '' : String(input.password || old.password || '');
  if ((password && !username) || /[:\r\n]/.test(username) || username.length > 255 || password.length > 4096) throw new Error('Check the proxy username and password.');
  let certificate = type === 'https' && !input.clearCertificate ? String(input.certificate || old.certificate || '').trim() : '';
  if (certificate) {
    try {
      if (!/^-----BEGIN CERTIFICATE-----[a-z0-9+/=\s]+-----END CERTIFICATE-----$/i.test(certificate)) throw Error();
      certificate = new X509Certificate(certificate).toString();
    } catch (_) { throw new Error('Select a single public PEM certificate, not a private key.'); }
  }
  const row = { id, name, location, type, host, port, username, password, certificate, version: randomUUID() };
  const profiles = old.id ? data().profiles.map(p => p.id === id ? row : p) : [...data().profiles, row];
  persist({ ...data(), profiles }); checks.delete(id);
  return id;
}
function remove(id) {
  find(id);
  if (Object.values(data().routes).includes(id)) throw new Error('This proxy is assigned. Change its routes in Models first.');
  persist({ ...data(), profiles: data().profiles.filter(x => x.id !== id) });
  checks.delete(id);
}
function assign(ref, route) {
  if (!/^[a-z]+(?:\/\S+)?$/.test(ref)) throw new Error('Invalid model reference.');
  const reset = ref.includes('/') ? 'inherit' : 'box';
  const routes = { ...data().routes };
  if (route === reset) delete routes[ref];
  else {
    if (route !== 'direct') find(route);
    routes[ref] = route;
  }
  persist({ ...data(), routes });
}
function routeFor(ref) {
  const { routes } = data();
  return routes[ref] || routes[ref.split('/')[0]] || 'box';
}
// Missing profiles must remain visible in Settings. envFor still refuses to use them.
function version(route) {
  return ['box', 'direct'].includes(route) ? route : data().profiles.find(p => p.id === route)?.version;
}

// The old prototype saved a temporary local relay, not the upstream. Keep the assignment
// fail-closed until the owner supplies the real upstream via Edit. Never read a shell script.
function migrate(raw) {
  if (!raw || data().imported) return;
  let url;
  try { url = new URL(raw); } catch (_) { throw new Error('Invalid legacy proxy.'); }
  const legacy = /^(?:localhost\.?|127\..*|\[::1\])$/i.test(url.hostname);
  const row = { id: randomUUID(), name: 'ChatGPT (imported)', location: '', type: url.protocol.slice(0, -1),
    host: url.hostname, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)), legacy,
    username: decodeURIComponent(url.username), password: decodeURIComponent(url.password), version: randomUUID() };
  if (!['http', 'https'].includes(row.type)) throw new Error('Invalid legacy proxy type.');
  persist({ imported: true, profiles: [...data().profiles, row], routes: { clodex: row.id, ...data().routes } });
}
// A single SDK turn can make several requests, with tool calls between them. Keep the old
// loopback listeners until the last turn using that binding finishes, not just until SSE ends.
const leases = new Map();
function hold(binding) {
  if (!binding) return () => {};
  const lease = leases.get(binding) || { count: 0 };
  leases.set(binding, lease);
  lease.count++;
  return () => {
    if (--lease.count) return;
    leases.delete(binding);
    lease.close?.();
  };
}
// claude-default execs Claude in the same PID. A marker holds the console's route until
// that process exits; it contains no configuration. Check only on retirement and cleanup.
const consoleDir = path.join(dir, 'model-consoles');
const retiring = new Map();
function consoleActive(binding) {
  let names;
  try { names = fs.readdirSync(consoleDir); } catch (_) { return false; }
  let active = false;
  for (const name of names) {
    const match = /^([a-f0-9-]+)\.([1-9]\d*)$/.exec(name);
    if (!match) continue;
    if (!fs.existsSync('/proc/' + match[2])) {
      try { fs.unlinkSync(path.join(consoleDir, name)); } catch (_) {}
    } else if (match[1] === String(binding)) active = true;
  }
  return active;
}
function whenIdle(binding, close) {
  const lease = leases.get(binding);
  if (lease) lease.close = () => whenIdle(binding, close);
  else if (consoleActive(binding)) {
    const timer = setTimeout(() => { retiring.delete(binding); whenIdle(binding, close); }, 30000).unref();
    retiring.set(binding, { timer, close });
  } else close();
}
function close() {
  const active = [...leases.values()];
  leases.clear();
  for (const lease of active) lease.close?.();
  for (const entry of retiring.values()) { clearTimeout(entry.timer); entry.close(); }
  retiring.clear();
  for (const b of bridges.values()) b.server.close();
  bridges.clear();
}
function prepare() {
  const active = new Set(Object.values(data().routes));
  for (const [id, b] of bridges) {
    if (!active.has(id) || version(id) !== b.version) {
      bridges.delete(id);
      whenIdle(b.binding, () => b.server.close());
    }
  }
  return Promise.all(data().profiles.filter(p => active.has(p.id) && !p.legacy).map(p => {
    if (bridges.has(p.id)) return bridges.get(p.id).ready;
    const server = transport.create(p), entry = { server, version: p.version, binding: randomUUID() };
    bridges.set(p.id, entry);
    entry.ready = new Promise((resolve, reject) => {
      server.on('error', () => {
        if (bridges.get(p.id) === entry) bridges.delete(p.id);
        reject(new Error('Could not start local proxy.'));
      });
      server.listen(0, '127.0.0.1', () => { server.unref(); resolve(); });
    });
    return entry.ready;
  }));
}
function envFor(route, base) {
  const env = { ...base };
  if (route === 'box') return env;
  for (const k of Object.keys(env)) if (/^(http|https|all|no)_proxy$/i.test(k)) delete env[k];
  if (route === 'direct') return env;
  const p = find(route), bridge = bridges.get(route);
  if (p.legacy) throw new Error('Replace the temporary relay in Settings > Proxies before using ChatGPT.');
  if (!bridge || bridge.version !== p.version || !bridge.server.listening) throw new Error('Proxy not ready. Check Settings > Proxies.');
  const proxy = `http://127.0.0.1:${bridge.server.address().port}`;
  return { ...env, HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy,
    NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1' };
}
const CERT_ERROR = /self[- ]signed|unable to (?:verify|get local issuer)|SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF|DEPTH_ZERO|ERR_TLS_CERT/i;
async function check(id) {
  const p = find(id);
  let result;
  try {
    if (p.legacy) throw Error();
    result = { ok: true, ...await transport.check(p) };
  } catch (e) {
    result = /407/.test(e.message)
      ? { ok: false, error: 'Proxy authentication failed.' }
      : { ok: false, error: 'Connection failed. Check the endpoint, credentials and TLS certificate.' };
    // A private proxy usually presents its own certificate: offer one-click trust in Settings.
    if (p.type === 'https' && CERT_ERROR.test(e.message)) {
      try {
        const c = await transport.cert(p);
        result.needsCert = true;
        result.fingerprint = c.fingerprint;
        result.error = 'The proxy uses its own certificate that the box does not trust yet.';
      } catch (_) {}
    }
  }
  if (data().profiles.includes(p)) checks.set(id, result);
  return result;
}
// Trust-on-first-use: pin the certificate the proxy presents. Settings shows the fingerprint,
// so it can still be checked out-of-band against the proxy server itself.
async function trust(id) {
  const p = find(id);
  if (p.legacy) throw new Error('Replace the temporary relay in Settings > Proxies first.');
  if (p.type !== 'https') throw new Error('Only HTTPS proxies present a certificate.');
  const { pem } = await transport.cert(p);
  if (!/^-----BEGIN CERTIFICATE-----/.test(pem)) throw new Error('The proxy did not present a certificate.');
  persist({ ...data(), profiles: data().profiles.map(x => x.id === id ? { ...x, certificate: pem, version: randomUUID() } : x) });
  checks.delete(id);
}
// Test unsaved form values (Settings "Test" button). Blank secrets fall back to the stored
// profile's, and a private HTTPS proxy's own certificate is fetched, retried once and returned
// to the form — pinned on the next save. Only public data (verdict, certificate) goes back.
async function testDraft(input) {
  const type = input.type, host = String(input.host || '').trim().toLowerCase(), port = Number(input.port);
  if (!['http', 'https', 'socks5'].includes(type) || !host || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Fill in the type, host and port first.');
  const old = input.id ? find(input.id) : {};
  const profile = { type, host, port, username: String(input.username || ''),
    password: String(input.password || '') || old.password || '',
    certificate: String(input.certificate || '').trim() || old.certificate || '' };
  try {
    return { ok: true, ...await transport.check(profile) };
  } catch (e) {
    const verdict = /407/.test(e.message)
      ? { ok: false, error: 'Proxy authentication failed.' }
      : { ok: false, error: 'Connection failed. Check the endpoint, credentials and TLS certificate.' };
    if (type === 'https' && !profile.certificate && CERT_ERROR.test(e.message)) {
      try {
        const c = await transport.cert(profile);
        try {
          const good = await transport.check({ ...profile, certificate: c.pem });
          return { ok: true, ...good, fetched: c };
        } catch (_) {
          return { ...verdict, error: 'The proxy uses its own certificate that the box does not trust yet.', needsCert: true, fingerprint: c.fingerprint };
        }
      } catch (_) {}
    }
    return verdict;
  }
}
const binding = route => bridges.get(route)?.binding;
module.exports = { list, save, remove, assign, routeFor, version, binding, hold, whenIdle, consoleDir, consoleActive, migrate, prepare, close, envFor, check, trust, testDraft };
