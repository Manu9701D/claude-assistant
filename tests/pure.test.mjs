// Paleta (Ctrl+K) y línea de tiempo: la parte sin interfaz
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { foldPlain, rankEntry, timelineOf } = createRequire(import.meta.url)('../renderer/pure.js');
const rank = (q, t, d) => rankEntry(foldPlain(q).split(/\s+/).filter(Boolean), t, d);

test('paleta: sin tildes, en cualquier orden y todas las palabras', () => {
  assert.ok(rank('configuracion voz', 'Voz y configuración') > 0);
  assert.equal(rank('voz barco', 'Voz y configuración'), -1);
  assert.equal(foldPlain('Ñandú ÁÉ').length, 'Ñandú ÁÉ'.length);
});
test('paleta: el principio del título gana a la descripción y a media palabra', () => {
  assert.ok(rank('nue', 'Nueva pestaña') > rank('nue', 'Continuer'));
  assert.ok(rank('memoria', 'Memoria') > rank('memoria', 'Otra cosa', 'con memoria'));
  assert.ok(rank('np', 'Nueva pestaña') > 0);
  assert.ok(rank('c++ (x', 'Curso de c++ (xyz)') > 0); // caracteres de expresión regular
});
test('línea de tiempo: un tramo por mensaje, con archivos sin repetir y errores localizados', () => {
  const edit = (p, more) => ({ type: 'tool', name: 'Edit', input: { file_path: p }, result: 'ok', ...more });
  const t = timelineOf([
    { role: 'assistant', blocks: [{ type: 'error', text: 'antes de nada' }] },
    { role: 'user', text: ' hola ' },
    { role: 'assistant', done: true, blocks: [edit('a.js'), edit('a.js'), edit('b.js', { isError: true, result: 'no' }), { type: 'tool', name: 'Agent', input: {}, result: '', children: [edit('c.js')] }] },
    { role: 'user', auto: true, text: 'arranque' },
    { role: 'user', text: '', images: ['x'] },
    { role: 'assistant', blocks: [{ type: 'tool', name: 'Read', input: { file_path: 'z' }, result: '' }, { type: 'tool', name: 'Write', input: { file_path: 'w' } }] },
  ]);
  assert.deepEqual(t.map((x) => [x.i, x.text, x.files]), [[1, 'hola', ['a.js', 'c.js']], [4, 'Imagen', []]]);
  assert.deepEqual(t[0].errors, [{ i: 2, j: 2, tool: 'Edit', text: 'no' }]);
});
