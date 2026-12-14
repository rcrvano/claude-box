'use strict';
// The session's PR tab (html/launcher.html): the segment, the view container and the PR
// rendering block. Source assertions — the code is DOM-bound; the data side (gh shapes,
// caching) is covered by tests/web-prs.test.js.
// Run: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'html', 'launcher.html'), 'utf8');
const segAt = html.indexOf('<div class="seg hidden" id="modeseg">');
const prAt = html.indexOf('======================= PR tab');
assert.ok(segAt > 0, 'the modeseg exists');
assert.ok(prAt > 0, 'the prRender block exists');
const prBlock = html.slice(prAt, html.indexOf('======================= top bar', prAt));

test('a PR segment sits in the modeseg after Files, enabled only with a session', () => {
  const segHtml = html.slice(segAt, segAt + 700);
  assert.ok(segHtml.includes('<button type="button" data-m="pr" title="Pull requests of this session">PR</button>'), 'the PR button is there');
  assert.ok(segHtml.indexOf('data-m="pr"') > segHtml.indexOf('data-m="files"'), 'PR comes after Files');
  assert.match(html, /b\.dataset\.m==='console'\|\|b\.dataset\.m==='pr' \? !p\.token/, 'the PR button needs a session, not a cwd');
});

test('the PR view container with CSS inside #views', () => {
  const views = html.indexOf('<div id="views">');
  const prv = html.indexOf('<div id="prv"');
  assert.ok(views > 0 && prv > views && prv < html.indexOf('</main>', views), '#prv sits inside #views');
  assert.match(html, /#prv\{position:absolute;inset:0;display:none;overflow:auto/, 'hidden by default, fills the view');
  assert.match(html, /#prv\.on\{display:block\}/);
});

test('the render is guarded against a session switch showing the previous session', () => {
  assert.match(prBlock, /if\(prsSess!==ACTIVE\)/, 'the stale-render guard');
  assert.match(prBlock, /No pull requests in this session yet/, 'empty state');
  assert.match(prBlock, /p\.ctxBusy/, 'loading state while /context is in flight');
});

test('the data comes from /pr/view, patches lazily from /pr/view/files', () => {
  assert.match(prBlock, /fetch\('\/pr\/view\?url='/);
  assert.match(prBlock, /refresh=1/, 'the Refresh button forces a re-fetch');
  assert.match(prBlock, /\/pr\/view\/files\?url=/, 'lazy per-file patch fetch');
  assert.match(prBlock, /cb-prviewed:/, 'viewed checkboxes persist in localStorage');
  assert.match(prBlock, /window\.open\(prSel,'_blank','noopener'\)/, 'Open on GitHub');
  assert.doesNotMatch(prBlock, /method:\s*'POST'/, 'read-only: no write calls');
  assert.doesNotMatch(prBlock, /api\.github\.com/, 'no direct GitHub API from the page');
  assert.match(prBlock, /'no data yet'/, 'the client knows the miss answer');
  assert.match(prBlock, /prOpen\(url, ?refresh, ?tries\+1\)/, 'a miss re-polls instead of hanging on Loading');
  assert.match(prBlock, /setTimeout\(/, 'the re-poll is timed, not a busy loop');
});

test('p.prview joins the fview/tview/cview/wview flag conventions', () => {
  // every branch that switches a view clears prview alongside the other three
  assert.match(html, /p\.fview=true; p\.tview=false; p\.cview=false; p\.wview=false; p\.prview=false;/);
  assert.match(html, /p\.tview=true; p\.fview=false; p\.cview=false; p\.wview=false; p\.prview=false;/);
  assert.match(html, /p\.cview=true; p\.fview=false; p\.tview=false; p\.wview=false; p\.prview=false;/);
  assert.strictEqual((html.match(/p\.wview=true; p\.fview=false; p\.tview=false; p\.cview=false; p\.prview=false;/g) || []).length, 2, 'the web branch and ctxOpen both clear prview');
  assert.match(html, /p\.fview=false; p\.tview=false; p\.cview=false; p\.wview=false; p\.prview=false;/, 'the fallback reset clears prview');
  assert.match(html, /p\.prview=true; p\.fview=false/, 'the modeseg PR branch sets the flag');
  assert.match(html, /p\.prview \? b\.dataset\.m==='pr'/, 'renderTop lights the segment on');
  assert.match(html, /if\(p\.fview\|\|p\.prview\) return;/, 'focusActive skips the PR view');
  assert.match(html, /!p\.wview && !p\.prview/, 'activate hides the chat/term views under prview');
  assert.match(prBlock, /prRender\(p\)/, 'activate/ctx refresh re-render through prRender');
});

test('the PR tab is laid out as GitHub does: Overview / Conversation / Files changed', () => {
  assert.match(prBlock, /data-ptab="'\+t\[0\]\+'"/, 'tabs switch by data-ptab');
  for (const t of ['overview', 'conversation', 'files']) assert.ok(prBlock.includes("'" + t + "'"), 'tab ' + t);
  assert.match(prBlock, /clientWidth<760\?'overview':'conversation'/, 'the narrow pane opens on Overview, a wide one on Conversation');
  assert.match(prBlock, /function prDiffRows\(/, 'diffs carry old / new line numbers');
  assert.match(prBlock, /class="dthr"/, 'a review thread sits under its line in the diff');
  assert.match(prBlock, /function prTree\(/, 'Files changed has a file tree');
  assert.match(prBlock, /Needs an answer/, 'Overview lists what waits for an answer');
  assert.match(html, /@container \(min-width:820px\)/, 'the tree and the side column appear only when the pane is wide');
});

test('diffs mark the changed words of a replaced line, and colour code', () => {
  const vm = require('vm');
  const pick = (name) => { const i = prBlock.indexOf('function ' + name + '('); let d = 0, k = prBlock.indexOf('{', i);
    for (; k < prBlock.length; k++) { if (prBlock[k] === '{') d++; else if (prBlock[k] === '}' && --d === 0) break; } return prBlock.slice(i, k + 1); };
  const vars = prBlock.match(/var PR_KW=.*;\n/)[0] + prBlock.match(/var PR_TOK=.*;\n/)[0];
  const ctx = { esc: (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])) };
  vm.runInNewContext(vars + ['prTokens', 'prWordDiff', 'prCodeHtml', 'prDiffLines', 'prLineTx'].map(pick).join('\n') + '\nthis.f={prDiffLines,prLineTx,prTokens};', ctx);
  const L = ctx.f.prDiffLines(['-  safe_divide(rn.total_fact, vh.tvl)', '+  safe_divide(rn.yield_fact, vh.tvl)', '-old()', '+/** new */']);
  const del = ctx.f.prLineTx(L[0]), add = ctx.f.prLineTx(L[1]);
  assert.match(del, /<span class="wd">total_fact<\/span>/, 'the removed word is marked');
  assert.match(add, /<span class="wd">yield_fact<\/span>/, 'the added word is marked');
  assert.doesNotMatch(add, /class="[^"]*wd[^"]*">safe_divide/, 'unchanged words are not');
  assert.match(add, /<span class="sf">safe_divide<\/span>/, 'a call is coloured');
  assert.doesNotMatch(ctx.f.prLineTx(L[3]), /wd/, 'lines with nothing in common get no word marks');
  assert.strictEqual(ctx.f.prTokens("x = 'a b' -- note").filter((t) => t.k === 'ss' || t.k === 'sc').map((t) => t.t).join('|'), "'a b'|-- note");
});

test('the Knowledge base view is in the left menu', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, '..', 'html', 'launcher.html'), 'utf8');
  assert.match(html, /id="kbbtn"[^>]*>.*Knowledge base/);
  assert.match(html, /<div id="kbv">/);
  for (const f of ['openKb', 'closeKb', 'renderKb', 'kbCard']) assert.ok(html.includes('function ' + f + '('), f);
  assert.match(html, /fetch\('kb\/entry'/);
});
