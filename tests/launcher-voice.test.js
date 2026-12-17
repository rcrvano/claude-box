'use strict';
// Voice input (html/launcher.html VOICE): the recognizer delivers the last phrase after stop(); by then
// the message is sent and the composer cleared, so that late result must not write the text back.
// The VOICE block runs in a sandbox with a fake SpeechRecognition.
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'html', 'launcher.html'), 'utf8');
const start = html.indexOf('var VOICE=(function(){');
const end = html.indexOf('})();', start) + 5;
assert.ok(start > 0 && end > start, 'VOICE block found');

function res(t, fin) { const r = [{ transcript: t }]; r.isFinal = fin; return r; }

test('a phrase delivered after stop (the message was sent) does not come back into the composer', () => {
  const recs = [];
  function SR() { recs.push(this); }
  SR.prototype.start = function () {};
  SR.prototype.stop = function () {};
  const cls = () => ({ add() {}, remove() {} });
  const ctx = {
    window: { SpeechRecognition: SR, isSecureContext: true }, navigator: { userAgent: 'desktop' },
    document: { addEventListener() {}, querySelectorAll() { return []; }, activeElement: null },
    ls() { return 'en-US'; }, note() {}, esc: (s) => s, setTimeout() { return 1; }, clearTimeout() {},
    Event: function (n) { this.type = n; },
  };
  vm.createContext(ctx);
  vm.runInContext(start ? html.slice(start, end) + '\nthis.VOICE=VOICE;' : '', ctx);
  const ta = { value: 'hello', selectionStart: 5, selectionEnd: 5, setSelectionRange() {}, dispatchEvent() {} };
  const p = { ta, mic: { classList: cls() }, voiceEl: { classList: cls(), querySelector: () => ({}) } };
  const V = ctx.VOICE;
  V.start(p);
  const r = recs[0];
  r.onresult({ resultIndex: 0, results: [res('world', false)] });
  assert.strictEqual(ta.value, 'hello world', 'the phrase shows live');
  V.stop(true);                                    // the Send button
  assert.strictEqual(ta.value, 'hello world', 'the phrase in flight is kept for sending');
  ta.value = '';                                   // send() clears the composer
  r.onresult({ resultIndex: 0, results: [res('world', true)] });   // the late final result
  r.onend && r.onend();
  assert.strictEqual(ta.value, '', 'the late result is dropped');
});
