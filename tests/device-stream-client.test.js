'use strict';
// The Device panel's WebCodecs player (html/device.html): runs the page's real <script> in a VM
// with a stub DOM, a fake WebSocket and a fake VideoDecoder, and feeds it scrcpy video chunks as
// they arrive over /device/ws. Guards the stream parser against the regressions that left the
// panel a black canvas: the header offset reused on a sliced buffer, and missing helpers.
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'html', 'device.html'), 'utf8');
const SCRIPT = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));

// a scrcpy 2.4 stream header: dummy 0, 64-byte device name, "h264", width, height
function header(w, h) {
  const b = new Uint8Array(77);
  b[0] = 0;
  b.set(Buffer.from('fake-device'), 1);
  b.set([0x68, 0x32, 0x36, 0x34], 65);
  new DataView(b.buffer).setUint32(69, w);
  new DataView(b.buffer).setUint32(73, h);
  return b;
}
// a scrcpy packet: [8B pts|flags][4B size][payload]
function packet(payload, opts) {
  opts = opts || {};
  const hi = (opts.config ? 1 << 31 : 0) | (opts.key ? 1 << 30 : 0) | Math.floor((opts.pts || 0) / 4294967296);
  const lo = (opts.pts || 0) >>> 0;
  const b = new Uint8Array(12 + payload.length);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, hi >>> 0); dv.setUint32(4, lo); dv.setUint32(8, payload.length);
  b.set(payload, 12);
  return b;
}
// the real SPS/PPS of the emulator's stream (SPS ends in 0x00, PPS in 0xc8)
const SPS = [0x67, 0x42, 0xc0, 0x29, 0x8d, 0x68, 0x17, 0x06, 0x5e, 0x5e, 0x42, 0x00, 0x00, 0x03, 0x00, 0x0f, 0x08, 0x84, 0x6a, 0x00];
const PPS = [0x68, 0xce, 0x01, 0xa8, 0x35, 0xc8];
const CONFIG = packet(new Uint8Array([0, 0, 0, 1, ...SPS, 0, 0, 0, 1, ...PPS]), { config: true });
const KEY = packet(new Uint8Array([0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21, 0xa0]), { key: true, pts: 2000000 });
const DELTA = packet(new Uint8Array([0, 0, 0, 1, 0x61, 0xe0, 0x40, 0x11]), { pts: 2033000 });
const cat = (...parts) => { let n = 0; for (const p of parts) n += p.length; const o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };

function makeEl(id) {
  const o = {
    id, style: {}, dataset: {}, textContent: '', innerHTML: '', disabled: false, hidden: false,
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
      toggle(c, v) { if (v === undefined) v = !this._s.has(c); v ? this._s.add(c) : this._s.delete(c); },
      contains(c) { return this._s.has(c); } },
    _ev: {}, addEventListener(type, fn) { (o._ev[type] = o._ev[type] || []).push(fn); },
    setPointerCapture() {}, focus() {}, appendChild() {},
    querySelector(sel) { o._q = o._q || {}; return o._q[sel] || (o._q[sel] = makeEl(sel)); },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 360, height: 800 }; },
    getContext() { return { drawImage() { o._drawn = (o._drawn || 0) + 1; } }; },
    width: 0, height: 0, naturalWidth: 0, naturalHeight: 0, src: '',
  };
  o.options = new Proxy([], {
    get(t, k) { if (k === 'length') return 8; if (typeof k === 'string' && /^\d+$/.test(k)) { t[k] = t[k] || {}; return t[k]; } return t[k]; },
    set(t, k, v) { t[k] = v; return true; },
  });
  return o;
}

function boot(opts) {
  opts = opts || {};
  const els = {};
  const getEl = (id) => els[id] || (els[id] = makeEl(id));
  const logs = [];
  const timers = new Map();
  let tid = 0;
  let framesClosed = 0;
  const ctx = {};
  ctx.window = ctx; ctx.globalThis = ctx;
  ctx.console = { log: (...a) => { if (String(a[0]).includes('[stream]')) logs.push(a.map(String).join(' ')); } };
  ctx.document = { getElementById: getEl, querySelectorAll: () => [], addEventListener() {}, hidden: false };
  ctx.addEventListener = () => {};
  ctx.localStorage = { getItem: () => null, setItem() {} };
  ctx.location = { protocol: 'http:', host: '127.0.0.1:8080' };
  let screenResolve = null;
  ctx.fetch = (u) => {
    if (u === 'status') return Promise.resolve({ json: () => Promise.resolve({ enabled: true,
      devices: [{ serial: 'dev1', state: 'device', platform: 'android', model: 'fake phone' }] }) });
    if (opts.deferredScreen && u.startsWith('screen')) {
      return new Promise((res) => { screenResolve = () => res({ ok: true, blob: () => Promise.resolve({}) }); });
    }
    return new Promise(() => {});
  };
  const releaseScreen = () => screenResolve && screenResolve();
  ctx.setTimeout = (fn, ms) => { const id = ++tid; timers.set(id, { fn, ms }); return id; };
  ctx.clearTimeout = (id) => { timers.delete(id); };
  ctx.setInterval = () => 0; ctx.clearInterval = () => {};
  ctx.TextEncoder = TextEncoder;
  ctx.URL = { createObjectURL: () => 'blob:x', revokeObjectURL() {} };
  const wsList = [];
  ctx.WebSocket = class {
    constructor(url) { this.url = url; this.readyState = 1; this.closed = false; this.sent = []; wsList.push(this); }
    send(d) { this.sent.push(Buffer.from(d)); }
    close() { this.closed = true; this.readyState = 3; }
  };
  const decoded = [], configured = [];
  if (!opts.noDecoder) {
    ctx.VideoDecoder = class {
      constructor(init) {
        this.init = init; this.state = 'unconfigured';
        this.outW = opts.outW || 360; this.outH = opts.outH || 800;
      }
      configure(cfg) { this.state = 'configured'; configured.push(cfg); }
      decode(chunk) {
        decoded.push(chunk);
        this.init.output({ displayWidth: this.outW, displayHeight: this.outH, close() { framesClosed++; } });
      }
      close() { this.state = 'closed'; }
    };
  }
  ctx.EncodedVideoChunk = class { constructor(o) { this.type = o.type; this.timestamp = o.timestamp; this.data = o.data; } };
  vm.createContext(ctx);
  vm.runInContext(SCRIPT, ctx, { filename: 'device.html' });
  const flush = () => new Promise((r) => setImmediate(r));
  // a binary WS frame on the video channel (prefix 0), as the sidecar relay sends it
  const send = (bytes) => {
    const ws = wsList[wsList.length - 1];
    const buf = new Uint8Array(1 + bytes.length); buf[0] = 0; buf.set(bytes, 1);
    ws.onmessage({ data: buf.buffer });
  };
  const sendAll = (bytes, step) => { for (let i = 0; i < bytes.length; i += (step || bytes.length)) send(bytes.slice(i, i + step)); };
  return { ctx, els, logs, timers, wsList, send, sendAll, configured, decoded, flush, releaseScreen, framesClosed: () => framesClosed };
}

test('parses a stream split across WS frames: header once, config, key frame, delta frame', async () => {
  const b = boot();
  await b.flush();
  assert.strictEqual(b.wsList.length, 1, 'the page auto-starts one stream WebSocket');
  assert.match(b.wsList[0].url, /\/device\/ws\?serial=dev1/);
  assert.strictEqual(b.ctx.STREF.hdr, false);

  // real-world chunking: the header's pieces arrive in separate frames, then packets
  b.sendAll(cat(header(360, 800), CONFIG, KEY, DELTA), 7);

  assert.strictEqual(b.ctx.STREF.hdr, true);
  assert.strictEqual(b.ctx.STREF.vbuf.length, 0, 'the whole stream is consumed');
  assert.strictEqual(b.configured.length, 1, 'the decoder is configured once');
  assert.strictEqual(b.configured[0].codec, 'avc1.42c029');
  const desc = Array.from(b.configured[0].description);
  assert.strictEqual(desc[0], 1, 'avcC version');
  assert.deepStrictEqual(desc.slice(1, 4), [0x42, 0xc0, 0x29], 'profile/compat/level from the SPS');
  assert.strictEqual(desc[5] & 0xe1, 0xe1, 'one SPS follows');
  assert.strictEqual(desc.length, 4 + 2 + 2 + SPS.length + 1 + 2 + PPS.length, 'SPS and PPS are kept whole (no trailing bytes lost)');
  assert.deepStrictEqual(desc.slice(8, 8 + SPS.length), SPS, 'the SPS bytes are complete');
  assert.deepStrictEqual(desc.slice(-PPS.length), PPS, 'the PPS bytes are complete');
  assert.strictEqual(b.decoded.length, 2, 'key frame + delta frame');
  assert.strictEqual(b.decoded[0].type, 'key');
  assert.strictEqual(b.decoded[0].data.length, 4 + 5, 'length-prefixed AVCC NAL, start code dropped');
  assert.deepStrictEqual(Array.from(b.decoded[0].data.slice(0, 5)), [0, 0, 0, 5, 0x65]);
  assert.strictEqual(b.decoded[0].timestamp, 2000);
  assert.strictEqual(b.decoded[1].type, 'delta');
  assert.deepStrictEqual(Array.from(b.decoded[1].data.slice(0, 5)), [0, 0, 0, 4, 0x61]);
  // every decoded frame is painted before it is closed
  assert.strictEqual(b.ctx.STREF.frames, 2);
  assert.strictEqual(b.els.cv._drawn, 2);
  assert.strictEqual(b.framesClosed(), 2, 'VideoFrames are closed after drawImage');
});

test('the header offset is not reused on the sliced buffer (header frame, then config frame)', async () => {
  const b = boot();
  await b.flush();
  b.sendAll(header(360, 800), 1);                   // dummy byte alone, then name, then codec+w+h
  b.send(CONFIG);                                   // config arrives in its own WS frame
  assert.strictEqual(b.configured.length, 1, 'config parsed right after the header frame');
  b.send(KEY);
  b.send(DELTA);
  assert.strictEqual(b.decoded.length, 2);
  assert.strictEqual(b.ctx.STREF.vbuf.length, 0);
});

test('a packet split mid-header and mid-payload is reassembled, not misparsed', async () => {
  const b = boot({ outW: 448, outH: 800 });
  await b.flush();
  const stream = cat(header(448, 800), CONFIG, KEY, DELTA);
  const cut1 = 77 + CONFIG.length + 5;             // inside the key frame's 12-byte packet header
  const cut2 = cut1 + 10;                          // inside its payload
  b.sendAll(stream.slice(0, cut1), 1000);
  assert.strictEqual(b.decoded.length, 0);
  b.sendAll(stream.slice(cut1, cut2), 1000);
  assert.strictEqual(b.decoded.length, 0);
  b.sendAll(stream.slice(cut2), 3);
  assert.strictEqual(b.decoded.length, 2);
  assert.strictEqual(b.decoded[0].type, 'key');
  assert.strictEqual(b.ctx.STREF.vbuf.length, 0);
  assert.strictEqual(b.els.cv.width, 448, 'the canvas follows the header size');
  assert.strictEqual(b.els.cv.height, 800);
});

test('a page without WebCodecs VideoDecoder stops with a clear message instead of hanging', async () => {
  const b = boot({ noDecoder: true });
  await b.flush();
  b.sendAll(cat(header(360, 800), CONFIG, KEY), 13);
  assert.strictEqual(b.decoded.length, 0);
  assert.strictEqual(b.ctx.STREF.ws, null, 'the stream is stopped');
  assert.strictEqual(b.wsList[0].closed, true);
  const title = (b.els.msg._q && b.els.msg._q.b && b.els.msg._q.b.textContent) || '';
  const sub = (b.els.msg._q && b.els.msg._q.span && b.els.msg._q.span.innerHTML) || '';
  assert.match(title, /VideoDecoder/, 'the page says what is wrong');
  assert.match(title, /https/i, 'and points at the secure address');
  assert.match(sub, /Screenshots shown instead/);
  assert.strictEqual(b.els.cv.classList.contains('on'), false, 'the black canvas is hidden');
  assert.strictEqual(b.ctx.STREF.mode, 'shots', 'the switch falls back to Screenshots');
});

test('a stream that sends no frames for 5s falls back to screenshots', async () => {
  const b = boot();
  await b.flush();
  const wd = Array.from(b.timers.values()).find((t) => t.ms === 5000);
  assert.ok(wd, 'the stream sets a 5s watchdog');
  wd.fn();
  assert.strictEqual(b.ctx.STREF.ws, null, 'the stuck stream is closed');
  assert.strictEqual(b.els.info.textContent, 'stream: no frames yet');
  assert.strictEqual(b.els.msg.innerHTML, '', 'no blocking error overlay; the screenshot view is back');
  assert.strictEqual(b.els.scr.classList.contains('hidden'), false);
});

test('a screencap that lands after the stream started does not unhide the old screenshot', async () => {
  const b = boot({ deferredScreen: true });
  await b.flush();
  assert.strictEqual(b.wsList.length, 1, 'the stream started');
  assert.strictEqual(b.els.scr.classList.contains('hidden'), true);
  b.releaseScreen();                                 // the pre-stream screencap answers late
  await b.flush(); await b.flush();
  assert.strictEqual(b.els.scr.classList.contains('hidden'), true, 'the stale screenshot stays hidden under the canvas');
  assert.strictEqual(b.els.scr.src, '', 'the old screenshot is not put back on screen');
});

test('touch and scroll control messages match the scrcpy 2.4 wire format', async () => {
  const b = boot();
  await b.flush();
  b.send(header(360, 800));                         // dW/dH come from the header
  const ws = b.wsList[0];
  const fire = (type, p) => (b.els.cv._ev[type] || []).forEach((fn) => fn(Object.assign({ preventDefault() {} }, p)));
  fire('pointerdown', { button: 0, clientX: 180, clientY: 400, pointerId: 1 });
  fire('pointerup', { button: 0, clientX: 180, clientY: 400, pointerId: 1 });
  assert.strictEqual(ws.sent.length, 2, 'down + up');
  const down = ws.sent[0], up = ws.sent[1];
  assert.strictEqual(down.length, 1 + 32, 'channel byte + 32-byte INJECT_TOUCH_EVENT (2.4)');
  assert.strictEqual(down[0], 1, 'control channel prefix');
  assert.strictEqual(down[1], 2, 'INJECT_TOUCH_EVENT');
  assert.strictEqual(down[2], 0, 'ACTION_DOWN');
  assert.strictEqual(down.readBigInt64BE(3), -2n, 'pointer id -2 (generic finger), not -1 (mouse)');
  assert.strictEqual(down.readInt32BE(11), 180);
  assert.strictEqual(down.readInt32BE(15), 400);
  assert.strictEqual(down.readUInt16BE(19), 360, 'screen width is a u16');
  assert.strictEqual(down.readUInt16BE(21), 800, 'screen height is a u16');
  assert.strictEqual(down.readUInt16BE(23), 0xffff, 'pressure 1.0');
  assert.strictEqual(down.readInt32BE(25), 0);
  assert.strictEqual(down.readInt32BE(29), 0);
  assert.strictEqual(up[2], 1, 'ACTION_UP');
  assert.strictEqual(up.readUInt16BE(23), 0, 'released pressure');
  fire('wheel', { deltaY: -100, clientX: 180, clientY: 400 });
  const w = ws.sent[2];
  assert.strictEqual(w.length, 1 + 21, 'channel byte + 21-byte INJECT_SCROLL_EVENT (2.4)');
  assert.strictEqual(w[0], 1); assert.strictEqual(w[1], 3);
  assert.strictEqual(w.readInt32BE(2), 180);
  assert.strictEqual(w.readInt32BE(6), 400);
  assert.strictEqual(w.readUInt16BE(10), 360);
  assert.strictEqual(w.readUInt16BE(12), 800);
  assert.strictEqual(w.readInt16BE(14), 0, 'hScroll');
  assert.strictEqual(w.readInt16BE(16), 32767, 'vScroll i16 fixed-point');
  assert.strictEqual(w.readInt32BE(18), 0);
});

test('view switch: Stream is the default; Screenshots stops the stream and resumes screencaps; Stream starts again', async () => {
  const b = boot();
  await b.flush();
  assert.strictEqual(b.ctx.STREF.mode, 'stream', 'stream is the default view');
  assert.strictEqual(b.els.stream.classList.contains('on'), true);
  assert.strictEqual(b.els.shots.classList.contains('on'), false);
  assert.strictEqual(b.wsList.length, 1);
  const click = (id) => (b.els[id]._ev.click || []).forEach((fn) => fn({ preventDefault() {} }));
  click('shots');
  assert.strictEqual(b.ctx.STREF.mode, 'shots');
  assert.strictEqual(b.ctx.STREF.ws, null);
  assert.strictEqual(b.wsList[0].closed, true, 'the stream WebSocket is closed');
  assert.strictEqual(b.els.shots.classList.contains('on'), true);
  assert.strictEqual(b.els.stream.classList.contains('on'), false);
  assert.strictEqual(b.els.cv.classList.contains('on'), false, 'canvas hidden');
  assert.strictEqual(b.els.scr.classList.contains('hidden'), false, 'screenshots shown');
  click('stream');
  assert.strictEqual(b.ctx.STREF.mode, 'stream');
  assert.strictEqual(b.wsList.length, 2, 'a fresh WebSocket starts the stream again');
  assert.strictEqual(b.els.stream.classList.contains('on'), true);
  assert.strictEqual(b.els.shots.classList.contains('on'), false);
});

test('a stream that ends or fails flips the switch to Screenshots', async () => {
  const b = boot();
  await b.flush();
  b.wsList[0].onmessage({ data: JSON.stringify({ type: 'ended', why: 'server exited' }) });
  assert.strictEqual(b.ctx.STREF.mode, 'shots');
  assert.strictEqual(b.els.shots.classList.contains('on'), true);
  assert.strictEqual(b.els.stream.classList.contains('on'), false);
  assert.strictEqual(b.ctx.STREF.ws, null);
});

test('single parser helpers, no leftovers', async () => {
  const b = boot();
  await b.flush();
  b.sendAll(cat(header(360, 800), CONFIG, KEY, DELTA), 5);
  assert.strictEqual(b.configured.length, 1);
  assert.strictEqual((SCRIPT.match(/function draw\(/g) || []).length, 1, 'draw is defined once');
  assert.strictEqual((SCRIPT.match(/function concat2\(/g) || []).length, 1, 'concat2 is defined once');
  assert.match(SCRIPT, /function Buffer4\(n\)/);
  assert.match(SCRIPT, /function concat2all\(parts\)/);
  assert.match(SCRIPT, /frameData\.close\(\)/);
  assert.doesNotMatch(SCRIPT, /nalTypes/);
  assert.doesNotMatch(SCRIPT, /ST\.voff/);
});
