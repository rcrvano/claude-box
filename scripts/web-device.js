'use strict';
// The Android device panel (only with ./claude-box --android): the emulator runs on the HOST (Mac or
// Linux, see scripts/android-host.sh) and its adb server listens on the host's 127.0.0.1:5037. The box
// reaches it at ANDROID_ADB_HOST (host.docker.internal on a Mac, 127.0.0.1 with the host network on
// Linux), the same server the sessions' own `adb` uses (ADB_SERVER_SOCKET).
//
// This module speaks the adb host protocol itself (no adb binary, so no client/server version dance):
//   GET  /device/            the panel (html/device.html): the screen, taps, swipes, keys
//   GET  /device/status      -> {enabled, host, devices:[{serial,state,model}], error?}
//   GET  /device/screen?serial=S[&download=1]   a PNG of the screen (screencap), cached for a moment
//   POST /device/input {serial, type: tap|swipe|text|key, ...}
// The panel is the owner's (browser login): the sessions drive the device with adb directly.
//
// With ./claude-box --ios (a Mac) the same panel shows the iOS Simulator too: its devices come from
// the helper scripts/ios-host.py on the Mac (IOS_HOST_URL, token in ~/.claude/.ios-host-token), with
// serials "ios:<udid>"; screens, taps and keys go there instead of to adb.
//   POST /device/boot {serial?}   boots a simulator (the "claude-box" iPhone when none is named)
const net = require('net');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ENABLED = process.env.WEB_ANDROID === '1';
const IOS_ON = process.env.WEB_IOS === '1';
const IOS_URL = process.env.IOS_HOST_URL || 'http://host.docker.internal:7690';
const IOS_TOKEN_FILE = process.env.IOS_TOKEN_FILE || path.join(os.homedir(), '.claude', '.ios-host-token');
const HOST = process.env.ANDROID_ADB_HOST || '127.0.0.1';
const PORT = parseInt(process.env.ANDROID_ADB_PORT || '5037', 10);
const PAGE = process.env.CB_DEVICE_PAGE || '/usr/local/share/claude-web/device.html';
const SCREEN_TTL = 200;        // ms: several viewers share one screencap
const SERIAL_RE = /^[\w.:\-]{1,64}$/;
const isIos = (s) => /^ios:/.test(s || '');
const KEYS = new Set(['BACK', 'HOME', 'APP_SWITCH', 'ENTER', 'DEL', 'FORWARD_DEL', 'TAB', 'ESCAPE', 'MENU', 'POWER',
  'VOLUME_UP', 'VOLUME_DOWN', 'DPAD_UP', 'DPAD_DOWN', 'DPAD_LEFT', 'DPAD_RIGHT', 'MOVE_HOME', 'MOVE_END', 'SPACE']);

const hex4 = (s) => Buffer.byteLength(s).toString(16).padStart(4, '0');

// One adb request: optionally switch the connection to a device, then run a service and read its
// whole answer. host:* services answer with a 4-hex length; device services stream until EOF.
function call(service, serial, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: opts.host || HOST, port: opts.port || PORT });
    let buf = Buffer.alloc(0), stage = serial ? 'transport' : 'service', done = false;
    const chunks = [];
    const finish = (err, val) => { if (done) return; done = true; clearTimeout(timer); s.destroy(); if (err) reject(err); else resolve(val); };
    const timer = setTimeout(() => finish(new Error('adb: no answer in ' + Math.round((opts.timeout || 15000) / 1000) + 's')), opts.timeout || 15000);
    const send = (x) => s.write(hex4(x) + x);
    s.on('connect', () => send(serial ? 'host:transport:' + serial : service));
    s.on('data', (d) => {
      if (stage === 'body') { chunks.push(d); return; }
      buf = Buffer.concat([buf, d]);
      while (stage !== 'body' && buf.length >= 4) {
        const st = buf.slice(0, 4).toString();
        if (st === 'FAIL') {
          if (buf.length < 8) return;
          const n = parseInt(buf.slice(4, 8).toString(), 16);
          if (buf.length < 8 + n) return;
          finish(new Error('adb: ' + buf.slice(8, 8 + n).toString())); return;
        }
        if (st !== 'OKAY') { finish(new Error('adb: unexpected answer')); return; }
        buf = buf.slice(4);
        if (stage === 'transport') { stage = 'service'; send(service); continue; }
        stage = 'body';
        if (buf.length) chunks.push(buf);
        buf = Buffer.alloc(0);
      }
    });
    s.on('end', () => {
      if (stage !== 'body') { finish(new Error('adb: the connection closed')); return; }
      let out = Buffer.concat(chunks);
      if (opts.lengthPrefixed) { const n = parseInt(out.slice(0, 4).toString(), 16) || 0; out = out.slice(4, 4 + n); }
      finish(null, out);
    });
    s.on('error', (e) => finish(new Error(e.code === 'ECONNREFUSED'
      ? 'no adb server at ' + (opts.host || HOST) + ':' + (opts.port || PORT) + ' (on the host: ./claude-box --android)' : 'adb: ' + e.message)));
  });
}

function parseDevices(text) {
  return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [serial, state, ...rest] = l.split(/\s+/);
    const kv = {};
    for (const x of rest) { const i = x.indexOf(':'); if (i > 0) kv[x.slice(0, i)] = x.slice(i + 1); }
    return { serial, state, model: (kv.model || '').replace(/_/g, ' '), emulator: /^emulator-/.test(serial) };
  });
}

function devices(opts) { return call('host:devices-l', null, Object.assign({ lengthPrefixed: true, timeout: 5000 }, opts)).then((b) => parseDevices(b.toString())); }

// ---- iOS: the helper on the Mac ----
function ios(method, p, body, opts) {
  opts = opts || {};
  let token = '';
  try { token = fs.readFileSync(IOS_TOKEN_FILE, 'utf8').trim(); } catch (_) {}
  return new Promise((resolve, reject) => {
    const u = new URL(p, IOS_URL), data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method,
      headers: { 'x-cb-ios-token': token, 'content-type': 'application/json' } }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const b = Buffer.concat(chunks);
        if (res.statusCode === 200 && opts.binary) { resolve(b); return; }
        let o; try { o = JSON.parse(b.toString() || '{}'); } catch (_) { o = { error: 'HTTP ' + res.statusCode }; }
        if (res.statusCode !== 200) reject(new Error(o.error || 'HTTP ' + res.statusCode)); else resolve(o);
      });
    });
    req.on('error', (e) => reject(new Error(e.code === 'ECONNREFUSED' ? 'the iOS helper does not run on the Mac (./claude-box --ios starts it)' : 'iOS helper: ' + e.message)));
    req.setTimeout(opts.timeout || 30000, () => req.destroy(new Error('iOS helper: no answer')));
    if (data) req.write(data);
    req.end();
  });
}
function iosStatus() {
  return ios('GET', '/status', null, { timeout: 15000 }).then((st) => {
    const hints = [];
    if (!st.xcode) hints.push('Xcode is not installed on the Mac');
    else if (!(st.runtimes || []).length) hints.push('Xcode has no iOS Simulator runtime: xcodebuild -downloadPlatform iOS');
    if (!st.axe) hints.push('taps and typing need AXe: brew install cameroncooke/axe/axe');
    return { devices: (st.devices || []).map((d) => ({ serial: 'ios:' + d.udid, state: d.state === 'booted' ? 'device' : d.state,
      model: d.name + ' · ' + d.runtime, platform: 'ios', emulator: true })), hints };
  });
}

function status() {
  if (!ENABLED && !IOS_ON) return Promise.resolve({ enabled: false });
  const and = ENABLED ? devices().then((d) => ({ devices: d.map((x) => Object.assign(x, { platform: 'android' })) }), (e) => ({ devices: [], error: e.message }))
    : Promise.resolve({ devices: [] });
  const io = IOS_ON ? iosStatus().catch((e) => ({ devices: [], iosError: e.message })) : Promise.resolve({ devices: [] });
  return Promise.all([and, io]).then(([a, i]) => ({
    enabled: true, android: ENABLED, ios: IOS_ON, host: HOST + ':' + PORT,
    devices: a.devices.concat(i.devices), error: a.error, iosError: i.iosError, iosHints: i.hints || [],
  }));
}

// the size of a PNG, from its IHDR
function pngSize(b) {
  if (!b || b.length < 24 || b.readUInt32BE(12) !== 0x49484452) return null;
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}

const shots = new Map();       // serial -> {at, png, busy}
function screen(serial) {
  if (!SERIAL_RE.test(serial || '')) return Promise.reject(new Error('bad serial'));
  const c = shots.get(serial) || {};
  if (c.png && Date.now() - c.at < SCREEN_TTL) return Promise.resolve(c.png);
  if (c.busy) return c.busy;
  const grab = isIos(serial) ? ios('GET', '/screen?udid=' + encodeURIComponent(serial.slice(4)), null, { binary: true, timeout: 20000 })
    : call('exec:screencap -p', serial, { timeout: 10000 });
  c.busy = grab.then((png) => {
    if (!pngSize(png)) throw new Error('no picture from the device (is it booted?)');
    shots.set(serial, { at: Date.now(), png });
    return png;
  }).finally(() => { const x = shots.get(serial); if (x) delete x.busy; });
  shots.set(serial, c);
  return c.busy;
}

// what `input` gets: integers, a quoted text, a known key
const int = (v) => Math.max(0, Math.min(100000, Math.round(Number(v) || 0)));
function inputCmd(o) {
  o = o || {};
  if (o.type === 'tap') return `input tap ${int(o.x)} ${int(o.y)}`;
  if (o.type === 'swipe') return `input swipe ${int(o.x1)} ${int(o.y1)} ${int(o.x2)} ${int(o.y2)} ${Math.max(10, Math.min(5000, int(o.ms) || 300))}`;
  if (o.type === 'text') {
    const t = String(o.text || '').replace(/[^\x20-\x7e]/g, '').slice(0, 500);
    if (!t) return null;
    return "input text '" + t.replace(/ /g, '%s').replace(/'/g, "'\\''") + "'";
  }
  if (o.type === 'key') { const k = String(o.key || '').toUpperCase(); return KEYS.has(k) ? 'input keyevent KEYCODE_' + k : null; }
  return null;
}
function input(o) {
  if (!SERIAL_RE.test((o && o.serial) || '')) return Promise.reject(new Error('bad serial'));
  if (isIos(o.serial)) {
    if (!['tap', 'swipe', 'text', 'key'].includes(o.type)) return Promise.reject(new Error('unknown input'));
    shots.delete(o.serial);
    return ios('POST', '/input', Object.assign({}, o, { udid: o.serial.slice(4), serial: undefined }));
  }
  const cmd = inputCmd(o);
  if (!cmd) return Promise.reject(new Error('unknown input'));
  shots.delete(o.serial);
  return call('shell:' + cmd, o.serial, { timeout: 10000 }).then(() => ({ ok: true }));
}

// ---- persistent device connections and the scrcpy stream (see docs/…device-stream-design) ----
// Unlike call(), adbRaw resolves once the service is OKAY and keeps the socket alive both ways:
// bytes after the handshake arrive as 'adbdata' events, the pre-OKAY remainder comes back as .first.
function adbRaw(serial, service, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: opts.host || HOST, port: opts.port || PORT });
    let buf = Buffer.alloc(0), stage = serial ? 'transport' : 'service', live = false, done = false;
    const fail = (e) => { if (done) return; done = true; clearTimeout(t); s.destroy(); reject(new Error(e)); };
    const t = setTimeout(() => fail('adb: no answer in ' + Math.round((opts.timeout || 15000) / 1000) + 's'), opts.timeout || 15000);
    const send = (x) => s.write(hex4(x) + x);
    s.on('connect', () => send(serial ? 'host:transport:' + serial : service));
    s.on('data', (d) => {
      if (live) { s.emit('adbdata', d); return; }
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && !live) {
        const st = buf.slice(0, 4).toString();
        if (st === 'FAIL') {
          if (buf.length < 8) return;
          const n = parseInt(buf.slice(4, 8).toString(), 16);
          if (buf.length < 8 + n) return;
          fail('adb: ' + buf.slice(8, 8 + n).toString()); return;
        }
        if (st !== 'OKAY') { fail('adb: unexpected answer'); return; }
        buf = buf.slice(4);
        if (stage === 'transport') { stage = 'service'; send(service); continue; }
        live = true; clearTimeout(t);
        resolve({ socket: s, first: buf });
        return;
      }
    });
    s.on('error', (e) => fail(e.code === 'ECONNREFUSED'
      ? 'no adb server at ' + (opts.host || HOST) + ':' + (opts.port || PORT) + ' (on the host: ./claude-box --android)' : 'adb: ' + e.message));
  });
}

// adb sync v1 (the ASCII ids every adbd speaks): upload an in-memory buffer to the device.
function syncFrame(id, data) {
  const len = Buffer.alloc(4); len.writeUInt32LE(data.length, 0);
  return Buffer.concat([Buffer.from(id, 'ascii'), len, data]);
}
function adbPushBuf(serial, data, remotePath, opts) {
  opts = opts || {};
  if (!SERIAL_RE.test(serial)) return Promise.reject(new Error('bad serial'));
  if (data.length > 64 << 20) return Promise.reject(new Error('adb push: file too large'));
  return adbRaw(serial, 'sync:', opts).then((c) => new Promise((resolve, reject) => {
    const sock = c.socket;
    let resp = Buffer.alloc(0), closed = false;
    const finish = (err) => { if (closed) return; closed = true; try { sock.destroy(); } catch (_) {} err ? reject(new Error(err)) : resolve({ ok: true, bytes: data.length }); };
    if (c.first.length) { finish('adb sync: unexpected bytes before the transfer'); return; }
    sock.on('data', (d) => {
      resp = Buffer.concat([resp, d]);
      while (resp.length >= 4) {
        const id = resp.slice(0, 4).toString('ascii');
        if (id === 'OKAY') { finish(null); return; }
        if (id === 'FAIL') {
          if (resp.length < 8) return;
          const n = resp.readUInt32LE(4);
          if (resp.length < 8 + n) return;
          finish('device: ' + resp.slice(8, 8 + n).toString()); return;
        }
        finish('adb sync: unexpected answer ' + id); return;
      }
    });
    sock.on('error', (e) => finish('adb sync: ' + e.message));
    sock.write(syncFrame('SEND', Buffer.from(remotePath + ',' + (opts.mode || 384))));
    const CHUNK = 32768;
    for (let pos = 0; pos < data.length; pos += CHUNK) sock.write(syncFrame('DATA', data.slice(pos, pos + CHUNK)));
    const mt = Buffer.alloc(4); mt.writeUInt32LE(Math.floor(Date.now() / 1000), 0);
    sock.write(syncFrame('DONE', mt));
  }));
}

// The scrcpy server half (vendored, scripts/vendor/scrcpy-server): pushed to the device and run
// through app_process. tunnel_forward=true makes it LISTEN on localabstract:scrcpy_<scid>; we then
// connect in the order DesktopConnection.open() accepts (video first, control last) and consume the
// dummy byte per socket when send_dummy_byte is on. Returns the lifecycle socket (its close means
// the server died) and the scid.
const SCRCPY = { jar: path.join(__dirname, 'vendor', 'scrcpy-server', 'scrcpy-server'), version: '2.4', remote: '/data/local/tmp/claude-box-scrcpy-server' };
// OWN path + 2.4: ws-scrcpy left a dalvik-cache in /data/local/tmp keyed by ITS jar (1.19-ws8) —
// app_process loaded the stale odex and reported 1.19-ws8 no matter what we pushed. A fresh path
// and a wiped dalvik-cache make our push the only thing app_process can load. 2.4 (not 5.x):
// the newest server that still runs on Android 5+ — 5.x crashed on the Android 11 emulator.
function scrcpyStart(serial, opts, connOpts) {
  opts = opts || {}; connOpts = connOpts || {};
  if (!SERIAL_RE.test(serial)) return Promise.reject(new Error('bad serial'));
  let jar;
  try { jar = fs.readFileSync(SCRCPY.jar); } catch (e) { return Promise.reject(new Error('scrcpy-server jar is missing: ' + SCRCPY.jar)); }
  const scid = (crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff).toString(16).padStart(8, '0');   // 31-bit: Java parses it as a signed int
  const maxSize = Math.max(0, Math.min(1920, Math.round(Number(opts.maxSize) || 800)));
  const maxFps = Math.max(1, Math.min(120, Math.round(Number(opts.maxFps) || 30)));
  const bitRate = Math.max(1, Math.min(50, Math.round(Number(opts.bitRate) || 8))) * 1000000;
  const cmd = 'CLASSPATH=' + SCRCPY.remote + ' app_process / com.genymobile.scrcpy.Server ' + SCRCPY.version +
    ' log_level=warn scid=' + scid + ' tunnel_forward=true send_dummy_byte=true video=true audio=false control=true' +
    ' cleanup=false max_size=' + maxSize + ' max_fps=' + maxFps + ' video_bit_rate=' + bitRate;
  // stale artifacts from ws-scrcpy (its jar was pushed to this directory and its dalvik-cache
  // lives there too): wipe them so the fresh jar is what app_process actually loads, then verify
  // what landed — a stale odex with no file would still "run" and report a wrong version
  const prep = adbRaw(serial, 'shell:rm -f /data/local/tmp/scrcpy-server /data/local/tmp/scrcpy-server.jar; rm -rf /data/local/tmp/dalvik-cache', Object.assign({ timeout: 15000 }, connOpts)).catch(() => {});
  return prep.then(() => adbPushBuf(serial, jar, SCRCPY.remote, Object.assign({ mode: 0o100600 }, connOpts)).then(() =>
    adbRaw(serial, 'shell:md5sum ' + SCRCPY.remote, Object.assign({ timeout: 15000 }, connOpts)).then((md5sock) =>
      new Promise((resolve, reject) => {
        let out = md5sock.first.toString();                 // the bytes may ride with the OKAY
        md5sock.socket.on('adbdata', (d) => { out += d.toString(); });
        md5sock.socket.on('close', () => {
          const got = (/^([0-9a-f]{32})/.exec(out.trim()) || [])[1];
          if (!got || got !== crypto.createHash('md5').update(jar).digest('hex')) return reject(new Error('the scrcpy jar did not land on the device'));
          adbRaw(serial, 'shell:' + cmd, Object.assign({ timeout: 30000 }, connOpts)).then((shell) => resolve({ scid, shell }), reject);
        });
        md5sock.socket.on('error', (e) => reject(e));
      }))));
}
// Connect to the server's localabstract sockets; adbd answers FAIL until the server is listening,
// so this retries briefly. The dummy byte (send_dummy_byte=true) is consumed by the caller.
function scrcpyAttach(serial, name, opts) {
  const tryOnce = (n) => adbRaw(serial, 'localabstract:' + name, Object.assign({ timeout: 5000 }, opts)).catch((e) => {
    if (n < 9 && /localabstract|closed|adb:/.test(e.message)) return new Promise((r) => setTimeout(r, 150)).then(() => tryOnce(n + 1));
    throw e;
  });
  return tryOnce(0);
}

// ---- the scrcpy stream over WebSocket (sidecar /device/ws, the panel's own origin + login) ----
// Binary frames carry a 1-byte channel prefix: 0 = video bytes from the device, 2 = control bytes
// from the device; the browser sends channel 1 (control to the device). Text frames are JSON status.
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function wsEncode(buf, opcode) {
  const head = Buffer.alloc(10);
  head[0] = 0x80 | (opcode || 2);
  const len = buf.length;
  let n = 2;
  if (len < 126) head[1] = len;
  else if (len < 65536) { head[1] = 126; head.writeUInt16BE(len, 2); n = 4; }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); n = 10; }
  return Buffer.concat([head.slice(0, n), buf]);
}
function wsParse(acc) {   // -> { frames: [{fin, opcode, payload}], rest } (client frames are masked)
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
function streamUpgrade(req, socket, head) {
  if (!ENABLED) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
  const q = new URL(req.url, 'http://x').searchParams;
  const serial = q.get('serial') || '';
  if (!SERIAL_RE.test(serial)) { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
  socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ' +
    crypto.createHash('sha1').update(key + WS_GUID).digest('base64') + '\r\n\r\n');
  const say = (o) => { try { socket.write(wsEncode(Buffer.from(JSON.stringify(o)), 1)); } catch (_) {} };
  const feed = (ch, buf) => { try { socket.write(wsEncode(Buffer.concat([Buffer.from([ch]), buf]), 2)); } catch (_) {} };
  let dead = false, ctl = null, logTxt = '';
  const stop = (why) => {
    if (dead) return; dead = true;
    try { say({ type: 'ended', why: why || '' }); } catch (_) {}
    try { socket.end(); } catch (_) {}
    for (const f of stopFns.splice(0)) { try { f(); } catch (_) {} }
  };
  const stopFns = [];
  let acc = (head && head.length ? Buffer.from(head) : Buffer.alloc(0));
  socket.on('data', (d) => {
    if (dead) return;
    acc = Buffer.concat([acc, d]);
    const { frames, rest } = wsParse(acc);
    acc = rest;
    for (const f of frames) {
      if (f.opcode === 8) { stop('browser closed'); return; }
      if (f.opcode === 9) { try { socket.write(wsEncode(f.payload, 0xA)); } catch (_) {} continue; }
      if (f.opcode === 1) {                                     // text: JSON commands
        let o; try { o = JSON.parse(f.payload.toString()); } catch (_) { continue; }
        if (o.op === 'stop') { stop('stopped'); return; }
        continue;
      }
      if (f.opcode === 2 && f.payload.length && f.payload[0] === 1 && ctl) {   // channel 1: control to the device
        try { ctl.write(f.payload.slice(1)); } catch (_) {}
      }
    }
  });
  socket.on('error', () => stop('socket error'));
  socket.on('close', () => stop('closed'));
  // start the scrcpy flow and attach the sockets in the order the server accepts them
  scrcpyStart(serial, { maxSize: Number(q.get('maxSize')) || 800, maxFps: Number(q.get('maxFps')) || 30, bitRate: Number(q.get('bitRate')) || 8 })
    .then((st) => {
      if (dead) { try { st.shell.socket.destroy(); } catch (_) {} return; }
      stopFns.push(() => { try { st.shell.socket.destroy(); } catch (_) {} });
      st.shell.socket.on('adbdata', (d) => {                    // the server's Ln log lines
        logTxt = (logTxt + d.toString()).slice(-4000);
        const lines = logTxt.split('\n'); logTxt = lines.pop();
        for (const l of lines) if (l.trim()) say({ type: 'log', line: l.trim().slice(0, 300) });
      });
      st.shell.socket.on('close', () => { if (!dead) say({ type: 'log', line: 'scrcpy server exited' }); stop('server exited'); });
      return scrcpyAttach(serial, 'scrcpy_' + st.scid).then((video) => {
        if (dead) { video.socket.destroy(); return; }
        if (video.first.length) feed(0, video.first);
        video.socket.on('adbdata', (d) => feed(0, d));
        video.socket.on('close', () => { if (!dead) say({ type: 'ended', why: 'video socket closed' }); });
        stopFns.push(() => { try { video.socket.destroy(); } catch (_) {} });
        return scrcpyAttach(serial, 'scrcpy_' + st.scid).then((ctlS) => {
          if (dead) { ctlS.socket.destroy(); return; }
          ctl = ctlS.socket;
          if (ctlS.first.length) feed(2, ctlS.first);
          ctlS.socket.on('adbdata', (d) => feed(2, d));
          stopFns.push(() => { try { ctlS.socket.destroy(); } catch (_) {} });
          say({ type: 'started', scid: st.scid });
        }, (e) => say({ type: 'error', error: e.message }));
      }, (e) => say({ type: 'error', error: e.message }));
    }, (e) => { say({ type: 'error', error: e.message }); stop('failed'); });
}

const json = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };

// -> true when the path is ours
function route(path, req, res) {
  if (path !== '/device' && !path.startsWith('/device/')) return false;
  if (path === '/device' ) { res.writeHead(302, { location: 'device/' }); res.end(); return true; }
  if (path === '/device/') {
    fs.readFile(PAGE, (e, b) => {
      if (e) { res.writeHead(404); res.end('device page missing'); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(b);
    });
    return true;
  }
  if (path === '/device/status') { status().then((s) => json(res, 200, s)); return true; }
  if (path === '/device/boot' && req.method === 'POST' && IOS_ON) {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      let o = {}; try { o = JSON.parse(body || '{}'); } catch (_) {}
      const udid = isIos(o.serial) ? o.serial.slice(4) : '';
      ios('POST', '/exec', { op: 'boot', udid }, { timeout: 330000 }).then((r) => json(res, 200, r), (e) => json(res, 400, { error: e.message }));
    });
    return true;
  }
  if (!ENABLED && !IOS_ON) { json(res, 404, { error: 'Android is off: start the box with ./claude-box --android' }); return true; }
  const q = new URL(req.url, 'http://x').searchParams;
  if (path === '/device/screen') {
    screen(q.get('serial')).then((png) => {
      const h = { 'content-type': 'image/png', 'cache-control': 'no-store' };
      if (q.get('download')) h['content-disposition'] = 'attachment; filename="screen-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png"';
      res.writeHead(200, h); res.end(png);
    }, (e) => json(res, 502, { error: e.message }));
    return true;
  }
  if (path === '/device/input' && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 8192) req.destroy(); });
    req.on('end', () => {
      let o; try { o = JSON.parse(body || '{}'); } catch (_) { json(res, 400, { error: 'bad request' }); return; }
      input(o).then((r) => json(res, 200, r), (e) => json(res, 400, { error: e.message }));
    });
    return true;
  }
  json(res, 404, { error: 'not found' });
  return true;
}

module.exports = { route, status, devices, screen, input, inputCmd, parseDevices, pngSize, call, adbRaw, adbPushBuf, scrcpyStart, scrcpyAttach, streamUpgrade, wsEncode, wsParse, SCRCPY, ios, enabled: () => ENABLED || IOS_ON };
