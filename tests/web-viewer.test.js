'use strict';
// web-viewer.js: the Files viewer's pages for docx and spreadsheets. Each is one self-contained
// page (its library inlined, nothing fetched) served in a CSP sandbox, so a workspace file never
// renders on the launcher's origin.
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
process.env.WEB_VENDOR_DIR = path.join(__dirname, '..', 'html', 'vendor');
const viewer = require('../scripts/web-viewer.js');

function serve(kind) {
  const r = { code: 0, headers: {}, body: '' };
  viewer.serve({ writeHead(c, h) { r.code = c; r.headers = h || {}; }, end(b) { r.body = String(b || ''); } }, kind);
  return r;
}

test('docx and sheet pages are self-contained and sandboxed', () => {
  for (const [kind, marker] of [['docx', 'renderAsync'], ['sheet', 'sheet_to_html']]) {
    const r = serve(kind);
    assert.strictEqual(r.code, 200, kind);
    const csp = r.headers['content-security-policy'];
    assert.match(csp, /^sandbox allow-scripts/, 'an opaque origin: no cookies, no API');
    assert.doesNotMatch(csp, /allow-same-origin/);
    assert.match(csp, /default-src 'none'/, 'the page can fetch nothing');
    assert.ok(r.body.includes(marker), kind + ' renders with its library');
    // the libraries are inlined: no <script src>, and no early </script> inside them
    assert.doesNotMatch(r.body, /<script[^>]+src=/i);
    assert.strictEqual(r.body.match(/<\/script>/gi).length, 2, kind + ': exactly the two script blocks');
    assert.ok(r.body.includes("e.source!==parent"), 'only the launcher can hand it a file');
  }
});

test('an unknown viewer is a 404', () => {
  assert.strictEqual(serve('exe').code, 404);
  assert.strictEqual(serve('../web-viewer').code, 404);
});
