'use strict';
// Optional, operator-installed integrations. The chat can select a profile, never
// supply an executable, arguments, file paths or environment-variable names.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const dir = '/etc/claude-box/vault-operations';
const validId = /^[a-z][a-z0-9-]{0,47}$/;
function trusted(file, folder = false) {
  const st = fs.lstatSync(file);
  return st.uid === 0 && !(st.mode & 0o022) && (folder ? st.isDirectory() : st.isFile() && st.size < 16 * 1024 * 1024);
}
function load(id) {
  if (!validId.test(id)) return null;
  try {
    const bin = dir + '/' + id;
    if (!trusted('/etc', true) || !trusted('/etc/claude-box', true) || !trusted(dir, true) || !trusted(bin) || !trusted(bin+'.json')) return null;
    fs.accessSync(bin, fs.constants.X_OK);
    const raw = fs.readFileSync(bin+'.json');
    const {title,input,fields,variables=[]} = JSON.parse(raw);
    if (typeof title !== 'string' || !title || title.length > 160 || !['env','file','token','agent'].includes(input)) return null;
    const names = a => Array.isArray(a) && a.length <= 32 && a.every(k => typeof k === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k));
    if (!names(fields) || !fields.length || !names(variables) || (input === 'env') !== !!variables.length) return null;
    const digest = crypto.createHash('sha256').update(raw).update(fs.readFileSync(bin)).digest('hex');
    return {id,title,input,fields,variables,digest};
  } catch (_) { return null; }
}
function list() {
  try { return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => load(f.slice(0,-5))).filter(Boolean); }
  catch (_) { return []; }
}
function describe(p, item, spec) {
  if (!p || !item || item.name !== spec.key || spec.operation !== 'installed:'+p.id || spec.scope || spec.url || spec.variable ||
      item.kind !== (p.input === 'agent' ? 'file' : p.input)) return null;
  const id = 'profile:' + crypto.createHash('sha256').update(JSON.stringify([p.id,p.digest,item.id,item.name,item.box])).digest('hex');
  const mode = p.input === 'agent' ? 'private SSH agent' : p.input === 'env' ? p.variables.join(', ') : p.input;
  return {id, key:item.name, operation:spec.operation, name:p.title, detail:`${item.name} · ${mode} · installed program ${p.id} · output: ${p.fields.join(', ')}`};
}
function inputs(p, value) {
  if (p.input === 'token') return {CB_INPUT_TOKEN:value};
  if (p.input !== 'env') return {};
  return Object.fromEntries(p.variables.map(k => {
    if (!Object.hasOwn(value,k) || !value[k]) throw new Error('Missing profile variable');
    return ['CB_INPUT_'+k,value[k]];
  }));
}
function project(p, output) {
  return Object.fromEntries(p.fields.map(k => {
    if (!Number.isFinite(output?.[k])) throw new Error('Invalid profile result');
    return [k,output[k]];
  }));
}
// One process group per step. No shell, inherited SSH socket, credential cache or raw stderr.
async function execute(op, item, value, signal) {
  const p = load(op.operation.slice(10));
  if (!p || describe(p,item,op)?.id !== op.id || signal?.aborted) throw new Error('Vault operation changed');
  if (process.platform !== 'linux' || fs.statfsSync('/dev/shm').type !== 0x01021994) throw new Error('Private RAM storage unavailable');
  const root = fs.mkdtempSync('/dev/shm/cb-vault-run-');
  const env = { HOME:root, TMPDIR:root, PATH:'/usr/bin:/bin' };
  const stop = new AbortController();
  const deadline = setTimeout(() => stop.abort(), 30000);
  const abort = () => stop.abort();
  signal?.addEventListener('abort',abort,{once:true});
  function run(file, args, stdin, ready) {
    return new Promise((resolve,reject) => {
      if (stop.signal.aborted) return reject(new Error('Stopped'));
      const child = spawn(file,args,{env,cwd:root,detached:true,stdio:['pipe','pipe','ignore']});
      const kill = () => { if (child.pid) try { process.kill(-child.pid,'SIGKILL'); } catch (_) {} };
      stop.signal.addEventListener('abort',kill,{once:true});
      let text = '';
      child.stdout.on('data', b => {
        text += b.toString();
        if (text.length > 65536) stop.abort();
        if (ready && text.includes('SSH_AUTH_SOCK=')) ready();
      });
      child.stdin.on('error',kill);
      child.stdin.end(stdin);
      child.on('error',reject);
      child.on('close', code => {
        stop.signal.removeEventListener('abort',kill);
        if (code === 0 && !stop.signal.aborted) resolve(text);
        else reject(new Error('Profile failed'));
      });
    });
  }
  let agent;
  try {
    Object.assign(env,inputs(p,value));
    if (p.input === 'file') {
      env.CB_INPUT_FILE = root+'/input';
      fs.writeFileSync(env.CB_INPUT_FILE,value,{mode:0o600,flag:'wx'});
    } else if (p.input === 'agent') {
      env.SSH_AUTH_SOCK = root+'/agent';
      await new Promise((resolve,reject) => {
        agent = run('/usr/bin/ssh-agent',['-D','-a',env.SSH_AUTH_SOCK],null,resolve);
        agent.then(() => reject(new Error('Agent stopped')),reject);
      });
      await run('/usr/bin/ssh-add',['-t','30','-'],value.trimEnd()+'\n');
    }
    return project(p,JSON.parse(await run(dir+'/'+p.id,[])));
  } catch (_) { throw new Error('Vault profile failed'); }
  finally {
    clearTimeout(deadline); signal?.removeEventListener('abort',abort); stop.abort();
    if (agent) await agent.catch(() => {});
    fs.rmSync(root,{recursive:true,force:true});
  }
}
module.exports = {load,list,describe,execute,inputs,project};
