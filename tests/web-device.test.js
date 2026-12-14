'use strict';
// web-device.js: the Android panel speaks the adb host protocol to the host's adb server. A fake adb
// server here answers host:devices-l, host:transport:<serial> + exec:screencap -p / shell:input ….
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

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
      if (b) assert.strictEqual(+req.headers['content-length'], Buffer.byteLength(b), 'the helper needs content-length');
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

// ---------- scrcpy: adb sync push, launch command, localabstract attach (a fake adbd) ----------

// A minimal adbd: per connection [4-hex][cmd] -> handler.command(cmd) -> OKAY, then the wire goes
// raw (sync frames, shell output, localabstract streams) — exactly what adbd does after the service
// is accepted. The handler decides per command; everything raw lands in handler.raw(conn, buf).
function fakeAdb(handler) {
  return new Promise((res) => {
    const srv = net.createServer((c) => {
      let buf = Buffer.alloc(0), stage = 'cmd';
      c.on('error', () => {});
      c.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        while (true) {
          if (stage === 'cmd') {
            if (buf.length < 4) return;
            const n = parseInt(buf.slice(0, 4).toString(), 16);
            if (buf.length < 4 + n) return;
            const cmd = buf.slice(4, 4 + n).toString();
            buf = buf.slice(4 + n);
            const verdict = handler.command(cmd, c) || {};
            if (verdict.fail) { c.write('FAIL' + verdict.fail.length.toString(16).padStart(4, '0') + verdict.fail); c.end(); return; }
            c.write('OKAY');
            if (verdict.out) { c.write(verdict.out); if (verdict.end) { c.end(); return; } }
            if (verdict.raw) { stage = 'raw'; const b = buf; buf = Buffer.alloc(0); if (handler.raw) handler.raw(c, b); }
          } else {
            if (!buf.length) return;
            const b = buf; buf = Buffer.alloc(0);
            handler.raw(c, b);
          }
        }
      });
    });
    srv.listen(0, '127.0.0.1', () => res({ srv, port: srv.address().port }));
  });
}
const SYNC = (id, payload) => {
  const len = Buffer.alloc(4); len.writeUInt32LE(payload.length, 0);
  return Buffer.concat([Buffer.from(id, 'ascii'), len, payload]);
};

test('adbPushBuf: SEND/DATA/DONE frames carry path, mode and the whole file', async (t) => {
  const { adbPushBuf } = require('../scripts/web-device.js');
  const pushed = { data: [], path: '', mode: '' };
  let finishPush = null;
  const { port, srv } = await fakeAdb({
    command(cmd) {
      if (cmd === 'host:transport:t1') return {};
      if (cmd === 'sync:') return { raw: true };
      return { raw: true };
    },
    raw(conn, buf) {
      while (buf.length >= 4) {
        const id = buf.slice(0, 4).toString('ascii');
        if (id === 'DONE') { conn.write('OKAY'); if (finishPush) finishPush(); return; }
        const n = buf.readUInt32LE(4);
        if (buf.length < 8 + n) return;
        const payload = buf.slice(8, 8 + n);
        buf = buf.slice(8 + n);
        if (id === 'SEND') {
          const pm = payload.toString().split(',');
          pushed.path = pm[0]; pushed.mode = pm[1];
        } else if (id === 'DATA') pushed.data.push(payload);
      }
    },
  });
  t.after(() => srv.close());
  const body = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
  const r = await adbPushBuf('t1', body, '/data/local/tmp/scrcpy-server', { mode: 0o100600, port });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(pushed.path, '/data/local/tmp/scrcpy-server');
  assert.strictEqual(pushed.mode, String(0o100600));
  assert.strictEqual(Buffer.concat(pushed.data).equals(body), true, 'the bytes arrive intact, in order');
});

test('scrcpyStart: pushes the vendored jar, launches app_process with the 2.4 argv contract', async (t) => {
  const dev = require('../scripts/web-device.js');
  const jar = require('fs').readFileSync(dev.SCRCPY.jar);
  let pushDone = () => {};
  const pushed = new Promise((r) => { pushDone = r; });
  let shellCmd = '';
  let sync = null;                                   // per-connection sync-frame parser state
  const { port, srv } = await fakeAdb({
    command(cmd, c) {
      if (cmd === 'host:transport:t1') return {};
      if (cmd === 'sync:') { sync = { buf: Buffer.alloc(0), data: [], path: '', mode: '' }; return { raw: true }; }
      if (/^shell:CLASSPATH=/.test(cmd)) { shellCmd = cmd.slice(6); return { raw: true }; }
      if (/^shell:md5sum/.test(cmd)) {
        const hex = crypto.createHash('md5').update(jar).digest('hex');
        return { raw: true, out: hex + '  /data/local/tmp/claude-box-scrcpy-server\n', end: true };
      }
      return { raw: true };
    },
    raw(conn, buf) {
      if (!sync) return;                             // the shell connection: log lines, ignored here
      sync.buf = Buffer.concat([sync.buf, buf]);
      while (sync.buf.length >= 8) {
        const id = sync.buf.slice(0, 4).toString('ascii');
        const n = sync.buf.readUInt32LE(4);
        if (sync.buf.length < 8 + n) return;
        const payload = sync.buf.slice(8, 8 + n);
        sync.buf = sync.buf.slice(8 + n);
        if (id === 'SEND') { const pm = payload.toString().split(','); sync.path = pm[0]; sync.mode = pm[1]; }
        else if (id === 'DATA') sync.data.push(payload);
        else if (id === 'DONE') { conn.write('OKAY'); pushDone(); }
      }
    },
  });
  t.after(() => { console.error('[after7] begin'); if (st && st.shell) st.shell.socket.destroy(); srv.closeAllConnections && srv.closeAllConnections(); srv.close(); console.error('[after7] end'); });
  const st = await dev.scrcpyStart('t1', {}, { port });
  await pushed;
  assert.strictEqual(sync.path, '/data/local/tmp/claude-box-scrcpy-server');
  assert.strictEqual(sync.mode, String(0o100600));
  assert.strictEqual(Buffer.concat(sync.data).equals(jar), true, 'the whole jar arrives intact');
  assert.strictEqual(st.scid, /^[0-9a-f]{8}$/.test(st.scid) ? st.scid : '', 'an 8-hex scid');
  assert.match(shellCmd, /app_process \/ com\.genymobile\.scrcpy\.Server 2\.4 /, 'the vendored server version');
  assert.match(shellCmd, new RegExp('scid=' + st.scid), 'the scid ties the sockets to this run');
  assert.match(shellCmd, /tunnel_forward=true send_dummy_byte=true/, 'the server listens and greets each socket');
  assert.match(shellCmd, /video=true audio=false control=true/, 'video and control, no audio in v1');
  assert.match(shellCmd, /max_size=800 max_fps=30 video_bit_rate=8000000/, 'defaults from the design');
  assert.ok(jar.length > 60000 && jar.length < 1000000, 'the whole jar was pushed');
});

test('scrcpyAttach: retries while the server is not listening, consumes the dummy byte', async (t) => {
  const dev = require('../scripts/web-device.js');
  let attempts = 0, failedOnce = false, release = null;
  const ready = new Promise((r) => { release = r; });
  const { port, srv } = await fakeAdb({
    command(cmd) {
      if (cmd === 'host:transport:t1') return {};
      if (/^localabstract:scrcpy_/.test(cmd)) {
        attempts++;
        if (!failedOnce) { failedOnce = true; return { fail: 'cannot connect to localabstract:scrcpy_x' }; }  // not listening yet
        release();
        return { raw: true };                          // the server is listening now
      }
      return { raw: true };
    },
    raw(c) {
      if (attempts === 2) c.write(Buffer.concat([Buffer.from([0x00]), Buffer.from('META-64-BYTES-OF-DEVICE-NAME')]));
    },
  });
  t.after(() => srv.close());
  const p = dev.scrcpyAttach('t1', 'scrcpy_x', { port });   // the retry drives ready
  await ready;
  const att = await p;
  // the dummy byte and the stream may arrive in any chunking: collect what the caller sees
  const seen = await new Promise((r) => {
    const acc = [att.first];
    const done = () => { att.socket.removeListener('adbdata', h); r(Buffer.concat(acc)); };
    const h = (d) => { acc.push(d); if (Buffer.concat(acc).length >= 1 + 28) done(); };
    att.socket.on('adbdata', h);
    setTimeout(done, 400);
  });
  assert.strictEqual(attempts, 2, 'one FAIL, then the retry succeeds');
  assert.strictEqual(seen[0], 0x00, 'the dummy byte is handed to the caller');
  assert.ok(seen.slice(1).toString().startsWith('META'), 'the first bytes are the rest of the stream');
  att.socket.destroy();                                   // let the runner exit
});

// ---------- the scrcpy stream relay over WebSocket: through the real sidecar, like the panel ----------
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function wsMask(payload) {           // a client frame: masked, like browsers send
  const key = crypto.randomBytes(4);
  const p = Buffer.from(payload);
  for (let i = 0; i < p.length; i++) p[i] ^= key[i % 4];
  const head = Buffer.alloc(10);
  head[0] = 0x82;                    // fin + binary
  head[1] = 0x80 | p.length;
  key.copy(head, 2);
  return Buffer.concat([head.slice(0, 6), p]);
}
// a local copy of the WS frame parser (the module no longer exports one)
function wsParseFrames(acc) {
  const frames = [];
  let i = 0;
  while (acc.length - i >= 2) {
    const b0 = acc[i], b1 = acc[i + 1];
    const fin = !!(b0 & 0x80), opcode = b0 & 0x0f, masked = !!(b1 & 0x80);
    let len = b1 & 0x7f, off = i + 2;
    if (len === 126) { if (acc.length - off < 2) break; len = acc.readUInt16BE(off); off += 2; }
    else if (len === 127) { if (acc.length - off < 8) break; len = Number(acc.readBigUInt64BE(off)); off += 8; }
    const maskLen = masked ? 4 : 0;
    if (acc.length - off < len + maskLen) break;
    let payload = acc.slice(off + maskLen, off + maskLen + len);
    if (masked) { const key = acc.slice(off, off + 4); for (let j = 0; j < payload.length; j++) payload[j] ^= key[j % 4]; }
    i = off + maskLen + len;
    frames.push({ fin, opcode, payload });
  }
  return { frames, rest: acc.slice(i) };
}
function wsClient(port, path, auth) {
  return new Promise((res, rej) => {
    const key = crypto.randomBytes(16).toString('base64');
    const c = net.connect(port, '127.0.0.1', () => {
      c.write('GET ' + path + ' HTTP/1.1\r\nhost: x\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: ' + key +
        '\r\nsec-websocket-version: 13' + (auth ? '\r\nauthorization: Basic ' + Buffer.from(auth).toString('base64') : '') + '\r\n\r\n');
    });
    const frames = [];
    let buf = Buffer.alloc(0), stage = 'handshake', failed = false, waiter = null, lastSeen = 0;
    const pump = () => {
      const { frames: parsed, rest } = wsParseFrames(buf);
      buf = rest;
      for (const f of parsed) { frames.push(f); if (waiter) { const w = waiter; waiter = null; w(); } lastSeen = frames.length; }
    };
    c.on('data', (d) => { buf = Buffer.concat([buf, d]); if (stage === 'handshake') {
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      const head = buf.slice(0, i).toString();
      const line1 = head.split('\r\n')[0];
      const got = (/sec-websocket-accept: (\S+)/i.exec(head) || [])[1] || '';
      const want = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
      stage = 'open'; buf = buf.slice(i + 4); pump();
      if (line1.indexOf('101') === -1 || got !== want) { failed = true; rej(new Error('handshake: ' + line1 + ' accept ' + got)); return; }
      res({ socket: c, frames, sendBin: (b) => c.write(wsMask(b)), waitFrame: () => new Promise((r2) => { pump(); if (frames.length > lastSeen) { const f = frames[frames.length - 1]; r2(f); } else waiter = r2; }) });
      if (buf.length) pump();
    } else pump(); });
    c.on('error', (e) => { if (!failed) rej(e); });
  });
}

// the stream relay needs the ws module, which only the box image has (/opt/claude-web-chat): skip on a bare host
const HAS_WS = (() => { for (const m of ['/opt/claude-web-chat/node_modules/ws', 'ws']) { try { require.resolve(m); return true; } catch (_) {} } return false; })();
test('streamUpgrade: through the sidecar, video relay with the channel prefix, control to the device', { timeout: 25000, skip: !HAS_WS && 'needs the ws module (in the box image)' }, async (t) => {
  const TSW = Date.now(); console.error('[t9] start');
  process.env.WEB_ANDROID = '1';
  process.env.WEB_TERMINAL_PORT = String(21000 + Math.floor(Math.random() * 20000));
  process.env.WEB_TERMINAL_INTERFACE = '127.0.0.1';
  process.env.WEB_TERMINAL_PASSWORD = 'testpass1';
  process.env.WEB_AUTH_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wsauth-'));
  process.env.WEB_CHAT_MODULE = '/nonexistent';
  process.env.WEB_WORKSPACE_MODULE = '/nonexistent';
  process.env.WEB_PANEL_MODULE = '/nonexistent';
  process.env.WEB_INBOX_MODULE = '/nonexistent';
  process.env.WEB_TASKS_MODULE = '/nonexistent';
  process.env.WEB_TLS_CERT = ''; delete process.env.WEB_TLS_KEY;
  let pushDone = () => {};
  const pushed = new Promise((r) => { pushDone = r; });
  let videoConn = null, ctlConn = null, ctlBytes = Buffer.alloc(0);
  let sync = null, pushConn = null;
  const meta = Buffer.concat([Buffer.alloc(64), Buffer.from('avc1'), Buffer.from([0, 0, 3, 0x20, 0, 0, 5, 0])]);
  const frame = Buffer.concat([Buffer.from([1]), Buffer.alloc(16), Buffer.from('H264DATA')]);
  const { port: adbPort, srv } = await fakeAdb({
    command(cmd, c) {
      console.error('[fake-cmd]', Date.now() - TSW, cmd.slice(0, 44));
      if (cmd === 'host:transport:t1') return {};
      if (cmd === 'sync:') { pushConn = c; sync = { buf: Buffer.alloc(0) }; return { raw: true }; }
      if (/^shell:CLASSPATH=/.test(cmd)) return { raw: true };
      if (/^shell:md5sum/.test(cmd)) {
        const jar = require('fs').readFileSync(require('../scripts/web-device.js').SCRCPY.jar);
        const hex = crypto.createHash('md5').update(jar).digest('hex');
        return { raw: true, out: hex + '  /data/local/tmp/claude-box-scrcpy-server\n', end: true };
      }
      if (/^localabstract:scrcpy_/.test(cmd)) {
        if (!videoConn) { videoConn = c; setTimeout(() => { try { c.write(Buffer.concat([Buffer.from([0x00]), meta, frame])); } catch (_) {} }, 150); }
        else if (!ctlConn) { ctlConn = c; }
        return { raw: true };
      }
      return { raw: true };
    },
    raw(conn, buf) {
      if (conn === pushConn) {                          // the push connection: accumulate sync frames
        sync.buf = Buffer.concat([sync.buf, buf]);
        while (sync.buf.length >= 8) {
          const id = sync.buf.slice(0, 4).toString('ascii');
          const n = sync.buf.readUInt32LE(4);
          if (sync.buf.length < 8 + n) return;
          sync.buf = sync.buf.slice(8 + n);
          if (id === 'DONE') { conn.write('OKAY'); pushDone(); }
        }
        return;
      }
      if (conn === ctlConn && buf.length) { ctlBytes = Buffer.concat([ctlBytes, buf]); }
    },
  });
  t.after(() => { srv.closeAllConnections && srv.closeAllConnections(); srv.close(); });
  process.env.ANDROID_ADB_PORT = String(adbPort);
  delete require.cache[require.resolve('../scripts/web-device.js')];   // the sidecar must get THIS instance (the fake's port)
  require('../scripts/web-device.js');
  const errors = console.error; console.error = () => {};
  const servers = require('../scripts/web-sidecar.js').start();
  console.error = errors;
  console.error('[t9] sidecar started at', Date.now() - TSW);
  t.after(() => servers.forEach((s) => s.close()));
  const webPort = Number(process.env.WEB_TERMINAL_PORT);
  const client = await wsClient(webPort, '/device/ws?serial=t1', 'claude:testpass1').catch((e) => { console.error('[ws] handshake failed:', e.message); assert.ok(false, 'handshake: ' + e.message); throw e; });
  t.after(() => client.socket.destroy());
  console.error('[ws] handshake ok at', Date.now() - TSW);
  await pushed;                                        // the jar push runs when the WS opens
  console.error('[ws] pushed ok at', Date.now() - TSW);
  // wait for the video socket attach and the first relayed bytes (ch 0: dummy+meta+frame)
  const waitFor = (fn, ms) => new Promise((r) => { const t0 = Date.now(); const tick = () => { if (fn()) return r(true); if (Date.now() - t0 > ms) return r(false); setTimeout(tick, 60); }; tick(); });
  const gotVideo = await waitFor(() => client.frames.some((f) => f.opcode === 2 && f.payload[0] === 0 && f.payload.slice(1).indexOf(Buffer.from('H264DATA')) > 0), 8000);
  console.error('[ws] video relay at', Date.now() - TSW, 'frames:', client.frames.length);
  assert.ok(gotVideo, 'video bytes relayed with channel 0 (meta + frame inside)');
  // control: a channel-1 frame from the browser lands on the device's control socket
  client.sendBin(Buffer.from([1, 0xAB, 0xCD]));
  const gotCtl = await waitFor(() => ctlBytes.includes(0xAB), 5000);
  console.error('[ws] control relay at', Date.now() - TSW);
  assert.ok(gotCtl, 'the control bytes reach the device');
  client.socket.destroy();
});
