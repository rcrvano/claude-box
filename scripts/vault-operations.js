'use strict';
// Fixed read operations only. No child inherits the chat, provider or sidecar environment.
// Pass input over a private pipe, never in argv. Only projected results cross back.
const https = require('node:https');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const titles = new Map([['status', 'Check HTTP status'], ['metric', 'Read numeric metric'], ['alerts', 'Count Grafana alerts'],
  ['pods', 'Read Kubernetes pod health'], ['pod-metrics', 'Read Kubernetes CPU and memory']]);
const isCluster = op => op === 'pods' || op === 'pod-metrics';
function target(url) {
  if (typeof url !== 'string' || url.length > 512 || !/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[a-zA-Z0-9._~/-]*)?$/.test(url)) return null;
  try { const u = new URL(url); return u.href === url || u.href === url + '/' ? u.href : null; } catch (_) { return null; }
}
function describe(item, spec) {
  const { operation = 'status', variable = '', scope = '' } = spec;
  if (!titles.has(operation) || !item || item.name !== spec.key || typeof scope !== 'string' || typeof variable !== 'string') return null;
  const kube = isCluster(operation), url = kube ? '' : target(spec.url);
  if (kube) {
    if (item.kind !== 'file' || spec.url || variable || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(scope)) return null;
  } else {
    if (!url || !['token','env'].includes(item.kind)) return null;
    if (item.kind === 'env' ? !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(variable) : variable) return null;
    if (operation === 'metric' ? !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(scope) : scope) return null;
  }
  const key = item.name, label = key + (variable ? ' / ' + variable : '');
  const detail = kube ? `${key} · Current kubeconfig context · namespace ${scope} · read only` :
    `${label} · Sends Bearer authorization to this exact address.` + (scope ? ` Numeric field: ${scope}` : '');
  const id = 'op:' + crypto.createHash('sha256').update(JSON.stringify([item.id, item.box, key, operation, url, scope, variable])).digest('hex');
  return { id, key, operation, url, scope, variable, name: titles.get(operation), detail };
}
function yamlParser() {
  return require('/opt/claude-web-chat/node_modules/yaml');
}
function yamlAvailable() { try { return !!yamlParser(); } catch (_) { return false; } }
function clusterRequest(text, spec) {
  const bad = () => { throw new Error('Unsupported kubeconfig'); };
  const c = text.trim().startsWith('{') ? JSON.parse(text) : yamlParser().parse(text, { maxAliasCount: 0, logLevel: 'silent' });
  function select(list, name, field) {
    const rows = Array.isArray(list) && list.filter(r => r?.name === name);
    if (!name || !rows || rows.length !== 1 || !rows[0][field]) bad();
    return rows[0][field];
  }
  const ctx = select(c?.contexts, c?.['current-context'], 'context');
  const user = select(c.users, ctx.user, 'user'), cluster = select(c.clusters, ctx.cluster, 'cluster');
  const base = target(cluster.server);
  if (!base || Object.keys(cluster).some(k => !['server','certificate-authority-data','extensions'].includes(k)) ||
      Object.keys(user).some(k => !['token','client-certificate-data','client-key-data'].includes(k))) bad();
  const options = { headers: {} };
  if (cluster['certificate-authority-data']) options.ca = Buffer.from(cluster['certificate-authority-data'], 'base64');
  if (user.token && !user['client-key-data'] && !user['client-certificate-data']) options.headers.Authorization = 'Bearer ' + user.token;
  else if (!user.token && user['client-key-data'] && user['client-certificate-data']) {
    options.cert = Buffer.from(user['client-certificate-data'], 'base64');
    options.key = Buffer.from(user['client-key-data'], 'base64');
  } else bad();
  const api = spec.operation === 'pods' ? '/api/v1' : '/apis/metrics.k8s.io/v1beta1';
  return { url: base.replace(/\/$/, '') + api + '/namespaces/' + spec.scope + '/pods', options };
}
// Do not follow redirects, pass raw response bodies to chats, or log service errors.
function getJson(url, options) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Service request failed'));
    const req = https.get(url, { ...options, agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(15000) }, res => {
      if (res.statusCode !== 200) { res.destroy(); fail(); return; }
      const chunks = []; let bytes = 0;
      res.on('data', chunk => {
        if ((bytes += chunk.length) > 8 * 1024 * 1024) { res.destroy(); fail(); return; }
        chunks.push(chunk);
      });
      res.on('error', fail);
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch (_) { fail(); } });
    });
    req.on('error', fail);
  });
}
function quantity(s) { return typeof s === 'string' && /^\d{1,20}(?:\.\d{1,9})?(?:n|u|m|[KMGTPE]i?)?$/.test(s) ? s : null; }
async function monitor(spec, value, get = getJson) {
  if (isCluster(spec.operation)) {
    const {url, options} = clusterRequest(value, spec);
    const data = await get(url, options);
    if (!Array.isArray(data.items) || data.items.length > 1000 || data.metadata?.continue) throw new Error('Incomplete listing');
    return { pods: data.items.map(p => {
      const name = p.metadata?.name;
      if (typeof name !== 'string' || !/^[a-z0-9.-]{1,253}$/.test(name)) throw new Error('Invalid pod');
      if (spec.operation === 'pod-metrics') return { name, containers: p.containers.map(c => ({ cpu: quantity(c.usage.cpu), memory: quantity(c.usage.memory) })) };
      const statuses = p.status?.containerStatuses || [];
      const phase = ['Pending','Running','Succeeded','Failed'].includes(p.status?.phase) ? p.status.phase : 'Unknown';
      return { name, phase, ready: statuses.filter(c => c.ready === true).length, containers: p.spec?.containers?.length ?? statuses.length,
        restarts: statuses.reduce((n,c) => n + (Number.isSafeInteger(c.restartCount) ? c.restartCount : 0), 0) };
    }) };
  }
  const data = await get(spec.url, { headers: { Authorization: 'Bearer ' + value } });
  if (spec.operation === 'alerts' && Array.isArray(data)) return { total: data.length, alerting: data.filter(r => r.state === 'alerting').length };
  if (spec.operation === 'metric') {
    const n = spec.scope.split('.').reduce((v,k) => v && typeof v === 'object' && Object.hasOwn(v,k) ? v[k] : undefined, data);
    if (Number.isFinite(n)) return { value: n };
  }
  throw new Error('Unexpected service response');
}
function execute(spec, value, signal) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Vault operation failed'));
    const child = execFile(process.execPath, [__filename], { cwd:'/', env:{}, timeout:20000, signal, killSignal:'SIGKILL', maxBuffer:512*1024 }, (err, out) => {
      if (err) return fail();
      try { resolve(JSON.parse(out)); } catch (_) { fail(); }
    });
    child.stdin.on('error', fail);
    child.stdin.end(JSON.stringify({ spec, value }));
  });
}
module.exports = { describe, monitor, execute, yamlAvailable };
if (require.main === module) {
  (async () => {
    let text = '';
    process.stdin.setEncoding('utf8');
    for await (const part of process.stdin) text += part;
    const {spec,value} = JSON.parse(text);
    process.stdout.write(JSON.stringify(await monitor(spec,value)));
  })().catch(() => { process.exitCode = 1; });
}
