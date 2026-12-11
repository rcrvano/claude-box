'use strict';
// web-device.js: the Android panel speaks the adb host protocol to the host's adb server. A fake adb
// server here answers host:devices-l, host:transport:<serial> + exec:screencap -p / shell:input ….
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');

// a 2x3 PNG header is all the module looks at
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from('IHDR'),
  Buffer.from([0, 0, 0, 2, 0, 0, 0, 3]), Buffer.alloc(20)]);
const seen = [];
const srv = net.createServer((s) => {
  let buf = Buffer.alloc(0), serial = null;
  const okay = (x) => s.write(x === undefined ? 'OKAY' : 'OKAY' + Buffer.byteLength(x).toString(16).padStart(4, '0') + x);
  s.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4) {
      const n = parseInt(buf.slice(0, 4).toString(), 16);
      if (buf.length < 4 + n) return;
      const req = buf.slice(4, 4 + n).toString(); buf = buf.slice(4 + n);
      seen.push((serial ? serial + ' ' : '') + req);
      if (req === 'host:devices-l') { okay('emulator-5554          device product:sdk model:sdk_gphone64_arm64 device:emu64a transport_id:1\nR5CX offline usb:1-1 transport_id:2\n'); s.end(); return; }
      if (req.startsWith('host:transport:')) {
        serial = req.slice(15);
        if (serial !== 'emulator-5554') { const m = 'device \'' + serial + '\' not found'; s.write('FAIL' + m.length.toString(16).padStart(4, '0') + m); s.end(); return; }
        okay(); continue;
      }
      if (req === 'exec:screencap -p') { okay(); s.end(PNG); return; }
      if (req.startsWith('shell:')) { okay(); s.end(''); return; }
      s.write('FAIL0007unknown'); s.end(); return;
    }
  });
});

let dev;
test.before(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  process.env.WEB_ANDROID = '1';
  process.env.ANDROID_ADB_HOST = '127.0.0.1';
  process.env.ANDROID_ADB_PORT = String(srv.address().port);
  dev = require('../scripts/web-device.js');
});
test.after(() => srv.close());

test('status lists the devices adb sees, with their model', async () => {
  const s = await dev.status();
  assert.strictEqual(s.enabled, true);
  assert.deepStrictEqual(s.devices.map((d) => [d.serial, d.state, d.model, d.emulator]),
    [['emulator-5554', 'device', 'sdk gphone64 arm64', true], ['R5CX', 'offline', '', false]]);
});

test('the screen is screencap through the device transport; a wrong serial fails cleanly', async () => {
  const png = await dev.screen('emulator-5554');
  assert.deepStrictEqual(dev.pngSize(png), { w: 2, h: 3 });
  assert.ok(seen.includes('emulator-5554 exec:screencap -p'));
  await assert.rejects(dev.screen('nope'), /not found/);
  await assert.rejects(dev.screen('a;rm -rf /'), /bad serial/);
});

test('input: taps, swipes, keys from a fixed list, text quoted for the shell', async () => {
  await dev.input({ serial: 'emulator-5554', type: 'tap', x: 10.6, y: '20' });
  assert.ok(seen.includes('emulator-5554 shell:input tap 11 20'));
  assert.strictEqual(dev.inputCmd({ type: 'swipe', x1: 1, y1: 2, x2: 3, y2: 4, ms: 99999 }), 'input swipe 1 2 3 4 5000');
  assert.strictEqual(dev.inputCmd({ type: 'key', key: 'back' }), 'input keyevent KEYCODE_BACK');
  assert.strictEqual(dev.inputCmd({ type: 'key', key: 'REBOOT' }), null, 'only known keys');
  assert.strictEqual(dev.inputCmd({ type: 'text', text: "it's a $(test)" }), "input text 'it'\\''s%sa%s$(test)'", 'single-quoted: nothing expands');
  assert.strictEqual(dev.inputCmd({ type: 'text', text: 'привет' }), null, 'input text takes ASCII only');
  await assert.rejects(dev.input({ serial: 'emulator-5554', type: 'shell', cmd: 'reboot' }), /unknown input/);
});

test('no adb server: the error says how to start one', async () => {
  const s = await dev.call('host:devices-l', null, { port: 1, lengthPrefixed: true }).catch((e) => e.message);
  assert.match(s, /no adb server .*--android/);
});

test('iOS: simulators come from the Mac helper with the box token; screens and taps go there', async () => {
  const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
  const got = [];
  const helper = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => { b += d; });
    req.on('end', () => {
      got.push([req.method, req.url, req.headers['x-cb-ios-token'], b && JSON.parse(b)]);
      if (req.headers['x-cb-ios-token'] !== 'T') { res.writeHead(401); res.end('{"error":"token required"}'); return; }
      if (req.url === '/status') { res.end(JSON.stringify({ xcode: '/x', runtimes: ['iOS 26.0'], axe: false,
        devices: [{ udid: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE', name: 'claude-box', state: 'booted', runtime: 'iOS 26.0' }] })); return; }
      if (req.url.startsWith('/screen')) { res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); return; }
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => helper.listen(0, '127.0.0.1', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-ios-'));
  fs.writeFileSync(path.join(tmp, 'tok'), 'T\n');
  // a fresh copy of the module with iOS on
  delete require.cache[require.resolve('../scripts/web-device.js')];
  Object.assign(process.env, { WEB_IOS: '1', IOS_HOST_URL: 'http://127.0.0.1:' + helper.address().port, IOS_TOKEN_FILE: path.join(tmp, 'tok') });
  const d2 = require('../scripts/web-device.js');
  try {
    const s = await d2.status();
    const sim = s.devices.find((x) => x.platform === 'ios');
    assert.deepStrictEqual([sim.serial, sim.state, sim.model], ['ios:AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE', 'device', 'claude-box · iOS 26.0']);
    assert.ok(s.devices.some((x) => x.platform === 'android'), 'Android devices stay in the list');
    assert.match(s.iosHints.join(' '), /AXe/, 'what the Mac lacks is said');
    assert.deepStrictEqual(d2.pngSize(await d2.screen(sim.serial)), { w: 2, h: 3 });
    await d2.input({ serial: sim.serial, type: 'tap', x: 30, y: 60 });
    const tap = got.find((g) => g[1] === '/input');
    assert.deepStrictEqual(tap[3], { type: 'tap', x: 30, y: 60, udid: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE' });
    assert.ok(got.every((g) => g[2] === 'T'), 'every call carries the token');
    await assert.rejects(d2.input({ serial: sim.serial, type: 'exec' }), /unknown input/);
  } finally { helper.close(); fs.rmSync(tmp, { recursive: true, force: true }); delete process.env.WEB_IOS; }
});
