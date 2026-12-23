// Paleta (Ctrl+K) y línea de tiempo: la parte sin interfaz
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const P = createRequire(import.meta.url)('../renderer/pure.js');
const { foldPlain, rankEntry, timelineOf } = P;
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

test('panel: qué direcciones son de este equipo', () => {
  for (const u of ['http://localhost', 'https://localhost:3000/a', 'http://localhost:3000?x=1', 'http://localhost#a', 'http://127.0.0.1:80/', 'http://[::1]:5173/', 'http://0.0.0.0:8000', 'http://app.localhost:3000/']) assert.ok(P.LOCAL_URL.test(u), u);
  for (const u of ['http://localhost.malo.com', 'http://localhost@malo.com', 'https://claude.ai', 'file:///C:/x', 'http://127.0.0.1.malo.com/', 'data:text/html,x', 'http://localhost:80@malo.com']) assert.ok(!P.LOCAL_URL.test(u), u);
  assert.equal(P.localUrl('http://0.0.0.0:8000/a'), 'http://localhost:8000/a');
  assert.equal(P.localUrl('http://localhost:1/?u=http://0.0.0.0'), 'http://localhost:1/?u=http://0.0.0.0');
});

test('panel: atajos de la app que valen dentro de un documento', () => {
  const k = (key, mods = {}) => ({ key, control: true, meta: false, shift: false, alt: false, ...mods });
  for (const x of [k('p'), k('Tab'), k('w'), k('3'), k('K', { shift: true }), k('F1', { control: false })]) assert.ok(P.appKey(x), JSON.stringify(x));
  for (const x of [k('c'), k('v'), k('z'), k('f'), k('s'), k('p', { alt: true }), k('p', { control: false })]) assert.ok(!P.appKey(x), JSON.stringify(x));
  assert.ok(P.appKey(k('p', { control: false, meta: true }), true));
  assert.ok(!P.appKey(k('p'), true));
});

test('panel: al pasar del máximo se cierra la más antigua, nunca la recién abierta ni una sin guardar', () => {
  const items = Array.from({ length: 13 }, (_, i) => ({ id: i, seenAt: i + 1 }));
  const pick = (o) => P.trimVictim(items, { max: 12, active: items[12], dirty: (x) => x.id === 0, ...o })?.id;
  assert.equal(pick({}), 1);
  const nuevo = { id: 99 };
  assert.equal(P.trimVictim([...items.slice(1), nuevo], { max: 12, active: items[12], keep: nuevo, dirty: () => false }).id, 1);
  assert.equal(P.trimVictim(items.slice(0, 12), { max: 12, dirty: () => false }), null);
  assert.equal(P.trimVictim(items, { max: 12, dirty: () => true }), null);
});
