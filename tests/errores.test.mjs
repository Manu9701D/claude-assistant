// Registro de los errores de la interfaz (renderer/errores.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { errorReporter } = createRequire(import.meta.url)('../renderer/errores.js');

const setup = (max) => { const out = []; return { out, report: errorReporter((kind, text) => out.push([kind, text]), max) }; };

test('errores de la interfaz: mensaje y pila sin la ruta de la instalación', () => {
  const { out, report } = setup();
  const e = new TypeError('x no existe');
  e.stack = 'TypeError: x no existe\n    at abrir (file:///C:/Users/alguien/app/renderer/app.js:10:5)';
  report('error', e);
  assert.deepEqual(out, [['interfaz', 'error: TypeError: x no existe\n    at abrir (renderer/app.js:10:5)']]);
});

test('errores de la interfaz: sin repetidos, con tope y sin el aviso de ResizeObserver', () => {
  const { out, report } = setup(3);
  report('error', 'ResizeObserver loop completed with undelivered notifications.');
  assert.equal(out.length, 0);
  for (let i = 0; i < 50; i++) report('error', 'igual', 'renderer/app.js:1:1');
  assert.equal(out.length, 1);
  for (let i = 0; i < 50; i++) report('error', `distinto ${i}`);
  assert.equal(out.length, 3);
});

test('errores de la interfaz: promesas rechazadas con cualquier valor', () => {
  const { out, report } = setup();
  for (const v of [undefined, null, 'texto', { message: 'a'.repeat(5000) }, Object.create(null)]) assert.doesNotThrow(() => report('promesa', v));
  assert.ok(out.length >= 4);
  assert.ok(out.every(([, t]) => t.length < 400));
});
