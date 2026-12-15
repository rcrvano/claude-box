'use strict';
// web-chat.js wraps web-registry.js in a local `registry` object: every method the module calls on it
// must exist there (box_sessions / box_send once failed with "registry.list is not a function").
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('every registry.<method>() web-chat.js calls is defined in its wrapper', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'web-chat.js'), 'utf8');
  const m = src.match(/const registry = \{([\s\S]*?)\n\};/);
  assert.ok(m, 'registry wrapper not found');
  const defined = new Set([...m[1].matchAll(/^\s{2}(?:async\s+)?(\w+)\s*\(/gm)].map((x) => x[1]));
  const used = new Set([...src.matchAll(/\bregistry\.(\w+)\(/g)].map((x) => x[1]));
  for (const u of used) assert.ok(defined.has(u), 'registry.' + u + '() is called but not defined in the wrapper');
  assert.ok(used.has('list'));
});
