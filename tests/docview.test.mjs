// Servidor de la vista previa (docview.mjs): node --test tests/
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';
import JSZip from 'jszip';
import { createDocView, slideParts } from '../docview.mjs';
import { decodeText, encodeText } from '../docedit.mjs';
import { frontMatter, slugger } from '../mdview.mjs';

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ca-docview-')));
const errors = [];
const view = createDocView({ log: (e) => errors.push(e.message) });
after(() => { view.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const put = (rel, data) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };
const get = async (rel, cwd = dir) => { const r = await fetch(await view.urlFor(path.join(dir, rel), cwd)); return { status: r.status, text: await r.text() }; };
// Guardar como lo hace la página: con la clave y la versión que lleva
async function save(file, hojas) {
  const url = await view.urlFor(file, dir);
  const ed = JSON.parse(/const ED = (\{.*?\});/.exec(await (await fetch(url)).text())[1]);
  const r = await fetch(url.replace('?ver', '?guardar'), { method: 'POST', headers: { 'x-clave': ed.key, 'x-version': String(ed.ver) }, body: JSON.stringify({ hojas }) });
  return { status: r.status, ...(await r.json()) };
}
const request = (url, headers) => new Promise((resolve, reject) => {
  const u = new URL(url);
  http.get({ host: '127.0.0.1', port: u.port, path: u.pathname + u.search, headers }, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: t })); }).on('error', reject);
});
const until = async (f, ms = 4000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('No ha llegado'); await new Promise((r) => setTimeout(r, 25)); } };
const cell = (html, a) => new RegExp(`<td data-a="${a}"[^>]*>([^<]*)<`).exec(html)?.[1];

test('CSV: se guarda con la codificación que tenía', async () => {
  const ansi = put('ansi.csv', Buffer.from('Año;Precio\r\nEspaña;5\r\n', 'latin1'));
  assert.match((await get('ansi.csv')).text, />España</);
  assert.equal((await save(ansi, { Sheet1: { B2: '6 €' } })).ok, true);
  assert.deepEqual(fs.readFileSync(ansi), Buffer.concat([Buffer.from('Año;Precio\r\nEspaña;6 ', 'latin1'), Buffer.from([0x80]), Buffer.from('\r\n')]));
  const bad = await save(ansi, { Sheet1: { B2: '漢' } });
  assert.equal(bad.status, 500);
  assert.match(bad.error, /Windows-1252/);
  const wide = put('utf16.csv', Buffer.from('﻿Año\tb\r\ná\t1\r\n', 'utf16le'));
  assert.equal((await save(wide, { Sheet1: { B2: '2' } })).ok, true);
  assert.equal(fs.readFileSync(wide).toString('utf16le'), '﻿Año\tb\r\ná\t2\r\n');
  const bom = put('bom.csv', '﻿a;ñ\n1;2\n');
  await save(bom, { Sheet1: { A2: '3' } });
  assert.equal(fs.readFileSync(bom, 'utf8'), '﻿a;ñ\n3;2\n');
  for (const [t, enc, b] of [['ñ€漢', 'utf-16be', true], ['año', 'utf-16le', false], ['ñ', 'utf-8', true]]) assert.deepEqual(decodeText(encodeText(t, enc, b)), { text: t, enc, bom: b });
});
test('CSV: el texto tal cual, y las fórmulas calculadas', async () => {
  put('t.csv', 'f;n;d\n2024-03-04;007;1,5\n2024-03-04 10:30;1.234,50;=C2*2\n');
  const { text } = await get('t.csv');
  assert.deepEqual(['A2', 'B2', 'C2', 'A3', 'B3', 'C3'].map((a) => cell(text, a)), ['2024-03-04', '007', '1,5', '2024-03-04 10:30', '1.234,50', '3']);
});
test('el editor de texto conserva la marca BOM', async () => {
  const f = put('nota.txt', '﻿hola');
  const r = await view.readText(f);
  assert.equal(r.text, 'hola');
  assert.equal((await view.saveText(f, 'adiós', r.ver)).ok, true);
  assert.equal(fs.readFileSync(f, 'utf8'), '﻿adiós');
  const g = put('sin.txt', 'hola');
  await view.saveText(g, 'x', (await view.readText(g)).ver);
  assert.equal(fs.readFileSync(g, 'utf8'), 'x');
});
test('Excel: fechas a la española, ocultas fuera y recalculado con su formato', async () => {
  const wb = XLSX.utils.book_new();
  const ws = { '!ref': 'A1:E3', A1: { t: 'n', v: 45355, z: 'm/d/yy' }, B1: { t: 'n', v: 45355.5, z: 'm/d/yy h:mm' }, C1: { t: 'n', v: 0.5, z: '0%' }, D1: { t: 'n', f: 'C1*1.5', z: '0%' }, E1: { t: 'e', v: 42 }, A2: { t: 's', v: 'oculta' }, A3: { t: 'n', f: '1/0' } };
  ws['!rows'] = [{}, { hidden: true }];
  ws['!cols'] = [{}, {}, { hidden: true }];
  XLSX.utils.book_append_sheet(wb, ws, 'Uno');
  XLSX.utils.book_append_sheet(wb, { '!ref': 'A1', A1: { t: 's', v: 'secreto' } }, 'Dos');
  wb.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }] };
  const f = put('h.xlsx', XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellStyles: true }));
  const { text } = await get('h.xlsx');
  assert.deepEqual(['A1', 'B1', 'D1', 'E1', 'A3'].map((a) => cell(text, a)), ['04/03/2024', '04/03/2024 12:00', '75%', '#N/D', '#¡DIV/0!']);
  assert.doesNotMatch(text, /secreto/);
  assert.match(text, /1 hoja oculta/);
  assert.match(text, /<tr hidden><td class="rn">2</);
  assert.match(text, /<td data-a="C1"[^>]* hidden/);
  assert.match(text, /<td data-a="A1"[^>]* data-d/);
  assert.equal((await save(f, { Uno: { A1: '45356' } })).ok, true);
  assert.equal(cell((await get('h.xlsx')).text, 'A1'), '05/03/2024');
});
test('PowerPoint: orden de la presentación, sin las ocultas, título y saltos de línea', async () => {
  const zip = new JSZip();
  const sp = (type, ...ps) => `<p:sp><p:nvPr>${type ? `<p:ph type="${type}"/>` : ''}</p:nvPr>${ps.map((p) => `<a:p><a:r><a:t>${p}</a:t></a:r></a:p>`).join('')}</p:sp>`;
  const slide = (body, extra = '') => `<p:sld xmlns:p="p"${extra}>${body}</p:sld>`;
  zip.file('ppt/presentation.xml', '<p:sldIdLst><p:sldId id="1" r:id="r3"/><p:sldId id="2" r:id="r1"/><p:sldId id="3" r:id="r2"/></p:sldIdLst><p:sldSz cx="4000" cy="3000"/>');
  zip.file('ppt/_rels/presentation.xml.rels', [1, 2, 3].map((i) => `<Relationship Id="r${i}" Target="slides/slide${i}.xml"/>`).join(''));
  zip.file('ppt/slides/slide1.xml', slide(sp('', 'Cuerpo') + sp('title', 'Segunda &#8212; dos') + sp('sldNum', '99')));
  zip.file('ppt/slides/slide2.xml', slide(sp('title', 'Escondida'), ' show="0"'));
  zip.file('ppt/slides/slide3.xml', slide('<p:sp><a:p><a:r><a:t>uno</a:t></a:r><a:br/><a:r><a:t>dos</a:t></a:r></a:p></p:sp>'));
  put('p.pptx', await zip.generateAsync({ type: 'nodebuffer' }));
  const { text } = await get('p.pptx');
  assert.ok(text.indexOf('uno\ndos') < text.indexOf('<h2>Segunda — dos</h2><p>Cuerpo</p>'));
  assert.doesNotMatch(text, /Escondida<|99/);
  assert.match(text, /aspect-ratio:1\.3333/);
  assert.deepEqual(slideParts('<p:sp><a:p><a:t>a</a:t></a:p></p:sp>'), { title: '', parts: [{ text: 'a', level: 0 }] });
});
test('Markdown: títulos con enlace, cabecera, código, fórmulas y documentos de al lado', async () => {
  const f = put('docs/leeme.md', '---\ntitulo: Prueba\n---\n# Uno y dos\n[ir](#uno-y-dos) [otro](otro.md#x) [fuera](../../nada.md)\n\n$a_1$\n\n```js\nconst a = 1\n```\n\n```mermaid\ngraph TD; A-->B\n```\n<script>alert(1)</script>\n');
  const url = await view.urlFor(f, dir);
  const html = await (await fetch(url)).text();
  assert.match(html, /<h1 id="uno-y-dos">/);
  assert.match(html, /<th>titulo<\/th><td>Prueba/);
  assert.match(html, /hljs-keyword/);
  assert.match(html, /class="katex"/);
  assert.doesNotMatch(html, /<script>alert/);
  for (const [, l] of html.matchAll(/(?:href|src)="([^"]*_lib[^"]*)"/g)) assert.equal((await fetch(new URL(l, url))).status, 200, l);
  assert.deepEqual(view.fileOf(new URL('otro.md#x', url).href), { file: path.join(dir, 'docs', 'otro.md'), view: false, hash: '#x' });
  const out = new URL(/href="([^"]*_ext[^"]*)"/.exec(html)[1], url).href;
  assert.equal(view.fileOf(out), null);
  assert.equal(view.fileOf(out, true).file, path.join(path.dirname(dir), 'nada.md'));
  const s = slugger();
  assert.deepEqual([s('Qué es (v2)?'), s('A'), s('A'), s('a-1')], ['qué-es-v2', 'a', 'a-1', 'a-1-1']);
  assert.deepEqual(frontMatter('---\nraya\n---\nx').rows, []);
});
test('lo oculto y lo de fuera no se sirve; un documento de una carpeta oculta, sí', async () => {
  put('.env', 'CLAVE');
  put('.github/LEEME.md', '# Hola');
  put('web/index.html', '<h1>Web</h1>');
  const base = (await view.urlFor(put('a.txt', 'a'), dir)).replace(/a\.txt$/, '');
  assert.equal((await fetch(`${base}.env`)).status, 403);
  assert.equal((await fetch(`${base}..%2f..%2fx`)).status, 403);
  assert.equal((await fetch(base.replace(/\/[a-f0-9]{32}\//, `/${'0'.repeat(32)}/`))).status, 403);
  assert.match((await get('.github/LEEME.md')).text, /Hola<\/h1>/);
  assert.equal(await (await fetch(`${base}web`)).text(), '<h1>Web</h1>');
});
test('rutas desde la raíz (/css/x.css) y trozos de un archivo (Range)', async () => {
  const page = await view.urlFor(put('sitio/sub/index.html', 'x'), dir);
  put('sitio/css/x.css', 'body{}');
  const at = new URL(page).origin;
  assert.equal(await (await fetch(`${at}/css/x.css`)).status, 403);
  const r = await request(`${at}/css/x.css`, { referer: page });
  assert.equal(r.status, 307);
  assert.equal((await request(at + r.headers.location, {})).text, 'body{}');
  assert.equal((await request(`${at}/nada.css`, { referer: page })).status, 403);
  const v = (await view.urlFor(put('v.mp4', '0123456789'), dir));
  assert.match(await (await fetch(v)).text(), /<video controls/);
  const file = v.replace('?ver', '');
  for (const [range, status, text] of [['bytes=2-4', 206, '234'], ['bytes=-3', 206, '789'], ['bytes=8-', 206, '89'], ['bytes=50-', 416, '']]) {
    const x = await request(file, { range });
    assert.deepEqual([x.status, x.text], [status, text], range);
  }
});
test('las páginas del chat, cada una en su origen y sin nada más a mano', async () => {
  const big = `<p>${'x'.repeat(3e6)}</p>`;
  const url = new URL(await view.pageUrl('k1', big));
  const other = new URL(await view.pageUrl('k2', 'dos'));
  assert.notEqual(url.host, other.host);
  assert.equal((await request(url.href, { host: url.host })).text.length, big.length);
  assert.equal(new URL(await view.pageUrl('k1', 'nuevo')).host, url.host);
  assert.equal((await request(url.href, { host: url.host })).text, 'nuevo');
  const file = new URL(await view.urlFor(path.join(dir, 'a.txt'), dir));
  assert.equal((await request(`http://127.0.0.1:${url.port}${file.pathname}`, { host: url.host })).status, 404);
});
test('vigilar: cambios seguidos, mayúsculas, borrado y vuelta', async () => {
  const f = put('w/Dato.txt', '0');
  const seen = [];
  const stop = view.watch(IS_LINUX ? f : path.join(dir, 'w', 'DATO.TXT'), (gone) => seen.push(gone));
  try {
    const t = setInterval(() => fs.appendFileSync(f, 'x'), 100);
    await until(() => seen.length, 3000);
    clearInterval(t);
    await new Promise((r) => setTimeout(r, 600));
    seen.length = 0;
    fs.unlinkSync(f);
    await until(() => seen.length);
    assert.deepEqual(seen, [true]);
    fs.writeFileSync(f, '2');
    await until(() => seen.length > 1);
    assert.equal(seen[1], false);
  } finally { stop(); }
});
const IS_LINUX = process.platform === 'linux';
test('un archivo dañado da un aviso y no tumba el hilo', async () => {
  put('roto.docx', 'no soy un zip');
  assert.match((await get('roto.docx')).text, /No se ha podido leer roto\.docx/);
  assert.match((await get('t.csv')).text, /007/);
  assert.ok(errors.length);
});

test('vigilar un HTML: también las carpetas de los CSS y JS que usa', async () => {
  const html = put('web/pag/a.html', '<link rel=stylesheet href="../css/a.css">');
  const css = put('web/css/a.css', '@import "sub/b.css";');
  const sub = put('web/css/sub/b.css', 'b{}');
  const other = put('web/otra/c.css', 'c{}');
  let n = 0;
  const stop = view.watch(html, () => { n++; });
  const url = await view.urlFor(html, dir);
  const at = (rel) => new URL(rel, url).href;
  await request(at('../css/a.css'), { referer: url });
  await request(at('../css/sub/b.css'), { referer: at('../css/a.css') }); // lo pide el CSS, no la página
  for (const f of [css, sub]) { const was = n; fs.writeFileSync(f, 'x{}'); await until(() => n > was); }
  await new Promise((r) => setTimeout(r, 500));
  const was = n;
  fs.writeFileSync(other, 'y{}');
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(n, was);
  stop();
});
