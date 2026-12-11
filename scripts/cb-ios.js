#!/usr/bin/env node
'use strict';
// ios — the iOS Simulator on the Mac, for sessions of a box started with ./claude-box --ios. It talks
// to the helper scripts/ios-host.py on the Mac (through web-device.js's client); the simulator itself
// is the one the 📱 panel shows. Coordinates are pixels of `ios screenshot`.
//
//   ios devices                     simulators (booted first)
//   ios boot [UDID]                 boot one (the "claude-box" iPhone by default) and wait for it
//   ios screenshot [FILE]           a PNG (default /tmp/ios-<time>.png); prints the path
//   ios tap X Y | swipe X1 Y1 X2 Y2 [MS] | text "…" | key HOME|BACK|ENTER|DEL|TAB|LOCK
//   ios ui                          the accessibility tree (AXe describe-ui, JSON, frames in points)
//   ios openurl URL                 e.g. exp://127.0.0.1:8081 for Expo Go
//   ios install PATH.app            a simulator build under /workspace
//   ios launch|terminate|uninstall BUNDLE_ID,  ios apps,  ios logs [SECONDS]
// -u UDID picks a simulator; otherwise the first booted one.
const fs = require('fs');
const path = require('path');
const device = require('./web-device.js');

function die(m) { console.error('ios: ' + m); process.exit(1); }
function usage() {
  const src = fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 15).map((l) => l.replace(/^\/\/ ?/, ''));
  console.error(src.join('\n')); process.exit(2);
}

async function main() {
  let argv = process.argv.slice(2), udid = '';
  const ui = argv.indexOf('-u');
  if (ui >= 0) { udid = argv[ui + 1] || ''; argv.splice(ui, 2); }
  const [cmd, ...a] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help') usage();
  const st = () => device.ios('GET', '/status');
  const pick = async () => {
    if (udid) return udid;
    const d = (await st()).devices.find((x) => x.state === 'booted');
    if (!d) die('no simulator is booted: `ios boot` first');
    return d.udid;
  };
  const exec = async (op, arg, timeout) => device.ios('POST', '/exec', { op, udid: op === 'boot' ? udid : await pick(), arg }, { timeout: timeout || 60000 });
  switch (cmd) {
    case 'devices': {
      const s = await st();
      if (!s.xcode) console.log('(no Xcode on the Mac)');
      if (!(s.runtimes || []).length) console.log('(no iOS runtime: on the Mac, xcodebuild -downloadPlatform iOS)');
      if (!s.axe) console.log('(no AXe on the Mac: taps, typing and `ios ui` need brew install cameroncooke/axe/axe)');
      for (const d of s.devices) console.log(d.udid + '  ' + d.state.padEnd(9) + d.name + ' · ' + d.runtime);
      return;
    }
    case 'boot': { const r = await exec('boot', '', 330000); console.log('booted ' + r.udid); return; }
    case 'screenshot': {
      const u = await pick();
      const png = await device.ios('GET', '/screen?udid=' + encodeURIComponent(u), null, { binary: true, timeout: 20000 });
      const out = path.resolve(a[0] || '/tmp/ios-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png');
      fs.writeFileSync(out, png);
      const sz = device.pngSize(png);
      console.log(out + (sz ? '  (' + sz.w + '×' + sz.h + ' px)' : ''));
      return;
    }
    case 'tap': case 'swipe': case 'text': case 'key': {
      const o = { udid: await pick(), type: cmd };
      if (cmd === 'tap') { if (a.length < 2) usage(); Object.assign(o, { x: a[0], y: a[1] }); }
      if (cmd === 'swipe') { if (a.length < 4) usage(); Object.assign(o, { x1: a[0], y1: a[1], x2: a[2], y2: a[3], ms: a[4] || 300 }); }
      if (cmd === 'text') { if (!a.length) usage(); o.text = a.join(' '); }
      if (cmd === 'key') { if (!a[0]) usage(); o.key = a[0]; }
      await device.ios('POST', '/input', o);
      return;
    }
    case 'ui': process.stdout.write((await exec('describe')).out + '\n'); return;
    case 'openurl': if (!a[0]) usage(); await exec('openurl', a[0]); return;
    case 'install': if (!a[0]) usage(); await exec('install', path.resolve(a[0]), 300000); console.log('installed'); return;
    case 'launch': case 'terminate': case 'uninstall': {
      if (!a[0]) usage(); const r = await exec(cmd, a[0]); if (r.out) console.log(r.out); return;
    }
    case 'apps': process.stdout.write((await exec('apps')).out + '\n'); return;
    case 'logs': process.stdout.write((await exec('logs', a[0] || '60')).out + '\n'); return;
    default: usage();
  }
}
main().catch((e) => die(e.message));
