// Pruebas del proceso de voz (voz.mjs) con un proceso de mentira: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createVoice } from '../voz.mjs';

function setup(opts = {}) {
  const kids = [], progress = [], logs = [];
  const fork = () => {
    const c = new EventEmitter();
    c.sent = [];
    c.postMessage = (m) => c.sent.push(m);
    c.kill = () => { c.killed = true; c.emit('exit', 0); };
    kids.push(c);
    return c;
  };
  return { kids, progress, logs, voice: createVoice({ fork, dir: 'x', onProgress: (p) => progress.push(p), log: (e) => logs.push(e.message), ...opts }) };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('un solo proceso para varios dictados, con su progreso y sus errores', async () => {
  const { voice, kids, progress } = setup();
  const a = voice.prepare(), b = voice.transcribe(new Float32Array(2)), c = voice.transcribe(new Float32Array(2));
  assert.equal(kids.length, 1);
  const [ma, mb, mc] = kids[0].sent;
  kids[0].emit('message', { progress: { loaded: 1, total: 2 } });
  kids[0].emit('message', { id: ma.id, out: true });
  kids[0].emit('message', { id: mc.id, error: 'mal' });
  kids[0].emit('message', { id: mb.id, out: 'hola' });
  assert.equal(await a, true);
  assert.equal(await b, 'hola');
  await assert.rejects(c, /mal/);
  assert.deepEqual(progress, [{ loaded: 1, total: 2 }]);
  voice.close();
});

test('si el proceso se cae, falla lo pendiente, se apunta y el siguiente dictado abre otro', async () => {
  const { voice, kids, logs } = setup();
  const a = voice.transcribe(new Float32Array(1));
  kids[0].emit('exit', 5);
  await assert.rejects(a, /interrumpido/);
  assert.match(logs[0], /código 5/);
  const b = voice.prepare();
  assert.equal(kids.length, 2);
  kids[1].emit('message', { id: kids[1].sent[0].id, out: true });
  assert.equal(await b, true);
  voice.close();
});

test('se cierra sin uso, nunca con un dictado a medias, y no lo apunta como fallo', async () => {
  const { voice, kids, logs } = setup({ idle: 20 });
  const a = voice.prepare();
  kids[0].emit('message', { id: kids[0].sent[0].id, out: true });
  await a;
  const b = voice.transcribe(new Float32Array(1));
  await wait(60);
  assert.ok(!kids[0].killed);
  kids[0].emit('message', { id: kids[0].sent[1].id, out: 'ya' });
  assert.equal(await b, 'ya');
  await wait(60);
  assert.ok(kids[0].killed);
  assert.deepEqual(logs, []);
});
