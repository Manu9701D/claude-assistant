// Pruebas de la búsqueda en el texto de las conversaciones (search.mjs): npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSearch } from '../search.mjs';

const line = (o) => JSON.stringify(o);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-busqueda-'));
const file = path.join(dir, 'abc.jsonl');
fs.writeFileSync(file, [
  line({ type: 'user', message: { role: 'user', content: 'Prepara el presupuesto de la reforma' } }),
  line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Aquí tienes el presupuesto: cocina y baño.' }, { type: 'tool_use', name: 'Write', input: { content: 'secretoherramienta' } }] } }),
  line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'salidaherramienta' }] } }),
  line({ type: 'user', isCompactSummary: true, message: { content: 'resumencompactado' } }),
  line({ type: 'user', isSidechain: true, message: { content: 'subagente' } }),
  line({ type: 'custom-title', customTitle: 'Obra de Lucía' }),
].join('\n'));
const files = () => { const st = fs.statSync(file); return [{ file, mtime: st.mtimeMs, size: st.size }]; };

test('busca en lo que se dice, sin tildes ni mayúsculas, y no en las herramientas ni los resúmenes', async (t) => {
  const s = createSearch();
  t.after(() => { s.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const q = async (x) => (await s.search(x, files())).hits;
  assert.equal((await q('PRESUPUESTO baño')).length, 1);
  assert.equal((await q('bano cocina')).length, 1);
  assert.equal((await q('lucia')).length, 1);
  assert.match((await q('cocina'))[0].snippet, /cocina y baño/);
  for (const x of ['secretoherramienta', 'salidaherramienta', 'resumencompactado', 'subagente', 'presupuesto fontanero']) assert.equal((await q(x)).length, 0, x);
  // Al cambiar el archivo se vuelve a leer
  fs.appendFileSync(file, '\n' + line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Añado el fontanero.' }] } }));
  assert.equal((await q('presupuesto fontanero')).length, 1);
});
