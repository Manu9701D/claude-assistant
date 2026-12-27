// Vista previa de archivos en el panel lateral: un servidor HTTP solo para este equipo (127.0.0.1, con
// un token en la ruta) que el <webview> aislado del panel carga como una página local.
// - HTML, PDF, imágenes, SVG y texto: tal cual (el HTML con sus archivos de al lado, que se sirven
//   desde su carpeta raíz: la de trabajo de la pestaña o la suya).
// - Word, Excel/CSV/ODS, Markdown (mdview.mjs) y PowerPoint: convertidos a una página legible (sin scripts
//   salvo los propios de la vista, con nonce). Se convierten en un hilo aparte: un Excel grande tarda
//   segundos y aquí dejaría la app parada.
// - Word, Excel/CSV y PDF se pueden editar ahí mismo (docedit.mjs guarda los cambios; el PDF, con pdf.js:
//   texto, dibujo, resaltado y formularios).
// Dos orígenes (dos puertos): el del archivo tal cual (HTML con sus scripts; también Markdown, vídeo y
// audio, que no se editan) y el de las vistas que llevan la clave para guardar; así una página HTML no
// puede leer esa clave ni guardar nada. Las páginas que escribe Claude en el chat no son archivos: cada una
// se sirve de memoria en su propio origen (a-<id>.localhost), sin nada más al alcance.
// Cada archivo que se enseña se vigila y la interfaz recarga la vista al cambiar (watch).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { createRequire } from 'node:module';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { patchDocx, patchXlsx, patchCsv, sniffCsv, decodeText, encodeText, decodeXml } from './docedit.mjs';
import { evaluator, formatValue, localFormat, errorText } from './formulas.mjs';
import { markdownParts, libFile } from './mdview.mjs';
import { sheetStyles } from './sheetstyle.mjs';

const IS_WIN = process.platform === 'win32';
const MAX_ROWS = 3000;
const MAX_COLS = 200;
const MIME = {
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
  pdf: 'application/pdf', txt: 'text/plain', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', wasm: 'application/wasm',
};
// Lo que se edita en la vista
const EDITABLE = new Set(['docx', 'xlsx', 'xlsm', 'csv', 'tsv', 'pdf']);
// Lo que el origen de las vistas sirve tal cual (nada con scripts: HTML, SVG, JS)
const PLAIN = new Set(['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'woff', 'woff2', 'ttf', 'otf']);
// pdf.js (visor y editor de PDF)
let PDFJS = null;
try { PDFJS = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')); } catch {}
// Lo que se convierte a página
const CONVERT = new Set(['docx', 'xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv', 'md', 'markdown', 'pptx']);
const VIDEO = new Set(['mp4', 'm4v', 'mov', 'webm', 'ogv']);
const AUDIO = new Set(['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac']);
// Páginas de la vista que van en el origen del archivo tal cual: no se editan y necesitan lo de al lado
const RAW_VIEW = new Set(['md', 'markdown', ...VIDEO, ...AUDIO]);
// Lo que se puede enseñar (la interfaz abre sola todo menos Markdown: AUTO_DOC en app.js)
export const PREVIEW_EXT = new Set([...CONVERT, ...VIDEO, ...AUDIO, 'html', 'htm', 'pdf', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico']);
export const extOf = (f) => path.extname(String(f)).slice(1).toLowerCase();

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const HOME = os.homedir();
const same = (a, b) => (IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
const inside = (root, f) => {
  const rel = path.relative(root, f);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
};

// Estilo de las páginas convertidas: en claro, como el papel de Word o Excel
const BASE_CSS = `
:root { color-scheme: light; --bg: #ecebe6; --paper: #fff; --text: #1f1e1b; --muted: #74726a; --line: #e2e0d8; --head: #f6f5f1; --sel: #d97757; }
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.6 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif; }
a { color: #c6613f; }
img { max-width: 100%; height: auto; }
.page { max-width: 820px; margin: 28px auto 60px; padding: 64px 72px; background: var(--paper); border-radius: 6px; box-shadow: 0 1px 3px rgba(0,0,0,.08), 0 8px 28px rgba(0,0,0,.06); }
@media (max-width: 700px) { .page { margin: 0; min-height: 100vh; padding: 28px 22px; border-radius: 0; box-shadow: none; } }
.page h1, .page h2, .page h3 { line-height: 1.25; margin: 1.2em 0 .5em; } .page h1:first-child, .page h2:first-child { margin-top: 0; }
.page table { border-collapse: collapse; margin: 1em 0; } .page td, .page th { border: 1px solid var(--line); padding: 4px 8px; vertical-align: top; }
.page pre { background: var(--head); padding: 12px 14px; border-radius: 8px; overflow: auto; font-size: 13px; }
.page code { font-family: "Cascadia Code", Consolas, ui-monospace, monospace; font-size: .9em; }
.page blockquote { margin: 1em 0; padding: 0 1em; border-left: 3px solid var(--line); color: var(--muted); }
.note { margin: 40px auto; max-width: 520px; text-align: center; color: var(--muted); }
`;

const SHEET_CSS = `
html, body { height: 100%; overflow: hidden; }
body { display: flex; flex-direction: column; background: var(--paper); font-size: 13px; }
.fx { display: flex; align-items: center; gap: 10px; padding: 6px 10px; border-bottom: 1px solid var(--line); background: var(--head); font-size: 12.5px; flex: none; }
.fx .addr { min-width: 64px; padding: 2px 8px; border: 1px solid var(--line); border-radius: 5px; background: var(--paper); font-weight: 600; text-align: center; }
.fx .fxi { color: var(--muted); font-style: normal; }
.fx .val { flex: 1; min-width: 0; border: 0; outline: none; padding: 3px 6px; border-radius: 5px; background: transparent; color: var(--text); font: 12.5px "Cascadia Code", Consolas, ui-monospace, monospace; }
.fx .val:not([readonly]):focus { background: var(--paper); box-shadow: 0 0 0 1px var(--line); }
.grid { flex: 1; overflow: auto; }
.sheet { display: none; } .sheet.on { display: block; }
[hidden] { display: none !important; }
table { border-collapse: separate; border-spacing: 0; }
td, th { border-right: 1px solid var(--line); border-bottom: 1px solid var(--line); padding: 3px 7px; white-space: nowrap; max-width: 420px; overflow: hidden; text-overflow: ellipsis; height: 22px; }
th { position: sticky; top: 0; z-index: 2; background: var(--head); color: var(--muted); font-weight: 500; font-size: 11.5px; text-align: center; }
th.rn, td.rn { position: sticky; left: 0; z-index: 1; background: var(--head); color: var(--muted); font-size: 11.5px; text-align: center; min-width: 42px; }
th.rn { z-index: 3; }
td.n { text-align: right; font-variant-numeric: tabular-nums; }
td.b { font-weight: 600; }
td.cur { outline: 2px solid var(--sel); outline-offset: -2px; }
td:not(.rn) { cursor: cell; }
th:not(.rn) { min-width: 64px; }
td.editing { padding: 0; overflow: visible; }
.cell-in { display: block; width: 100%; min-width: 100%; min-height: 21px; border: 0; outline: none; padding: 3px 7px; font: inherit; color: inherit; text-align: inherit; background: inherit; }
td.pend { color: var(--muted); font-style: italic; }
.edbar { bottom: 48px; }
.tabs { display: flex; gap: 2px; padding: 0 8px; border-top: 1px solid var(--line); background: var(--head); flex: none; overflow-x: auto; }
.tabs button { font: inherit; font-size: 12.5px; padding: 6px 14px; border: 0; background: none; color: var(--muted); cursor: pointer; border-bottom: 2px solid transparent; white-space: nowrap; }
.tabs button.on { color: var(--text); border-bottom-color: var(--sel); background: var(--paper); }
.tabs .hid { margin-left: auto; align-self: center; padding: 0 6px; color: var(--muted); font-size: 11.5px; white-space: nowrap; }
.more { padding: 10px 14px; color: var(--muted); }
`;

// Con el formato del Excel (sheetstyle.mjs): lo que no dice otra cosa va abajo, como allí
const STYLED_CSS = `
tbody td { vertical-align: bottom; } td.rn { vertical-align: middle; }
.nogrid td:not(.rn) { border-color: transparent; }
td.sp:not(.editing) { overflow: visible; border-right-color: transparent; }
td.cur { box-shadow: inset 0 0 0 3px var(--paper); }
`;

const SLIDES_CSS = `
.slides { max-width: 900px; margin: 24px auto 60px; padding: 0 20px; display: grid; gap: 18px; }
.slide { aspect-ratio: 16 / 9; background: var(--paper); border-radius: 8px; box-shadow: 0 1px 3px rgba(0,0,0,.08), 0 8px 28px rgba(0,0,0,.06); padding: 5% 6%; overflow: hidden; position: relative; display: flex; flex-direction: column; gap: .4em; }
.slide .num { position: absolute; right: 14px; bottom: 10px; font-size: 12px; color: var(--muted); }
.slide h2 { margin: 0 0 .3em; font-size: 1.6em; line-height: 1.2; }
.slide p { margin: 0; } .slide :is(h2, p, td) { white-space: pre-line; }
.slide table { border-collapse: collapse; font-size: .85em; } .slide td { border: 1px solid var(--line); padding: 3px 8px; vertical-align: top; }
.slide img { max-height: 45%; object-fit: contain; align-self: flex-start; }
`;

// edit: la página guarda (fetch a su origen); pdf: además carga pdf.js (módulos, worker y wasm de su origen)
// open: Markdown y medios (imágenes de internet, archivos de al lado y src, un script de _lib)
function page(title, body, { css = '', script = '', nonce = '', edit = false, pdf = false, open = false, src = '', head = '' } = {}) {
  const csp = open ? [
    "default-src 'none'", "img-src 'self' data: blob: https:", "media-src 'self' https:", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:",
    `script-src ${nonce ? `'nonce-${nonce}'` : "'none'"}`, "base-uri 'none'", "form-action 'none'",
  ] : [
    "default-src 'none'", "img-src data: blob: 'self'", `style-src 'unsafe-inline'${pdf ? " 'self'" : ''}`, "font-src data: 'self'",
    `script-src ${nonce ? `'nonce-${nonce}'${pdf ? " 'self' 'wasm-unsafe-eval'" : ''}` : "'none'"}`,
    ...(edit || pdf ? ["connect-src 'self'"] : []), ...(pdf ? ["worker-src 'self'"] : []),
  ];
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp.join('; ')}">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>${head}<style>${pdf ? PDF_BASE_CSS : BASE_CSS}${edit ? EDIT_CSS : ''}${css}</style></head>
<body>${body}${src ? `<script nonce="${nonce}" src="${src}"></script>` : ''}${script ? `<script${pdf || open ? ' type="module"' : ''} nonce="${nonce}">${script}</script>` : ''}</body></html>`;
}
const nonceOf = () => crypto.randomBytes(12).toString('base64');

// ---------- Edición: lo común (barra «Cambios sin guardar · Descartar · Guardar», Ctrl+S, y lo que
// pregunta la interfaz antes de recargar la vista: window.__editor) ----------
const EDIT_CSS = `
.edbar { position: fixed; right: 14px; bottom: 14px; z-index: 50; display: flex; align-items: center; gap: 4px; max-width: calc(100% - 28px); padding: 5px 5px 5px 14px; background: #2b2a27; color: #f4f3ee; border-radius: 999px; box-shadow: 0 6px 24px rgba(0,0,0,.22); font: 12.5px/1.3 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif; }
.edbar[hidden] { display: none; }
.edbar .msg { margin-right: 6px; min-width: 0; }
.edbar.ok { padding-right: 14px; }
.edbar.ok button { display: none; }
.edbar.err .msg { color: #ffb59c; }
.edbar button { font: inherit; border: 0; border-radius: 999px; padding: 5px 12px; cursor: pointer; background: transparent; color: inherit; white-space: nowrap; }
.edbar button:hover { background: rgba(255,255,255,.1); }
.edbar button.pri { background: #d97757; color: #fff; } .edbar button.pri:hover { background: #c6613f; }
.edbar button:disabled { opacity: .5; cursor: default; }
`;
// ed = { key, ver }. Cada formato pone fmt.collect() (lo que se envía, o null si no hay cambios) y fmt.saved()
const editScript = (ed) => `
const ED = ${JSON.stringify(ed)};
const fmt = {};
let dirty = false, busy = false;
// La interfaz lo oye por la consola (console-message del webview): el punto de la pestaña y los avisos
function mark(v) {
  if (v !== dirty) console.info('__ca:' + (v ? 'sucio' : 'limpio'));
  dirty = v;
}
const bar = document.createElement('div');
bar.className = 'edbar';
bar.hidden = true;
bar.innerHTML = '<span class="msg"></span><button type="button" data-ed="discard">Descartar</button><button type="button" class="pri" data-ed="save">Guardar</button>';
document.body.append(bar);
const SAVE_KEY = /Mac/.test(navigator.platform) ? '⌘S' : 'Ctrl+S';
function showBar(text, kind = '') {
  bar.querySelector('.msg').textContent = text;
  bar.classList.toggle('err', kind === 'err');
  bar.classList.toggle('ok', kind === 'ok');
  bar.hidden = false;
}
function setDirty(v) {
  mark(v);
  if (v) showBar('Cambios sin guardar · ' + SAVE_KEY);
  else if (!bar.classList.contains('err')) bar.hidden = true;
}
async function save() {
  if (busy || !dirty) return;
  busy = true;
  bar.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  showBar('Guardando…');
  try {
    const data = await fmt.collect();
    if (!data) { mark(false); bar.hidden = true; return; }
    const r = await fetch(location.pathname + '?guardar', { method: 'POST', headers: { 'x-clave': ED.key, 'x-version': String(ED.ver), 'content-type': data.type }, body: data.body });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'No se ha podido guardar');
    ED.ver = j.ver;
    mark(false);
    showBar('Guardado', 'ok');
    setTimeout(() => { if (!dirty && bar.classList.contains('ok')) bar.hidden = true; }, 1400);
    fmt.saved?.();
  } catch (e) { showBar(e.message, 'err'); }
  finally { busy = false; bar.querySelectorAll('button').forEach((b) => { b.disabled = false; }); }
}
bar.addEventListener('click', (e) => {
  const b = e.target.closest('[data-ed]');
  if (!b) return;
  if (b.dataset.ed === 'save') save();
  else { mark(false); location.reload(); }
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
}, true);
window.__editor = {
  // Para saber si un cambio del archivo es el propio (misma versión) o viene de fuera
  estado: () => (busy ? 'guardando' : dirty ? 'sucio' : ''),
  ver: () => ED.ver,
  fuera: () => showBar('Ha cambiado fuera de aquí. Descarta para ver la versión nueva.', 'err'),
};
`;

// Word: cada párrafo (título, elemento de lista, celda de tabla) se edita en su sitio y se guarda solo su
// texto. No se editan los que tienen imágenes, listas dentro o llamadas a notas (no se podrían guardar igual)
const DOCX_CSS = `
.ed { outline: none; border-radius: 3px; cursor: text; white-space: pre-wrap; transition: background-color .12s, box-shadow .12s; }
.ed:hover { background: rgba(217,119,87,.06); }
.ed:focus { background: rgba(217,119,87,.08); box-shadow: 0 0 0 4px rgba(217,119,87,.08); }
`;
const DOCX_SCRIPT = `
const SEL = 'article.page :is(p, h1, h2, h3, h4, h5, h6, li)';
const NOTE = 'li[id^="footnote-"], li[id^="endnote-"], li[id^="comment-"]';
const own = (el) => [...el.childNodes].filter((n) => !(n.nodeType === 1 && /^(UL|OL)$/.test(n.tagName))).map((n) => n.textContent).join('');
const norm = (s) => s.replace(/\\t/g, '');
let items = [];
// Cada párrafo con su texto y cuántos iguales hay antes: así lo encuentra quien guarda
function index() {
  const seen = new Map();
  items = [];
  for (const el of document.querySelectorAll(SEL)) {
    if (el.closest(NOTE)) continue;
    const t = norm(own(el));
    const k = seen.get(t) || 0;
    seen.set(t, k + 1);
    el.dataset.o = t;
    el.dataset.k = k;
    items.push(el);
  }
}
index();
for (const el of items) {
  if (!el.dataset.o.trim() || el.querySelector('ul, ol, img, table, a[href^="#footnote"], a[href^="#endnote"], a[href^="#comment"]')) continue;
  el.contentEditable = 'plaintext-only';
  el.classList.add('ed');
}
const inEd = (e) => (e.target.nodeType === 1 ? e.target : e.target.parentElement)?.closest('.ed');
document.addEventListener('beforeinput', (e) => {
  if (inEd(e) && (e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak')) e.preventDefault();
});
document.addEventListener('paste', (e) => {
  if (!inEd(e)) return;
  e.preventDefault();
  document.execCommand('insertText', false, (e.clipboardData.getData('text/plain') || '').replace(/\\s*[\\r\\n]+\\s*/g, ' '));
});
document.addEventListener('input', (e) => { if (inEd(e)) setDirty(true); });
fmt.collect = () => {
  const parrafos = items.filter((el) => el.classList.contains('ed')).map((el) => ({ o: el.dataset.o, k: +el.dataset.k, t: norm(own(el)) })).filter((p) => p.t !== p.o);
  return parrafos.length ? { type: 'application/json', body: JSON.stringify({ parrafos }) } : null;
};
fmt.saved = index;
`;

// ---------- Conversores ----------
async function docxPage(file, ed) {
  const mammoth = (await import('mammoth')).default;
  const { value } = await mammoth.convertToHtml({ path: file });
  const body = `<article class="page">${value || '<p class="note">El documento está vacío.</p>'}</article>`;
  if (!ed || !value) return page(path.basename(file), body);
  return page(path.basename(file), body, { css: DOCX_CSS, script: editScript(ed) + DOCX_SCRIPT, nonce: nonceOf(), edit: true });
}

async function markdownPage(file, { root, base }) {
  const { text } = decodeText(fs.readFileSync(file));
  const p = await markdownParts(text, { file, root, base: `${base}_lib/`, ext: (abs) => `${base}_ext/${encodeURIComponent(abs)}` });
  return page(path.basename(file), p.body, { ...p, open: true, nonce: p.script ? nonceOf() : '' });
}

// Vídeo y audio, con los controles de siempre y sin empezar solos
const MEDIA_CSS = `
html, body { height: 100%; } body { display: flex; align-items: center; justify-content: center; background: #1b1a18; }
video { max-width: 100%; max-height: 100%; outline: none; } audio { width: min(560px, 90%); }
.note { color: #b9b6ab; }
`;
function mediaPage(file) {
  const tag = AUDIO.has(extOf(file)) ? 'audio' : 'video';
  return page(path.basename(file), `<${tag} controls preload="metadata" src="${esc(encodeURIComponent(path.basename(file)))}"></${tag}>`, {
    css: MEDIA_CSS, open: true, nonce: nonceOf(),
    script: `document.querySelector('${tag}').addEventListener('error', (e) => { const p = document.createElement('p'); p.className = 'note'; p.textContent = 'Este formato no se puede reproducir aquí. Ábrelo con su aplicación.'; e.target.replaceWith(p); });`,
  });
}

// Hoja de cálculo como Excel: letras de columna, números de fila, celdas combinadas, pestañas de
// hojas y una barra que enseña la fórmula o el valor de la celda pulsada. Con ed (xlsx, xlsm, csv, tsv),
// también se edita como en Excel: escribir, F2 o doble clic, Intro, Tab, Supr, la barra de fórmulas y
// pegar un bloque copiado de otra hoja
// CSV: el texto tal como está en el archivo (sin que 2024-03-04 o 007 cambien), con los números como tales
function readCsv(XLSX, text, FS, opts) {
  const wb = XLSX.read(text, { ...opts, type: 'string', FS, raw: true });
  for (const ws of Object.values(wb.Sheets)) {
    for (const [a, cell] of Object.entries(ws)) {
      if (a[0] === '!' || cell.t !== 's' || typeof cell.v !== 'string') continue;
      if (/^=./.test(cell.v)) { ws[a] = { t: 'n', f: cell.v.slice(1) }; continue; }
      const m = /^\s*([-+]?)(\d+)(?:([.,])(\d+))?(%?)\s*$/.exec(cell.v);
      if (m && !/^0\d/.test(m[2]) && (m[3] !== ',' || FS !== ',')) ws[a] = { t: 'n', v: Number(`${m[1]}${m[2]}.${m[4] || 0}`) / (m[5] ? 100 : 1), w: cell.v };
    }
  }
  return wb;
}
async function sheetPage(file, ed) {
  const XLSX = await import('xlsx');
  const ext = extOf(file);
  const opts = { cellFormula: true, cellStyles: true, cellNF: true, dense: false };
  const buf = fs.readFileSync(file);
  const wb = ext === 'csv' || ext === 'tsv'
    ? ((t) => readCsv(XLSX, t, ext === 'tsv' ? '\t' : sniffCsv(t), opts))(decodeText(buf).text)
    : XLSX.read(buf, { ...opts, type: 'buffer' });
  // El formato de las celdas; si no se entiende, la hoja sale igual, solo con los fondos que da SheetJS
  const styles = ext === 'xlsx' || ext === 'xlsm' ? await sheetStyles(buf).catch(() => null) : null;
  const editable = !!ed && /^(xlsx|xlsm|csv|tsv)$/.test(ext);
  const fresh = ['1', 'true', 1, true].includes(wb.Workbook?.CalcPr?.fullCalcOnLoad);
  const value = evaluator(XLSX, wb, fresh);
  // Fechas: en la barra, completas y a la española; al escribir otra se guarda como fecha (data-d)
  const isDate = (c) => c?.t === 'n' && c.z && typeof c.v === 'number' && XLSX.SSF.is_date(localFormat(c.z));
  const dateText = (v) => XLSX.SSF.format(v < 1 ? 'h:mm:ss' : v % 1 ? 'dd/mm/yyyy h:mm' : 'dd/mm/yyyy', v);
  const dates = !wb.Workbook?.WBProps?.date1904;
  // Las hojas ocultas no se enseñan (salvo que lo estén todas)
  const isHidden = (i) => !!wb.Workbook?.Sheets?.[i]?.Hidden;
  const shown = wb.SheetNames.map((n, i) => i).filter((i) => !isHidden(i));
  if (!shown.length) shown.push(...wb.SheetNames.keys());
  const sheets = [];
  for (const [order, si] of shown.entries()) sheets.push(await (async () => {
    const name = wb.SheetNames[si];
    const ws = wb.Sheets[name];
    const head = (grid = true) => `<div class="sheet${order ? '' : ' on'}${grid ? '' : ' nogrid'}" data-s="${si}" data-name="${esc(name)}">`;
    if (!ws?.['!ref'] && !editable) return `${head()}<p class="more">Hoja vacía.</p></div>`;
    const r = XLSX.utils.decode_range(ws?.['!ref'] || 'A1');
    // Para editar, desde A1 y con sitio alrededor para escribir más
    const v = editable ? { s: { r: 0, c: 0 }, e: { r: Math.max(r.e.r + 1, 29), c: Math.max(r.e.c + 1, 9) } } : r;
    const lastR = Math.min(v.e.r, v.s.r + MAX_ROWS - 1);
    const lastC = Math.min(v.e.c, v.s.c + MAX_COLS - 1);
    // Celdas combinadas: la primera se extiende, las demás no se pintan
    const span = new Map();
    const ends = new Map();
    const st = await styles?.sheet(name, lastR).catch(() => null);
    const hidden = new Set();
    const cols = ws?.['!cols'] || [];
    // Filas y columnas ocultas: están, pero sin verse (así editar y moverse sigue cuadrando)
    const offR = (y) => !!ws?.['!rows']?.[y]?.hidden;
    const offC = (x) => !!cols[x]?.hidden;
    const seen = (a, b, off) => { let n = 0; for (let i = a; i <= b && n < 5000; i++) if (!off(i)) n++; return n; };
    for (const m of ws?.['!merges'] || []) {
      if (offR(m.s.r) || offC(m.s.c)) continue;
      ends.set(`${m.s.r},${m.s.c}`, m.e);
      span.set(`${m.s.r},${m.s.c}`, [seen(m.s.r, m.e.r, offR), seen(m.s.c, m.e.c, offC)]);
      for (let y = m.s.r; y <= m.e.r; y++) for (let x = m.s.c; x <= m.e.c; x++) if (y !== m.s.r || x !== m.s.c) hidden.add(`${y},${x}`);
    }
    const widthOf = (c) => cols[c]?.wpx || (cols[c]?.wch ? cols[c].wch * 7 + 10 : 0);
    // Un texto que se ajusta no pasa del ancho de su columna (o de las que ocupa, si está combinada)
    const room = (x, to) => { let n = 0; for (let c = x; c <= Math.min(to, lastC); c++) if (!offC(c)) n += Math.max(widthOf(c), 64); return n; };
    // Un texto largo se extiende sobre las celdas vacías de su derecha, como en Excel, si cabe en ellas; si no,
    // ensancha su columna
    const spills = (y, x, text) => {
      const need = st.spill(y, x, text);
      let have = room(x, x);
      if (need <= have) return 0;
      let c = x + 1;
      for (; c <= lastC && have < need; c++) {
        if (hidden.has(`${y},${c}`) || span.has(`${y},${c}`) || ws[XLSX.utils.encode_cell({ r: y, c })]) return 0;
        have += room(c, c);
      }
      return have >= need ? c - 1 : 0; // la última columna a la que llega
    };
    let html = '<table><thead><tr><th class="rn"></th>';
    for (let c = v.s.c; c <= lastC; c++) {
      const w = widthOf(c);
      html += `<th${offC(c) ? ' hidden' : ''}${w ? ` style="min-width:${Math.min(w, 420)}px"` : ''}>${XLSX.utils.encode_col(c)}</th>`;
    }
    html += '</tr></thead><tbody>';
    for (let y = v.s.r; y <= lastR; y++) {
      let upTo = -1; // hasta dónde llega el texto que se extiende
      const tall = st?.height(y) || 0;
      html += `<tr${offR(y) ? ' hidden' : ''}${tall > 22 ? ` style="height:${tall}px"` : ''}><td class="rn">${y + 1}</td>`;
      for (let x = v.s.c; x <= lastC; x++) {
        const key = `${y},${x}`;
        if (hidden.has(key)) continue;
        const addr = XLSX.utils.encode_cell({ r: y, c: x });
        const cell = ws?.[addr];
        const sp = span.get(key);
        const calc = cell?.f && (cell.v === undefined || fresh) ? value(name, addr) : undefined;
        // Recalculada: si sale lo mismo que lo guardado, como lo guardó Excel
        const useCalc = calc !== undefined && !(calc === cell.v && cell.w != null);
        const cls = [(useCalc ? typeof calc === 'number' : cell?.t === 'n') ? 'n' : '', st ? st.cls(y, x, ends.get(key)?.r, ends.get(key)?.c) : cell?.s?.font?.bold || cell?.s?.bold ? 'b' : ''].filter(Boolean).join(' ');
        const fill = st ? (st.wrap(y, x) ? ` style="max-width:${room(x, ends.get(key)?.c ?? x) + 10}px"` : '') : cell?.s?.fgColor?.rgb && cell.s.patternType === 'solid' ? ` style="background:#${String(cell.s.fgColor.rgb).slice(-6)}"` : '';
        const date = isDate(cell);
        const text = !cell ? '' : useCalc ? formatValue(XLSX, calc, cell.z, cell.f)
          : cell.t === 'e' ? errorText(cell.v) : cell.t === 'n' && localFormat(cell.z) !== cell.z ? formatValue(XLSX, cell.v, cell.z) : cell.w ?? cell.v ?? '';
        const raw = !cell ? '' : cell.f ? `=${cell.f}` : date ? dateText(cell.v) : /^(csv|tsv)$/.test(ext) ? cell.w ?? String(cell.v ?? '') : String(cell.v ?? '');
        const over = !!st && !sp && !fill && cell?.t === 's' && spills(y, x, String(text));
        if (over) upTo = over;
        html += `<td data-a="${addr}"${raw ? ` data-v="${esc(raw)}"` : ''}${date && dates ? ' data-d' : ''}${offC(x) ? ' hidden' : ''}${cls || x < upTo ? ` class="${cls}${x < upTo ? ' sp' : ''}"` : ''}${over ? ` style="max-width:${room(x, x)}px"` : fill}${sp ? ` rowspan="${sp[0]}" colspan="${sp[1]}"` : ''}>${esc(text)}</td>`;
      }
      html += '</tr>';
    }
    html += '</tbody></table>';
    if (lastR < v.e.r || lastC < v.e.c) html += `<p class="more">Se enseñan ${lastR - v.s.r + 1} filas y ${lastC - v.s.c + 1} columnas de ${r.e.r - r.s.r + 1} × ${r.e.c - r.s.c + 1}: ábrelo para ver el resto.</p>`;
    return `${head(st?.grid)}${html}</div>`;
  })());
  const off = wb.SheetNames.length - shown.length;
  const tabs = shown.length > 1 || off ? `<nav class="tabs">${shown.map((i, k) => `<button data-s="${i}"${k ? '' : ' class="on"'}>${esc(wb.SheetNames[i])}</button>`).join('')}${off ? `<span class="hid">${off === 1 ? '1 hoja oculta' : `${off} hojas ocultas`}</span>` : ''}</nav>` : '';
  const script = `${editable ? editScript(ed) : ''}
const EDIT = ${editable};
const fx = document.querySelector('.fx'), addr = fx.querySelector('.addr'), val = fx.querySelector('.val'), fxi = fx.querySelector('.fxi');
const grid = document.querySelector('.grid');
val.readOnly = !EDIT;
let cur = null, editing = null;
const edits = {};
const colN = (s) => [...s].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
const colS = (n) => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const parse = (a) => { const m = /^([A-Z]+)(\\d+)$/.exec(a); return { c: colN(m[1]), r: +m[2] }; };
const cellAt = (sh, c, r) => sh.querySelector('td[data-a="' + colS(c) + r + '"]');
const NUM = /^[-+]?(\\d+([.,]\\d*)?|[.,]\\d+)(e[-+]?\\d+)?%?$/i;
function showRaw(v) { val.value = v; val.title = v; fxi.hidden = !v.startsWith('='); }
function pick(td) {
  if (editing) commit();
  if (cur) cur.classList.remove('cur');
  cur = td;
  td.classList.add('cur');
  addr.textContent = td.dataset.a;
  showRaw(td.dataset.v || '');
}
// Más filas o columnas al escribir o moverse más allá del final (para editar se empieza en A1)
function grow(sh, c, r) {
  const table = sh.querySelector('table');
  if (!EDIT || !table || sh.querySelector('.more') || c > 16384 || r > 1048576) return;
  const head = table.tHead.rows[0], body = table.tBodies[0];
  const td = (a) => { const x = document.createElement('td'); x.dataset.a = a; return x; };
  let nc = head.cells.length - 1;
  while (nc < c) {
    nc++;
    const th = document.createElement('th');
    th.textContent = colS(nc);
    head.append(th);
    [...body.rows].forEach((tr, i) => tr.append(td(colS(nc) + (i + 1))));
  }
  while (body.rows.length < r) {
    const n = body.rows.length + 1;
    const tr = body.insertRow();
    const rn = document.createElement('td');
    rn.className = 'rn';
    rn.textContent = n;
    tr.append(rn);
    for (let x = 1; x <= nc; x++) tr.append(td(colS(x) + n));
  }
}
function move(dr, dc) {
  if (!cur) return;
  const sh = cur.closest('.sheet');
  let { c, r } = parse(cur.dataset.a);
  // Saltando las celdas tapadas por una combinada y las filas y columnas ocultas
  for (let i = 0; i < 5000; i++) {
    c += dc; r += dr;
    if (c < 1 || r < 1) return;
    let td = cellAt(sh, c, r);
    if (!td) { grow(sh, c, r); td = cellAt(sh, c, r); if (!td && i > 300) return; }
    if (td && !td.hidden && !td.parentNode.hidden) { pick(td); td.scrollIntoView({ block: 'nearest', inline: 'nearest' }); return; }
  }
}
function startEdit(text) {
  if (!EDIT || !cur) return;
  if (editing) commit();
  editing = cur;
  cur.dataset.shown = cur.textContent;
  const inp = document.createElement('input');
  inp.className = 'cell-in';
  inp.spellcheck = false;
  inp.value = text;
  cur.textContent = '';
  cur.append(inp);
  cur.classList.add('editing');
  inp.focus();
  inp.setSelectionRange(text.length, text.length);
  inp.addEventListener('input', () => showRaw(inp.value));
  showRaw(text);
}
// Una fecha escrita en una celda de fecha: se guarda como tal (el número de día de Excel), no como texto
function toSave(td, raw) {
  const m = td.dataset.d !== undefined && /^(\\d{1,2})[/-](\\d{1,2})[/-](\\d{4}|\\d{2})(?: +(\\d{1,2}):(\\d{2})(?::(\\d{2}))?)?$/.exec(raw.trim());
  if (!m) return raw;
  const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
  const t = Date.UTC(y, m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  return new Date(t).getUTCMonth() === m[2] - 1 ? String((t - Date.UTC(1899, 11, 30)) / 864e5) : raw;
}
function setCell(td, raw) {
  if (raw) td.dataset.v = raw; else delete td.dataset.v;
  td.textContent = raw;
  td.classList.toggle('n', NUM.test(raw.trim()));
  td.classList.toggle('pend', raw.startsWith('=') && raw.length > 1);
  td.title = td.classList.contains('pend') ? 'Se calcula al guardar' : '';
  (edits[td.closest('.sheet').dataset.name] ||= {})[td.dataset.a] = toSave(td, raw);
  setDirty(true);
  if (td === cur) showRaw(raw);
}
function commit(raw) {
  const td = editing;
  if (!td) return;
  const inp = td.querySelector('.cell-in');
  raw = raw ?? (inp ? inp.value : val.value);
  editing = null;
  td.classList.remove('editing');
  inp?.remove();
  if (raw === (td.dataset.v || '')) td.textContent = td.dataset.shown ?? '';
  else setCell(td, raw);
}
function cancel() {
  const td = editing;
  if (!td) return;
  editing = null;
  td.classList.remove('editing');
  td.textContent = td.dataset.shown ?? '';
  showRaw(td.dataset.v || '');
}
// La barra de fórmulas también edita la celda elegida
val.addEventListener('focus', () => { if (EDIT && cur && !editing) { editing = cur; cur.dataset.shown = cur.textContent; } });
val.addEventListener('input', () => { fxi.hidden = !val.value.startsWith('='); });
val.addEventListener('blur', () => { if (editing && !editing.querySelector('.cell-in')) commit(); });
document.addEventListener('click', (e) => {
  const td = e.target.closest('td[data-a]');
  if (td && td !== editing) pick(td);
  const b = e.target.closest('.tabs button');
  if (!b) return;
  if (editing) commit();
  document.querySelectorAll('.tabs button, .sheet').forEach((x) => x.classList.toggle('on', x.dataset.s === b.dataset.s));
  try { sessionStorage.setItem('hoja', b.dataset.s); } catch {}
});
document.addEventListener('dblclick', (e) => { const td = e.target.closest('td[data-a]'); if (td && td === cur && !editing) startEdit(td.dataset.v || ''); });
document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.defaultPrevented) return;
  if (editing && (e.target === val || e.target.classList?.contains('cell-in'))) {
    if (e.key === 'Enter') { e.preventDefault(); commit(); val.blur(); move(e.shiftKey ? -1 : 1, 0); }
    else if (e.key === 'Tab') { e.preventDefault(); commit(); val.blur(); move(0, e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); cancel(); val.blur(); }
    else if (e.target !== val && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); commit(); move(e.key === 'ArrowUp' ? -1 : 1, 0); }
    return;
  }
  if (!cur || e.target === val) return;
  const k = e.key;
  if (/^Arrow/.test(k)) { e.preventDefault(); move(k === 'ArrowUp' ? -1 : k === 'ArrowDown' ? 1 : 0, k === 'ArrowLeft' ? -1 : k === 'ArrowRight' ? 1 : 0); return; }
  if (k === 'Enter') { e.preventDefault(); move(e.shiftKey ? -1 : 1, 0); return; }
  if (k === 'Tab') { e.preventDefault(); move(0, e.shiftKey ? -1 : 1); return; }
  if (!EDIT || e.ctrlKey || e.metaKey || e.altKey) return;
  if (k === 'F2') { e.preventDefault(); startEdit(cur.dataset.v || ''); }
  else if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); if (cur.dataset.v) setCell(cur, ''); }
  else if (k.length === 1) { e.preventDefault(); startEdit(k); }
});
// Copiar la celda; pegar un bloque (filas y columnas separadas por saltos y tabuladores, como desde Excel)
document.addEventListener('copy', (e) => {
  if (editing || !cur || e.target === val) return;
  e.preventDefault();
  e.clipboardData.setData('text/plain', cur.textContent);
});
document.addEventListener('paste', (e) => {
  if (!EDIT || editing || !cur || e.target === val) return;
  e.preventDefault();
  const rows = (e.clipboardData.getData('text/plain') || '').replace(/\\r?\\n$/, '').split(/\\r?\\n/).slice(0, 2000).map((l) => l.split('\\t').slice(0, 200));
  const sh = cur.closest('.sheet');
  const { c, r } = parse(cur.dataset.a);
  rows.forEach((cells, y) => cells.forEach((v, x) => {
    let td = cellAt(sh, c + x, r + y);
    if (!td) { grow(sh, c + x, r + y); td = cellAt(sh, c + x, r + y); }
    if (td) setCell(td, v);
  }));
});
if (EDIT) {
  fmt.collect = () => (Object.keys(edits).length ? { type: 'application/json', body: JSON.stringify({ hojas: edits }) } : null);
  // Se vuelve a pintar con los resultados recalculados, en el mismo sitio
  fmt.saved = () => {
    try { sessionStorage.setItem('celda', JSON.stringify({ a: cur?.dataset.a, x: grid.scrollLeft, y: grid.scrollTop })); } catch {}
    location.reload();
  };
}
try {
  const s = sessionStorage.getItem('hoja');
  const b = s && document.querySelector('.tabs button[data-s="' + s + '"]');
  if (b) b.click();
  const p = JSON.parse(sessionStorage.getItem('celda') || 'null');
  sessionStorage.removeItem('celda');
  if (p) {
    grid.scrollLeft = p.x; grid.scrollTop = p.y;
    const td = p.a && document.querySelector('.sheet.on td[data-a="' + p.a + '"]');
    if (td) pick(td);
  }
} catch {}`;
  return page(path.basename(file), `<div class="fx"><span class="addr">—</span><i class="fxi" hidden>fx</i><input class="val" spellcheck="false" aria-label="Contenido de la celda"></div><div class="grid">${sheets.join('')}</div>${tabs}`, { css: SHEET_CSS + (styles ? STYLED_CSS + styles.css() : ''), script, nonce: nonceOf(), edit: editable });
}

// PowerPoint: cada diapositiva con su título, su texto, sus tablas y sus imágenes (sin el diseño), en el
// orden de la presentación y sin las ocultas
const attrOf = (tag, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
const relsOf = (xml) => new Map([...xml.matchAll(/<Relationship\b[^>]*>/g)].map((m) => [attrOf(m[0], 'Id'), decodeXml(attrOf(m[0], 'Target') || '')]));
// Lo que hay en una diapositiva: { title, parts: [{ text, level } | { table }] }
export function slideParts(xml) {
  xml = xml.replace(/<mc:Fallback>[\s\S]*?<\/mc:Fallback>/g, '');
  const paras = (x) => [...x.matchAll(/<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/g)].map((m) => ({
    text: [...m[1].matchAll(/<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>|<a:br\b/g)].map((t) => (t[1] === undefined ? '\n' : decodeXml(t[1]))).join(''),
    level: +(attrOf(/<a:pPr\b[^>]*>/.exec(m[1])?.[0] || '', 'lvl') || 0),
  })).filter((p) => p.text.trim());
  let title = '';
  const parts = [];
  for (const m of xml.matchAll(/<p:sp(?:\s[^>]*)?>[\s\S]*?<\/p:sp>|<a:tbl(?:\s[^>]*)?>[\s\S]*?<\/a:tbl>/g)) {
    if (m[0].startsWith('<a:tbl')) {
      parts.push({ table: [...m[0].matchAll(/<a:tr(?:\s[^>]*)?>([\s\S]*?)<\/a:tr>/g)].map((r) => [...r[1].matchAll(/<a:tc(?:\s[^>]*)?>([\s\S]*?)<\/a:tc>/g)].map((c) => paras(c[1]).map((p) => p.text).join('\n'))) });
      continue;
    }
    const ph = /<p:ph\b[^>]*>/.exec(m[0])?.[0] || '';
    const type = attrOf(ph, 'type') || '';
    if (/^(sldNum|dt|ftr)$/.test(type)) continue;
    const ps = paras(m[0]);
    if (/^(title|ctrTitle)$/.test(type) && !title) title = ps.map((p) => p.text).join('\n');
    else parts.push(...ps);
  }
  return { title, parts };
}
async function pptxPage(file) {
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const read = async (n) => (zip.file(n) ? zip.file(n).async('string') : '');
  const main = await read('ppt/presentation.xml');
  const rels = relsOf(await read('ppt/_rels/presentation.xml.rels'));
  let names = [...main.matchAll(/<p:sldId\b[^>]*>/g)].map((m) => rels.get(attrOf(m[0], 'r:id'))).filter(Boolean)
    .map((t) => (t.startsWith('/') ? t.slice(1) : path.posix.join('ppt', t))).filter((n) => zip.file(n));
  if (!names.length) names = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
  const size = /<p:sldSz\b[^>]*>/.exec(main)?.[0] || '';
  const ratio = +attrOf(size, 'cx') / +attrOf(size, 'cy');
  const slides = [];
  let off = 0;
  for (const [i, n] of names.entries()) {
    const xml = await read(n);
    if (/<p:sld\b[^>]*\sshow="(0|false)"/.test(xml)) { off++; continue; }
    const { title, parts } = slideParts(xml);
    // Sus imágenes, en el orden en que aparecen
    const media = relsOf(await read(`${path.posix.dirname(n)}/_rels/${path.posix.basename(n)}.rels`));
    const imgs = [];
    for (const id of new Set([...xml.matchAll(/\br:embed="([^"]+)"/g)].map((m) => m[1]))) {
      const t = media.get(id) || '';
      const f = zip.file(t.startsWith('/') ? t.slice(1) : path.posix.join(path.posix.dirname(n), t));
      const mime = MIME[extOf(t)];
      if (f && /^image\//.test(mime || '') && imgs.length < 6) imgs.push(`data:${mime};base64,${await f.async('base64')}`);
    }
    const body = parts.map((p) => (p.table
      ? `<table>${p.table.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</table>`
      : `<p${p.level ? ` style="margin-left:${p.level * 1.4}em"` : ''}>${esc(p.text)}</p>`)).join('');
    slides.push(`<section class="slide"${ratio > 0.3 && ratio < 4 ? ` style="aspect-ratio:${ratio.toFixed(4)}"` : ''}>${title ? `<h2>${esc(title)}</h2>` : ''}${body}${imgs.map((s) => `<img src="${s}" alt="">`).join('')}<span class="num">${i + 1}</span></section>`);
  }
  const more = off ? `<p class="note">${off === 1 ? 'Hay 1 diapositiva oculta' : `Hay ${off} diapositivas ocultas`} que no se enseña${off === 1 ? '' : 'n'}.</p>` : '';
  return page(path.basename(file), slides.length ? `<div class="slides">${slides.join('')}${more}</div>` : more || '<p class="note">La presentación no tiene diapositivas.</p>', { css: SLIDES_CSS });
}

// PDF con pdf.js: se ve como en el visor de Firefox y se puede escribir texto, dibujar, resaltar y
// rellenar formularios; al guardar, pdf.js escribe los cambios en el PDF (una actualización al final)
const PDF_BASE_CSS = `
:root { color-scheme: light; --bg: #e9e8e3; --paper: #fff; --text: #1f1e1b; --muted: #74726a; --line: #dddbd2; --head: #f6f5f1; --sel: #d97757; }
html, body { margin: 0; height: 100%; overflow: hidden; background: var(--bg); color: var(--text); font: 13px/1.4 "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif; }
.note { margin: 40px auto; max-width: 520px; text-align: center; color: var(--muted); }
`;
const PDF_CSS = `
.pbar { position: absolute; inset: 0 0 auto 0; height: 42px; display: flex; align-items: center; gap: 10px; padding: 0 10px; background: var(--head); border-bottom: 1px solid var(--line); z-index: 10; overflow-x: auto; }
.pbar .grp { display: flex; gap: 2px; padding: 2px; background: var(--paper); border: 1px solid var(--line); border-radius: 8px; flex: none; }
.pbar button { display: flex; align-items: center; gap: 6px; font: inherit; border: 0; background: none; padding: 4px 10px; border-radius: 6px; cursor: pointer; color: var(--text); white-space: nowrap; }
.pbar button:hover { background: var(--head); }
.pbar button.on { background: #f6e4db; color: #a64b2a; }
.pbar button svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.pbar .zoom { min-width: 46px; text-align: center; font-variant-numeric: tabular-nums; color: var(--muted); align-self: center; }
.pbar .info { margin-left: auto; color: var(--muted); white-space: nowrap; }
.pbar { scrollbar-width: none; }
@media (max-width: 620px) { .pbar .tools span, .pbar .info { display: none; } .pbar button { padding: 4px 8px; } }
#vc { position: absolute; inset: 42px 0 0 0; overflow: auto; }
.pdfViewer { padding: 8px 0 40px; }
.pdfViewer .page { box-shadow: 0 1px 3px rgba(0,0,0,.1), 0 6px 20px rgba(0,0,0,.06); }
`;
const PDF_ICONS = {
  0: '<svg viewBox="0 0 20 20"><path d="M5 3l10 6-4.5 1.2L13 15.5l-2 1-2.5-5.3L5 14z"/></svg>',
  3: '<svg viewBox="0 0 20 20"><path d="M4 5V3.5h12V5M10 3.5v13M7.5 16.5h5"/></svg>',
  15: '<svg viewBox="0 0 20 20"><path d="M3 15c2-4 4-9 6-9s0 8 2 8 3-5 6-6"/></svg>',
  9: '<svg viewBox="0 0 20 20"><path d="M3 17h14M6 13l7-7 2.5 2.5-7 7H6z"/></svg>',
};
async function pdfPage(file, ed, base) {
  const tools = [[0, 'Seleccionar'], [3, 'Texto'], [15, 'Dibujar'], [9, 'Resaltar']];
  const body = `<div class="pbar">
<div class="grp tools">${tools.map(([m, t], i) => `<button type="button" data-m="${m}"${i ? '' : ' class="on"'} title="${t}">${PDF_ICONS[m]}<span>${t}</span></button>`).join('')}</div>
<div class="grp"><button type="button" data-z="-" title="Alejar">−</button><span class="zoom"></span><button type="button" data-z="+" title="Acercar">+</button></div>
<span class="info"></span></div>
<div id="vc"><div id="viewer" class="pdfViewer"></div></div>`;
  const script = `${editScript(ed)}
const B = ${JSON.stringify(base)};
const vc = document.getElementById('vc');
const info = document.querySelector('.pbar .info');
const zoom = document.querySelector('.pbar .zoom');
const POS = 'pdf:' + location.pathname;
let doc = null, viewer = null, lib = null;
try {
  lib = await import(B + 'build/pdf.mjs');
  const { PDFViewer, EventBus, PDFLinkService } = await import(B + 'web/pdf_viewer.mjs');
  lib.GlobalWorkerOptions.workerSrc = B + 'build/pdf.worker.mjs';
  const eventBus = new EventBus();
  const linkService = new PDFLinkService({ eventBus });
  viewer = new PDFViewer({ container: vc, viewer: document.getElementById('viewer'), eventBus, linkService, annotationMode: lib.AnnotationMode.ENABLE_FORMS, annotationEditorMode: lib.AnnotationEditorType.NONE });
  linkService.setViewer(viewer);
  doc = await lib.getDocument({ url: location.pathname, cMapUrl: B + 'cmaps/', cMapPacked: true, standardFontDataUrl: B + 'standard_fonts/', wasmUrl: B + 'wasm/', iccUrl: B + 'iccs/', isEvalSupported: false, enableXfa: false }).promise;
  viewer.setDocument(doc);
  linkService.setDocument(doc);
  info.textContent = doc.numPages === 1 ? '1 página' : doc.numPages + ' páginas';
  eventBus.on('pagesinit', () => {
    let p = null;
    try { p = JSON.parse(sessionStorage.getItem(POS) || 'null'); } catch {}
    viewer.currentScaleValue = p?.s || 'page-width';
    if (p) { vc.scrollTop = p.y; vc.scrollLeft = p.x; }
    // Sin permiso para cambiarlo (PDF protegido): solo se ve. El editor existe ya en este punto
    if (viewer.annotationEditorMode === lib.AnnotationEditorType.DISABLE) document.querySelector('.tools').hidden = true;
  });
  eventBus.on('scalechanging', ({ scale }) => { zoom.textContent = Math.round(scale * 100) + ' %'; });
  eventBus.on('annotationeditormodechanged', ({ mode }) => {
    document.querySelectorAll('.tools button').forEach((b) => b.classList.toggle('on', +b.dataset.m === (mode > 0 ? mode : 0)));
  });
  doc.annotationStorage.onSetModified = () => setDirty(true);
  addEventListener('pagehide', () => { try { sessionStorage.setItem(POS, JSON.stringify({ s: viewer.currentScaleValue, x: vc.scrollLeft, y: vc.scrollTop })); } catch {} });
} catch (e) {
  document.getElementById('viewer').innerHTML = '<p class="note"></p>';
  document.querySelector('#viewer .note').textContent = 'No se ha podido abrir el PDF: ' + (e?.message || e);
}
document.querySelector('.pbar').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || !viewer) return;
  if (b.dataset.z) { if (b.dataset.z === '+') viewer.increaseScale(); else viewer.decreaseScale(); return; }
  try { viewer.annotationEditorMode = { mode: +b.dataset.m }; } catch { document.querySelector('.tools').hidden = true; }
});
// Ctrl++/-/0 y Ctrl + rueda: los recoge la app (main.mjs) y llama aquí
window.__zoom = (step) => {
  if (!viewer) return;
  if (step > 0) viewer.increaseScale(); else if (step < 0) viewer.decreaseScale(); else viewer.currentScaleValue = 'page-width';
};
fmt.collect = async () => ({ type: 'application/pdf', body: await doc.saveDocument() });
fmt.saved = () => doc.annotationStorage.resetModified();`;
  return page(path.basename(file), body, { css: PDF_CSS, script, nonce: nonceOf(), pdf: true, edit: true, head: `<link rel="stylesheet" href="${base}web/pdf_viewer.css">` });
}

async function convert(file, ed, at) {
  const ext = extOf(file);
  if (ext === 'docx') return docxPage(file, ed);
  if (ext === 'md' || ext === 'markdown') return markdownPage(file, at);
  if (ext === 'pptx') return pptxPage(file);
  return sheetPage(file, ed);
}
// Los cambios de la vista, dentro del archivo
async function patched(file, data) {
  const ext = extOf(file);
  const buf = fs.readFileSync(file);
  if (ext === 'docx') return patchDocx(buf, data.parrafos || []);
  if (ext === 'xlsx' || ext === 'xlsm') return patchXlsx(buf, data.hojas || {});
  const { text, enc, bom } = decodeText(buf);
  const cells = Object.values(data.hojas || {})[0] || {};
  return encodeText(patchCsv(text, cells, ext === 'tsv' ? '\t' : sniffCsv(text)), enc, bom);
}

// Word, Excel y PowerPoint son ZIP, y su índice va al final: sin él, otro programa lo está escribiendo todavía
// (o está dañado). true también con lo que no es un ZIP: ya dirá el conversor qué le pasa
const ZIPPED = new Set(['docx', 'xlsx', 'xlsm', 'ods', 'pptx']);
async function isWhole(file) {
  let fh;
  try {
    fh = await fs.promises.open(file, 'r');
    const { size } = await fh.stat();
    if (!size) return false;
    const headLen = Math.min(size, 4);
    const head = Buffer.alloc(headLen);
    await fh.read(head, 0, headLen, 0);
    if (head.toString('latin1') !== 'PK\x03\x04'.slice(0, headLen)) return head.some((b) => b) || size < 4; // a ceros: reservado y sin escribir
    const tail = Buffer.alloc(Math.min(size, 65557)); // el índice y su comentario, como mucho
    await fh.read(tail, 0, tail.length, size - tail.length);
    for (let i = tail.lastIndexOf('PK\x05\x06', undefined, 'latin1'); i >= 0; i = i ? tail.lastIndexOf('PK\x05\x06', i - 1, 'latin1') : -1) {
      if (i + 22 <= tail.length && i + 22 + tail.readUInt16LE(i + 20) <= tail.length) return true;
    }
    return false;
  } catch { return false; } finally { await fh?.close().catch(() => {}); }
}
const stamp = (file) => fs.promises.stat(file).then((s) => `${s.mtimeMs}:${s.size}`, () => '');
// Espera a que esté entero. false: sigue escribiéndose; true: entero, o parado a medias (dañado)
async function settled(file, stopped, { quiet = 2000, max = 20000 } = {}) {
  const start = Date.now();
  let last = null;
  let since = start;
  while (!stopped() && !(await isWhole(file))) {
    const now = await stamp(file);
    if (now !== last) { last = now; since = Date.now(); }
    if (Date.now() - since >= quiet) return true;
    if (Date.now() - start >= max) return false;
    await new Promise((r) => setTimeout(r, 120));
  }
  return true;
}

// El hilo: se abre al hacer falta, atiende varias cosas a la vez y se cierra tras un rato sin uso
const JOBS = { convert, patched };
if (!isMainThread && workerData?.docview) {
  parentPort.on('message', async ({ id, job, args }) => {
    try { parentPort.postMessage({ id, out: await JOBS[job](...args) }); }
    catch (e) { parentPort.postMessage({ id, error: { message: e?.message || String(e), code: e?.code } }); }
  });
}
const JOB_LIMIT = 90000;
const WORKER_IDLE = 60000;
let worker = null;
let jobSeq = 0;
const jobs = new Map(); // id -> { resolve, reject, timer }
let idleTimer = null;
function dropWorker(err) {
  const w = worker;
  worker = null;
  clearTimeout(idleTimer);
  for (const j of jobs.values()) { clearTimeout(j.timer); j.reject(err); }
  jobs.clear();
  w?.removeAllListeners();
  w?.on('error', () => {});
  w?.terminate();
}
function inWorker(job, ...args) {
  if (!worker) {
    const w = worker = new Worker(new URL(import.meta.url), { workerData: { docview: true } });
    w.on('message', ({ id, out, error }) => {
      const j = jobs.get(id);
      if (!j) return;
      jobs.delete(id);
      clearTimeout(j.timer);
      if (!jobs.size) { w.unref(); clearTimeout(idleTimer); idleTimer = setTimeout(() => { if (!jobs.size) dropWorker(); }, WORKER_IDLE); idleTimer.unref?.(); }
      if (error) j.reject(Object.assign(new Error(error.message), { code: error.code }));
      else j.resolve(out);
    });
    w.on('error', (e) => { if (worker === w) dropWorker(e); });
    w.on('exit', () => { if (worker === w) dropWorker(new Error('La conversión se ha interrumpido')); });
  }
  clearTimeout(idleTimer);
  worker.ref();
  return new Promise((resolve, reject) => {
    const id = ++jobSeq;
    const timer = setTimeout(() => dropWorker(new Error('Ha tardado demasiado: es muy grande para verlo aquí')), JOB_LIMIT);
    jobs.set(id, { resolve, reject, timer });
    worker.postMessage({ id, job, args });
  });
}

// Lo que pdf.js necesita de su paquete (nada más de node_modules)
const PDFJS_DIRS = new Set(['build', 'web', 'cmaps', 'standard_fonts', 'wasm', 'iccs']);
const PDFJS_MIME = { mjs: 'text/javascript', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png', gif: 'image/gif', bcmap: 'application/octet-stream', pfb: 'application/octet-stream', ttf: 'font/ttf', wasm: 'application/wasm', icc: 'application/octet-stream', json: 'application/json' };
const MAX_SAVE = 300 * 1024 * 1024;
const BUSY = '¿Está abierto en otra aplicación (Word, Excel…)? Ciérralo y vuelve a guardar.';
const MAX_TEXT = 5 * 1024 * 1024;
// Documentos que nunca se editan como texto (son zip o binarios aunque empiecen como texto)
const DOC_BINARY = new Set(['docx', 'xlsx', 'xlsm', 'xls', 'ods', 'pptx', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', ...VIDEO, ...AUDIO, 'zip', 'exe', 'dll']);
// Binario: un byte nulo al principio (UTF-16 también lo tiene: tampoco se edita aquí)
const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

// Archivos de una carpeta, para buscarlos desde el panel (rutas relativas con /). Con git, los suyos
// (respeta .gitignore); si no, recorriéndola sin ocultos ni node_modules, con límite de número y de tiempo
export async function listFiles(root, max = 20000) {
  const { execFile } = await import('node:child_process');
  const git = await new Promise((resolve) => {
    execFile('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 5000, windowsHide: true },
      (err, out) => resolve(err ? null : out.split('\0').filter(Boolean)));
  });
  if (git) return { files: git.slice(0, max), more: git.length > max };
  const files = [];
  const until = Date.now() + 3000;
  const walk = async (dir, rel, depth) => {
    if (files.length >= max || Date.now() > until || depth > 12) return;
    let items;
    try { items = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (files.length >= max) return;
      const name = it.name;
      if (name.startsWith('.') || name === 'node_modules' || name === '__pycache__' || (!rel && /^(appdata|library)$/i.test(name) && same(root, HOME))) continue;
      const r = rel ? `${rel}/${name}` : name;
      if (it.isDirectory()) await walk(path.join(dir, name), r, depth + 1);
      else if (it.isFile()) files.push(r);
    }
  };
  await walk(root, '', 0);
  return { files, more: files.length >= max || Date.now() > until };
}

// Escritura atómica: un archivo temporal en la misma carpeta y se renombra encima (sin dejarlo a medias)
function writeAtomic(file, data) {
  const tmp = path.join(path.dirname(file), `.~${path.basename(file)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, data);
    if (!IS_WIN) try { fs.chmodSync(tmp, fs.statSync(file).mode); } catch {} // que un script siga siendo ejecutable
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

export function createDocView({ log = () => {} } = {}) {
  const token = crypto.randomBytes(16).toString('hex');
  const secret = crypto.randomBytes(32);
  const roots = new Map(); // id -> carpeta raíz
  const rootIds = new Map(); // carpeta -> id
  const ports = { raw: 0, edit: 0 };
  // Clave para guardar un archivo: solo la llevan las vistas que se le sirven
  const keyFor = (f) => crypto.createHmac('sha256', secret).update(IS_WIN ? f.toLowerCase() : f).digest('hex');
  const keyOk = (f, k) => {
    const a = Buffer.from(keyFor(f));
    const b = Buffer.from(String(k || ''));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let n = 0;
      req.on('data', (c) => {
        n += c.length;
        if (n > MAX_SAVE) { reject(new Error('Demasiado grande para guardarlo desde aquí')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  async function save(req, res, file) {
    const ext = extOf(file);
    if (!keyOk(file, req.headers['x-clave'])) return json(res, 403, { error: 'Sin permiso para guardar' });
    try {
      const body = await readBody(req);
      const st = fs.statSync(file);
      if (String(Math.floor(st.mtimeMs)) !== String(req.headers['x-version'])) return json(res, 409, { error: 'El archivo ha cambiado mientras lo editabas. Descarta para ver la versión nueva.' });
      let out;
      if (ext === 'pdf') {
        if (body.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('El PDF guardado no es válido');
        out = body;
      } else {
        out = Buffer.from(await inWorker('patched', file, JSON.parse(body.toString('utf8'))));
        // Mientras se preparaba, ¿lo ha cambiado otro?
        if (Math.floor(fs.statSync(file).mtimeMs) !== Math.floor(st.mtimeMs)) return json(res, 409, { error: 'El archivo ha cambiado mientras lo editabas. Descarta para ver la versión nueva.' });
      }
      writeAtomic(file, out);
      json(res, 200, { ok: true, ver: Math.floor(fs.statSync(file).mtimeMs) });
    } catch (e) {
      if (!/No encuentro|matricial|encabezado|no es válido|Demasiado/.test(e.message)) log(e);
      json(res, e.code === 'ENOENT' ? 404 : 500, { error: /^(EBUSY|EPERM|EACCES)$/.test(e.code) ? BUSY : e.message });
    }
  }

  // Un archivo de node_modules (pdf.js, Mermaid, KaTeX…)
  function serveLib(res, file, fail) {
    let st;
    try { st = fs.statSync(file); } catch { return fail(404, 'No'); }
    if (!st.isFile()) return fail(404, 'No');
    const ext = extOf(file);
    res.writeHead(200, { 'content-type': `${PDFJS_MIME[ext] || MIME[ext] || 'application/octet-stream'}${/^(m?js|css|json|svg)$/.test(ext) ? '; charset=utf-8' : ''}`, 'content-length': st.size, 'cache-control': 'max-age=3600' });
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }
  function servePdfjs(res, rel, fail) {
    const parts = rel.split('/');
    if (!PDFJS || !PDFJS_DIRS.has(parts[0]) || parts.some((p) => !p || p === '..' || p === '.')) return fail(404, 'No');
    serveLib(res, path.join(PDFJS, ...parts), fail);
  }

  // Un archivo, entero o el trozo que se pide (sin eso no se puede avanzar en un vídeo)
  function sendFile(req, res, file, st, headers) {
    const ext = extOf(file);
    headers = { ...headers, 'accept-ranges': 'bytes', 'content-type': `${MIME[ext] || 'application/octet-stream'}${/^(html?|css|js|mjs|json|txt|svg)$/.test(ext) ? '; charset=utf-8' : ''}` };
    let [start, end] = [0, st.size - 1];
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    const part = m && (m[1] || m[2]);
    if (part) {
      if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(end, +m[2]); } else start = Math.max(0, st.size - +m[2]);
      if (start > end) { res.writeHead(416, { ...headers, 'content-range': `bytes */${st.size}` }); return res.end(); }
      headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
    }
    res.writeHead(part ? 206 : 200, { ...headers, 'content-length': Math.max(0, end - start + 1) });
    if (req.method === 'HEAD' || !st.size) return res.end();
    const stream = fs.createReadStream(file, { start, end }).on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }

  // Páginas escritas en el chat: cada una en su origen, con localStorage propio y sin límite de tamaño
  const pages = new Map(); // id -> html
  const PAGE_HOST = /^a-([a-f0-9]{20})\.localhost(?::\d+)?$/i;
  async function pageUrl(key, html) {
    await ready;
    const id = crypto.createHmac('sha256', secret).update(`página:${key}`).digest('hex').slice(0, 20);
    pages.delete(id);
    pages.set(id, String(html));
    while (pages.size > 60) pages.delete(pages.keys().next().value);
    return `http://a-${id}.localhost:${ports.raw}/`;
  }

  // Una ruta desde la raíz (/css/x.css) en una página que no está en la raíz del servidor: se busca desde su
  // carpeta hacia arriba. Solo la pide así quien ya conoce la dirección con el token (Referer)
  function fromRoot(req, url) {
    let ref;
    try { ref = new URL(req.headers.referer || ''); } catch { return null; }
    const [, t, id, ...rest] = ref.pathname.split('/');
    const root = t === token && roots.get(id);
    if (!root) return null;
    let rel;
    let dir;
    try { rel = decodeURIComponent(url.pathname).replace(/^\/+/, ''); dir = path.dirname(path.resolve(root, decodeURIComponent(rest.join('/')))); } catch { return null; }
    for (; inside(root, dir); dir = path.dirname(dir)) {
      const f = path.resolve(dir, rel);
      if (inside(root, f) && fs.existsSync(f)) return `/${token}/${id}/${path.relative(root, f).split(path.sep).map(encodeURIComponent).join('/')}${url.search}`;
      if (same(dir, root)) break;
    }
    return null;
  }

  // Un documento que otro programa está guardando: no se contesta hasta que está entero, y mientras el panel
  // sigue enseñando la vista anterior. Si cambia a mitad de la conversión, se repite
  async function convertWhole(file, edOf, stopped) {
    for (let i = 0; ; i++) {
      const ok = await settled(file, stopped);
      if (stopped()) return '';
      if (!ok) return page('Guardándose', `<p class="note">${esc(path.basename(file))} se está guardando. Se verá aquí en cuanto termine.</p>`);
      const was = await stamp(file);
      try { return await inWorker('convert', file, edOf(await fs.promises.stat(file))); }
      catch (e) { if (i >= 3 || stopped() || await stamp(file) === was) throw e; }
    }
  }

  // edit: el origen de las vistas (convierte, guarda y sirve pdf.js); el otro, el archivo tal cual
  function serve(req, res, edit) {
    const fail = (code, text) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' }); res.end(text); };
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/');
    const own = !edit && PAGE_HOST.exec(req.headers.host || '');
    if (own) {
      const html = url.pathname === '/' ? pages.get(own[1].toLowerCase()) : undefined;
      if (html === undefined) return fail(404, 'No existe');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(html);
    }
    if (parts[1] !== token) {
      const to = !edit && fromRoot(req, url);
      if (!to) return fail(403, 'No');
      res.writeHead(307, { location: to, 'cache-control': 'no-store' });
      return res.end();
    }
    if (edit && parts[2] === '_pdfjs') return servePdfjs(res, parts.slice(3).join('/'), fail);
    if (!edit && parts[2] === '_lib') { const f = libFile(parts.slice(3).join('/')); return f ? serveLib(res, f, fail) : fail(404, 'No'); }
    if (!roots.has(parts[2])) return fail(403, 'No');
    const root = roots.get(parts[2]);
    let file;
    try { file = path.resolve(root, decodeURIComponent(parts.slice(3).join('/'))); } catch { return fail(400, 'Ruta no válida'); }
    if (!inside(root, file)) return fail(403, 'Fuera de la carpeta');
    // Un HTML o SVG con scripts puede pedir otros archivos de su raíz: nunca los ocultos (.ssh, .claude con
    // las credenciales, .env, .git…) ni, desde la carpeta personal, AppData
    const rel = path.relative(root, file).split(path.sep);
    if (rel.some((s) => s.startsWith('.')) || (same(root, HOME) && /^appdata$/i.test(rel[0]))) return fail(403, 'Archivo protegido');
    const ext = extOf(file);
    if (req.method === 'POST') {
      if (!edit || !url.searchParams.has('guardar') || !EDITABLE.has(ext)) return fail(405, 'No');
      save(req, res, file);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(405, 'No');
    let st;
    try { st = fs.statSync(file); } catch { return fail(404, 'No existe (¿se ha movido o borrado?)'); }
    const headers = { 'cache-control': 'no-store' };
    // Una carpeta: su index.html, como cualquier servidor
    if (st.isDirectory() && !edit) {
      if (!url.pathname.endsWith('/')) { res.writeHead(307, { ...headers, location: `${url.pathname}/${url.search}` }); return res.end(); }
      file = path.join(file, 'index.html');
      try { st = fs.statSync(file); } catch { return fail(404, 'No existe (¿se ha movido o borrado?)'); }
      return st.isFile() ? sendFile(req, res, file, st, headers) : fail(404, 'No es un archivo');
    }
    if (!st.isFile()) return fail(404, 'No es un archivo');
    const html = (p) => p.then((out) => {
      res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' });
      res.end(out);
    }, (err) => {
      log(err);
      res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' });
      res.end(page('Error', `<p class="note">No se ha podido leer ${esc(path.basename(file))}: ${esc(err.message)}<br>Si se está escribiendo ahora mismo, se volverá a intentar al terminar.</p>`));
    });
    if (edit && url.searchParams.has('ver')) {
      const edOf = (s) => (EDITABLE.has(ext) ? { key: keyFor(file), ver: Math.floor(s.mtimeMs) } : null);
      const ed = edOf(st);
      if (CONVERT.has(ext) && !RAW_VIEW.has(ext)) return html(ZIPPED.has(ext) ? convertWhole(file, edOf, () => res.destroyed) : inWorker('convert', file, ed));
      if (ext === 'pdf' && PDFJS) return html(pdfPage(file, ed, `/${token}/_pdfjs/`));
    }
    if (!edit && url.searchParams.has('ver') && RAW_VIEW.has(ext)) {
      return html(CONVERT.has(ext) ? inWorker('convert', file, null, { root, base: `/${token}/` }) : Promise.resolve(mediaPage(file)));
    }
    // El origen de las vistas no sirve nada que lleve scripts (HTML, SVG): leería la clave de al lado
    if (edit && !PLAIN.has(ext)) return fail(403, 'No');
    if (!edit) noteAsset(req.headers.referer, file);
    sendFile(req, res, file, st, headers);
  }
  const servers = { raw: http.createServer((q, s) => serve(q, s, false)), edit: http.createServer((q, s) => serve(q, s, true)) };
  const ready = Promise.all(Object.entries(servers).map(([k, srv]) => new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => { ports[k] = srv.address().port; resolve(); });
  })));

  // Dirección del archivo en el servidor. La raíz es la carpeta de trabajo si está dentro (así el HTML
  // encuentra ../css y compañía); si no, su propia carpeta
  async function urlFor(file, cwd) {
    await ready;
    const abs = path.resolve(file);
    // La carpeta personal o la raíz del disco, nunca como raíz si no hace falta (expondrían demasiado). Lo de
    // una carpeta oculta (.github), desde la suya: el servidor no pasa por ellas
    const base = cwd && path.resolve(cwd);
    const dots = base && path.relative(base, path.dirname(abs)).split(path.sep).some((p) => p.startsWith('.'));
    const root = base && inside(base, abs) && !dots && base !== path.parse(abs).root && !same(base, HOME) ? base : path.dirname(abs);
    const key = IS_WIN ? root.toLowerCase() : root;
    let id = rootIds.get(key);
    if (!id) {
      id = crypto.randomBytes(6).toString('hex');
      rootIds.set(key, id);
      roots.set(id, root);
    }
    const rel = path.relative(root, abs).split(path.sep).map(encodeURIComponent).join('/');
    const ext = extOf(abs);
    const raw = RAW_VIEW.has(ext);
    const view = raw || CONVERT.has(ext) || (ext === 'pdf' && PDFJS);
    return `http://127.0.0.1:${view && !raw ? ports.edit : ports.raw}/${token}/${id}/${rel}${view ? '?ver' : ''}`;
  }

  // Al revés: qué archivo es una dirección del servidor (enlaces de un documento a otro). any: también los de
  // fuera de la raíz (_ext), que solo escribe el conversor de Markdown
  function fileOf(href, any = false) {
    try {
      const u = new URL(href);
      if (u.hostname !== '127.0.0.1' || ![ports.raw, ports.edit].includes(+u.port)) return null;
      const [, t, id, ...rest] = u.pathname.split('/');
      if (t !== token) return null;
      const rel = decodeURIComponent(rest.join('/'));
      const file = id === '_ext' ? (any && path.isAbsolute(rel) ? path.resolve(rel) : null) : roots.has(id) ? path.resolve(roots.get(id), rel) : null;
      return file && (id === '_ext' || inside(roots.get(id), file)) ? { file, view: u.searchParams.has('ver'), hash: u.hash } : null;
    } catch { return null; }
  }
  // Las carpetas de las que tira cada HTML (../css, js/…): se apuntan al servirlas y se vigilan con él
  const usedDirs = new Map(); // HTML → sus carpetas
  const ownerOf = new Map(); // un CSS o JS suyo → el HTML (lo que pide un @import o un módulo)
  const watchers = new Map(); // HTML vigilado → cómo añadirle una carpeta
  const fileKeyOf = (f) => (process.platform === 'linux' ? f : f.toLowerCase());
  function noteAsset(referer, file) {
    const from = referer && fileOf(referer);
    if (!from) return;
    const doc = /^html?$/.test(extOf(from.file)) ? fileKeyOf(from.file) : ownerOf.get(fileKeyOf(from.file));
    if (!doc || fileKeyOf(file) === doc) return;
    if (/^(css|m?js)$/.test(extOf(file))) {
      ownerOf.set(fileKeyOf(file), doc);
      if (ownerOf.size > 500) ownerOf.delete(ownerOf.keys().next().value);
    }
    let dirs = usedDirs.get(doc);
    if (!dirs) {
      usedDirs.set(doc, dirs = new Set());
      if (usedDirs.size > 60) usedDirs.delete(usedDirs.keys().next().value);
    }
    const dir = path.dirname(file);
    if (dirs.has(dir) || dirs.size >= 12) return;
    dirs.add(dir);
    for (const add of watchers.get(doc) || []) add(dir);
  }
  // La versión de un archivo, para saber si la vista ya la tiene
  const version = async (file) => { try { return Math.floor((await fs.promises.stat(file)).mtimeMs); } catch { return null; } };

  // Vigilar un archivo (su carpeta: los programas suelen reemplazarlo en vez de escribir encima).
  // Para HTML, cualquier cambio de la carpeta y de las que usa (sus CSS, JS, imágenes). onChange(true) si lo han borrado
  function watch(file, onChange) {
    const abs = path.resolve(file);
    const dir = path.dirname(abs);
    // Windows y macOS no distinguen mayúsculas (y macOS guarda los acentos a su manera)
    const norm = (n) => { n = n.normalize('NFC'); return process.platform === 'linux' ? n : n.toLowerCase(); };
    const base = norm(path.basename(abs));
    const any = /^html?$/.test(extOf(abs));
    let timer = null;
    let since = 0;
    let gone = !fs.existsSync(abs);
    let w;
    const fire = (sure) => {
      since = 0;
      if (fs.existsSync(abs)) { gone = false; onChange(false); return; }
      if (gone) return;
      // Muchos programas lo borran y lo vuelven a crear al guardar: se espera un poco antes de avisar
      if (sure) { gone = true; onChange(true); } else timer = setTimeout(fire, 1200, true);
    };
    const bump = (_ev, name) => {
      if (!any && name && norm(name) !== base) return;
      const now = Date.now();
      since ||= now;
      clearTimeout(timer);
      // Al parar de cambiar; si no para (un registro que crece), cada segundo y medio
      timer = setTimeout(fire, Math.max(0, Math.min(350, since + 1500 - now)));
    };
    try {
      w = fs.watch(dir, bump);
      w.on('error', () => {});
    } catch (e) { if (e.code !== 'ENOENT') log(e); return () => {}; }
    const extra = new Map();
    const add = (d) => {
      if (same(d, dir) || extra.has(d)) return;
      try { const x = fs.watch(d, bump); x.on('error', () => {}); extra.set(d, x); } catch {}
    };
    const key = fileKeyOf(abs);
    if (any) {
      for (const d of usedDirs.get(key) || []) add(d);
      if (!watchers.has(key)) watchers.set(key, new Set());
      watchers.get(key).add(add);
    }
    return () => {
      clearTimeout(timer);
      const set = watchers.get(key);
      if (set?.delete(add) && !set.size) watchers.delete(key);
      for (const x of [w, ...extra.values()]) try { x.close(); } catch {}
    };
  }

  // Cualquier archivo de texto (código, Markdown, HTML, SVG, CSV…): el editor del panel lo edita. Lo que
  // no es UTF-8 se enseña, pero no se guarda (se estropearían sus acentos)
  async function readText(file) {
    try {
      const st = await fs.promises.stat(file);
      if (!st.isFile()) return { error: 'No es un archivo' };
      if (st.size > MAX_TEXT) return { error: 'Demasiado grande para abrirlo en el editor', big: true };
      const buf = await fs.promises.readFile(file);
      const utf16 = /^(fffe|feff)$/.test(buf.subarray(0, 2).toString('hex'));
      if (isBinary(buf) && !utf16) return { error: 'No es un archivo de texto', binary: true };
      try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), ver: Math.floor(st.mtimeMs) }; } catch {}
      return { text: decodeText(buf).text, ver: Math.floor(st.mtimeMs), readOnly: 'No está en UTF-8: solo se puede leer' };
    } catch (e) { return { error: e.code === 'ENOENT' ? 'No existe (¿se ha movido o borrado?)' : e.message, gone: e.code === 'ENOENT' }; }
  }
  // force: guardar aunque haya cambiado fuera (el usuario lo ha pedido)
  async function saveText(file, text, ver, force = false) {
    if (typeof text !== 'string' || DOC_BINARY.has(extOf(file))) return { error: 'No se edita como texto' };
    try {
      const st = await fs.promises.stat(file).catch((e) => { if (e.code === 'ENOENT' && force) return null; throw e; });
      if (st && !force) {
        if (Math.floor(st.mtimeMs) !== ver) return { error: 'Ha cambiado fuera de aquí mientras lo editabas.', changed: true };
      }
      const old = st ? await fs.promises.readFile(file) : Buffer.alloc(0);
      if (!force && isBinary(old)) return { error: 'No es un archivo de texto' };
      // Con la marca BOM si la tenía (Excel la necesita para los acentos de un CSV)
      const bom = old.subarray(0, 3).toString('hex') === 'efbbbf';
      writeAtomic(file, encodeText(text.replace(/^\ufeff/, ''), 'utf-8', bom));
      return { ok: true, ver: Math.floor(fs.statSync(file).mtimeMs) };
    } catch (e) {
      if (!/^(EBUSY|EPERM|EACCES|ENOENT)$/.test(e.code)) log(e);
      return { error: /^(EBUSY|EPERM|EACCES)$/.test(e.code) ? BUSY : e.code === 'ENOENT' ? 'Ya no existe (¿se ha movido o borrado?)' : e.message };
    }
  }

  return { urlFor, pageUrl, fileOf, version, watch, readText, saveText, close: () => { servers.raw.close(); servers.edit.close(); dropWorker(new Error('Cerrado')); } };
}
