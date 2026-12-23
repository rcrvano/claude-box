'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-operations-'));
process.env.HOME = tmp;
process.env.WEB_VAULT_FILE = path.join(tmp, 'store');
process.env.WEB_VAULT_LOG = path.join(tmp, 'log');
process.env.WEB_VAULT_WRITTEN = path.join(tmp, 'written');
const vault = require('../scripts/web-vault');
const access = require('../scripts/schedule-access');
const check = 'mcp__schedule__vault_check';
const kube = { key: 'Cluster', operation: 'pods', scope: 'app' };
const config = { 'current-context': 'monitor', contexts: [{ name: 'monitor', context: { cluster: 'example', user: 'viewer' } }],
  clusters: [{ name: 'example', cluster: { server: 'https://cluster.example.com:6443' } }],
  users: [{ name: 'viewer', user: { token: 'synthetic-credential' } }] };
vault.setup({password:'only-a-test'});
const cluster = vault.put({ name: kube.key, kind: 'file', value: JSON.stringify(config) });
vault.put({ name: 'Monitoring', kind: 'env', value: 'API_KEY=synthetic-value\nOTHER=unused' });
vault.put({ name: 'Service', kind: 'token', value: 'test-token' });
test.after(() => fs.rmSync(tmp, {recursive:true, force:true}));

test('read-only cluster permissions bind namespace, operation and file version', async () => {
  const op = vault.scheduleOperation(kube);
  assert.ok(op);
  assert.match(op.detail, /Cluster/);
  assert.match(op.detail, /app/);
  assert.notEqual(vault.scheduleOperation({ ...kube, scope: 'other' }).id, op.id);
  for (const spec of [{ operation:'exec' }, { scope:'../other' }, { scope:'' }, { key:'Service' }, { url:'https://other.example.com' }]) {
    assert.equal(vault.scheduleOperation({...kube,...spec}), null);
  }
  const s = { grants: [op] }, run = { used: [], missing: [] };
  const policy = access.createAccess(s, run, tmp, vault, () => s, () => {});
  assert.equal(policy.allow(check, kube), true);
  assert.equal(policy.allow(check, {...kube, operation:'pod-metrics'}), false);
  assert.equal(run.missing[0].operation, 'pod-metrics');
  assert.deepEqual(run.used, []);
  assert.doesNotMatch(JSON.stringify(run), /synthetic/);
  assert.ok(access.permissions(s,vault).credentials.some(k => k.name === 'Cluster' && k.kind === 'file'));
});

test('one named env field, URL and metric are reviewed together; no arbitrary command or env key injection', () => {
  const spec = { operation:'metric', key:'Monitoring', variable:'API_KEY', url:'https://metrics.example.com/api', scope:'service.count' };
  const op = vault.scheduleOperation(spec);
  assert.equal(op.operation, 'metric');
  assert.match(op.detail, /API_KEY/);
  assert.notEqual(vault.scheduleOperation({...spec, variable:'OTHER'}).id, op.id);
  assert.notEqual(vault.scheduleOperation({...spec, scope:'service.total'}).id, op.id);
  for (const patch of [{variable:''}, {variable:'A=B'}, {url:'http://example.com'}, {operation:'bash'}, {scope:'__proto__'}]) {
    assert.equal(vault.scheduleOperation({...spec,...patch}), null);
  }
  assert.equal(vault.scheduleOperation({ key:'Service', operation:'alerts', url:'https://grafana.example.com/api/alerts' }).operation, 'alerts');
});

test('cluster adapter emits only pod health and never follows kubeconfig plugins or file references', async () => {
  const ops = require('../scripts/vault-operations');
  const payload = { items: [{metadata:{name:'api-1',annotations:{notes:'private'}},spec:{env:'private'},status:{phase:'Running',containerStatuses:[{ready:true,restartCount:3}]}}] };
  const result = await ops.monitor(kube, JSON.stringify(config), async (url, options) => {
    assert.equal(url, 'https://cluster.example.com:6443/api/v1/namespaces/app/pods');
    assert.equal(options.headers.Authorization, 'Bearer synthetic-credential');
    return payload;
  });
  assert.deepEqual(result, {pods:[{name:'api-1',phase:'Running',ready:1,containers:1,restarts:3}]});
  for (const extra of [{exec:{}},{tokenFile:'external'},{'client-key':'external'},{'auth-provider':{}}]) {
    const bad = structuredClone(config); Object.assign(bad.users[0].user,extra);
    await assert.rejects(ops.monitor(kube,JSON.stringify(bad),async()=>payload), /config/);
  }
});

test('the image parses YAML kubeconfigs with embedded credentials', t => {
  const ops = require('../scripts/vault-operations');
  if (!ops.yamlAvailable()) return t.skip('YAML parser requires the updated box image');
  const yaml = `current-context: monitor\ncontexts:\n- name: monitor\n  context: {cluster: example, user: viewer}\nclusters:\n- name: example\n  cluster: {server: 'https://cluster.example.com:6443'}\nusers:\n- name: viewer\n  user: {token: synthetic-credential}\n`;
  return ops.monitor(kube,yaml,async()=>({items:[]})).then(result => assert.deepEqual(result,{pods:[]}));
});

test('metric and alert adapters return numeric summaries, not the service payload', async () => {
  const ops = require('../scripts/vault-operations');
  const spec = { operation:'metric', url:'https://metrics.example.com/api', scope:'service.count' };
  assert.deepEqual(await ops.monitor(spec,'fake',async()=>({service:{count:42},private:'hidden'})), {value:42});
  await assert.rejects(ops.monitor(spec,'fake',async()=>({service:{count:'private'}})));
  assert.deepEqual(await ops.monitor({...spec,operation:'alerts'},'fake',async()=>[{state:'alerting',message:'private'},{state:'ok'}]), {total:2,alerting:1});
  const usage = await ops.monitor({...kube,operation:'pod-metrics'}, JSON.stringify(config), async url=>{
    assert.match(url,/\/apis\/metrics.k8s.io\/v1beta1\/namespaces\/app\/pods$/);
    return {items:[{metadata:{name:'api-1'},containers:[{usage:{cpu:'172m',memory:'512Mi',label:'private'}}]}]};
  });
  assert.deepEqual(usage,{pods:[{name:'api-1',containers:[{cpu:'172m',memory:'512Mi'}]}]});
});

test('installed operations pin executable and credential type, never accept session commands, and return only declared numbers', () => {
  const profiles = require('../scripts/vault-profiles');
  const profile = {id:'summary', title:'Read queue depth', input:'env', fields:['depth'], variables:['BROKER'], digest:'v1'};
  const key = {name:'Monitor',id:'a',kind:'env',box:{}};
  const spec = {key:'Monitor',operation:'installed:summary'};
  const p = profiles.describe(profile,key,spec);
  assert.equal(p.operation,'installed:summary');
  assert.match(p.detail,/BROKER/);
  assert.notEqual(profiles.describe({...profile,digest:'v2'},key,spec).id,p.id);
  assert.equal(profiles.describe(profile,{...key,kind:'token'},spec),null);
  assert.equal(profiles.describe(profile,key,{...spec,scope:'override'}),null);
  assert.equal(vault.scheduleOperation({...spec,key:'Monitoring',operation:'installed:../other'}),null);
  assert.deepEqual(profiles.project(profile,{depth:17,other:'hidden'}),{depth:17});
  assert.throws(()=>profiles.project(profile,{depth:'hidden'}));
  assert.deepEqual(profiles.inputs(profile,{BROKER:'fake',UNUSED:'private'}),{CB_INPUT_BROKER:'fake'});
  assert.throws(()=>profiles.inputs(profile,{UNUSED:'private'}));
  for (const mode of ['file','agent']) assert.ok(profiles.describe({...profile,input:mode,variables:[]},{...key,kind:'file'},spec));
});

test('the installed runner isolates inputs and cleans RAM paths even when an operation fails', async t => {
  if (process.platform !== 'linux') return t.skip('Linux runner');
  const vm = require('node:vm');
  const {EventEmitter} = require('node:events');
  const {PassThrough} = require('node:stream');
  let input, written, cleanup, command, error, env, agentClosed;
  const fake = {
    statfsSync: () => ({type:0x01021994}), mkdtempSync: () => '/dev/shm/mock-private',
    lstatSync: () => ({uid:0,mode:0o755,isDirectory:()=>true,isFile:()=>true,size:10}), accessSync(){}, constants:fs.constants,
    readFileSync: f => f.endsWith('.json') ? JSON.stringify({title:'Depth',input,fields:['count']}) : 'fixture',
    rmSync: f => {cleanup=f;}, writeFileSync: (f,v,opts) => {written={f,v,opts};},
  };
  function spawn(file,args,opts){
    const ch=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),pid:42});
    if (file==='/usr/bin/ssh-agent') {
      agentClosed=()=>ch.emit('close',1);
      queueMicrotask(()=>ch.stdout.write('SSH_AUTH_SOCK=mock;'));
    } else {
      if(file!=='/usr/bin/ssh-add'){command=file; env={...opts.env};}
      queueMicrotask(()=>{ch.stdout.write('{"count":7,"ignore":"not-returned"}');ch.emit('close',error?1:0);});
    }
    return ch;
  }
  const box = {module:{},process:{platform:'linux',kill:()=>agentClosed?.()},AbortController,setTimeout,clearTimeout,
    require: name=>name==='node:fs'?fake:name==='node:child_process'?{spawn}:require(name)};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../scripts/vault-profiles.js'),'utf8'),box);
  const p=box.module.exports;
  for (input of ['token','file','agent']) {
    cleanup=null;
    const item={id:'id',name:'example',kind:input==='agent'?'file':input,box:{}};
    const op=p.describe(p.load('depth'),item,{key:item.name,operation:'installed:depth'});
    const result=await p.execute(op,item,'synthetic');
    assert.equal(JSON.stringify(result),'{"count":7}');
    assert.equal(command,'/etc/claude-box/vault-operations/depth');
    assert.equal(cleanup,'/dev/shm/mock-private');
    assert.equal(env.CB_INPUT_TOKEN,input==='token'?'synthetic':undefined);
    assert.equal(env.SSH_AUTH_SOCK,input==='agent'?cleanup+'/agent':undefined);
    assert.equal(env.CB_INPUT_FILE,input==='file'?cleanup+'/input':undefined);
    if(input==='file') assert.equal(written.opts.mode,0o600);
    assert.equal(env.NODE_OPTIONS,undefined);
    cleanup=null; error=true;
    await assert.rejects(p.execute(op,item,'synthetic'),/profile failed/);
    assert.equal(cleanup,'/dev/shm/mock-private'); error=false;
  }
});

test('interactive checks require owner confirmation, not schedule approvals; bad config fails closed in the worker', async () => {
  const invalid = vault.put({name:'Invalid',kind:'file',value:'not-a-real-config'});
  const req = {session:'test-session', ...kube, key:invalid.name};
  const denied = vault.operation(req);
  const card = vault.state().requests[0];
  assert.match(card.command, /app/);
  assert.throws(()=>vault.decide(card.id,'session'),/one-time/);
  vault.decide(card.id,'deny');
  assert.equal((await denied).ok,false);
  const started = vault.operation(req);
  vault.decide(vault.state().requests[0].id,'once');
  await assert.rejects(started,/operation failed/i);
  assert.equal(vault.state().requests.length,0);
  assert.doesNotMatch(JSON.stringify(vault.log()),/not-a-real-config/);
  const old = vault.scheduleOperation(kube);
  vault.put({...cluster,value:'changed'});
  await assert.rejects(vault.scheduleCheck(old),/changed/);
});
