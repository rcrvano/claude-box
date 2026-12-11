# Vendored libraries

Served from the box itself, never from a CDN.

| File | Library | Version | License | Used by |
|---|---|---|---|---|
| `xterm.js`, `xterm.css`, `xterm-addon-fit.js` | xterm.js | — | MIT | the console page (inlined by `build-index.js`) |
| `jszip.min.js` | [JSZip](https://github.com/Stuk/jszip) | 3.10.2 | MIT or GPL-3.0 | the Files viewer: docx (`scripts/web-viewer.js`) |
| `docx-preview.min.js` | [docx-preview](https://github.com/VolodymyrBaydalka/docxjs) | 0.4.1 | Apache-2.0 | the Files viewer: docx |
| `xlsx.full.min.js` | [SheetJS CE](https://sheetjs.com) (cdn.sheetjs.com/xlsx-0.20.3) | 0.20.3 | Apache-2.0 | the Files viewer: spreadsheets |
