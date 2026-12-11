'use strict';
// The Files tab's viewer pages for office files: GET /viewer/docx and GET /viewer/sheet.
//
// A workspace file is untrusted content, and the launcher's origin can run shells, so office
// files are never rendered into the launcher's own page. Each viewer is a page of its own with
// its library INLINED, served with a CSP sandbox: an opaque origin with no cookies and no API,
// that may fetch nothing at all (default-src 'none'; only inline scripts/styles, data: and blob:).
// The launcher fetches the file's bytes itself (same origin, behind the login) and posts them in:
//   parent -> iframe   {cbView: 'file', name, buf: ArrayBuffer}
//   iframe -> parent   {cbView: 'ready'} once loaded, {cbView: 'error', message} if rendering fails
// Libraries: html/vendor (see its README), copied to /usr/local/share/claude-web/vendor.
const fs = require('fs');
const path = require('path');

const VENDOR = process.env.WEB_VENDOR_DIR ||
  (fs.existsSync('/usr/local/share/claude-web/vendor') ? '/usr/local/share/claude-web/vendor' : path.join(__dirname, '..', 'html', 'vendor'));
const CSP = "sandbox allow-scripts allow-popups; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; " +
  "style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:; frame-ancestors 'self'";

const KINDS = {
  docx: { libs: ['jszip.min.js', 'docx-preview.min.js'], render: `
    async function render(name, buf){
      var out=document.getElementById('out');
      await docx.renderAsync(new Blob([buf]), out, null, { inWrapper: true, ignoreLastRenderedPageBreak: true, breakPages: true, useBase64URL: false });
    }` },
  sheet: { libs: ['xlsx.full.min.js'], render: `
    function render(name, buf){
      var wb=XLSX.read(new Uint8Array(buf), { type: 'array', cellDates: true, dense: true });
      var out=document.getElementById('out'), tabs=document.createElement('div'); tabs.className='tabs';
      var body=document.createElement('div'); body.className='sheet';
      function show(i){
        var ws=wb.Sheets[wb.SheetNames[i]];
        body.innerHTML=XLSX.utils.sheet_to_html(ws, { editable: false, header: '', footer: '' });
        [].forEach.call(tabs.children, function(b, j){ b.classList.toggle('on', i===j); });
      }
      wb.SheetNames.forEach(function(n, i){ var b=document.createElement('button'); b.textContent=n; b.onclick=function(){ show(i); }; tabs.appendChild(b); });
      if(wb.SheetNames.length>1) out.appendChild(tabs);
      out.appendChild(body); show(0);
    }` },
};

const STYLE = `
  html,body{margin:0;background:#f3f4f6;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1f2430}
  #msg{padding:24px;color:#5b6573}
  .docx-wrapper{background:#f3f4f6 !important;padding:16px 0 !important}
  .docx-wrapper>section.docx{box-shadow:0 1px 6px rgba(0,0,0,.12) !important;margin-bottom:16px !important}
  .tabs{position:sticky;top:0;display:flex;gap:4px;padding:8px 10px;background:#fff;border-bottom:1px solid #e3e6ec;overflow-x:auto}
  .tabs button{border:1px solid #e3e6ec;background:#f7f8fa;border-radius:7px;padding:4px 10px;font:inherit;font-size:12.5px;cursor:pointer;white-space:nowrap}
  .tabs button.on{background:#eef0ff;border-color:#5b5bd6;color:#3d3daf}
  .sheet{padding:10px;overflow:auto}
  .sheet table{border-collapse:collapse;background:#fff;font-size:12.5px}
  .sheet td{border:1px solid #e3e6ec;padding:3px 7px;white-space:nowrap;max-width:420px;overflow:hidden;text-overflow:ellipsis}
`;

const cache = {};
function page(kind) {
  const k = KINDS[kind];
  if (!k) return null;
  if (cache[kind]) return cache[kind];
  // a library must not end the inline <script> early
  const libs = k.libs.map((f) => fs.readFileSync(path.join(VENDOR, f), 'utf8').replace(/<\/script/gi, '<\\/script')).join('\n;\n');
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${STYLE}</style></head><body><div id="msg">Loading…</div><div id="out"></div>
<script>${libs}</script>
<script>
${k.render}
window.addEventListener('message', function(e){
  var d=e.data;
  if(e.source!==parent || !d || d.cbView!=='file') return;
  Promise.resolve().then(function(){ return render(d.name, d.buf); })
    .then(function(){ document.getElementById('msg').remove(); },
      function(err){ document.getElementById('msg').textContent='Cannot show this file: '+(err && err.message || err);
        parent.postMessage({cbView:'error', message:String(err && err.message || err)}, '*'); });
});
parent.postMessage({cbView:'ready'}, '*');
</script></body></html>`;
  cache[kind] = html;
  return html;
}

function serve(res, kind) {
  let html;
  try { html = page(kind); } catch (e) { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('viewer unavailable: ' + e.message); return; }
  if (!html) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('no such viewer'); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP,
    'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
  res.end(html);
}

module.exports = { serve, page, KINDS, CSP };
