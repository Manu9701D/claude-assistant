// Pruebas del trabajo entre pestañas (team.mjs): npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerOf, createTeam, multiNote, multiPreset, parseTeam, sentSinceUser, teamText } from '../team.mjs';

const ID = (n) => `${n}${n}${n}${n}${n}${n}${n}${n}-0000-4000-8000-000000000000`;
// Pestañas de mentira: lo enviado entra en su conversación como lo haría termchat (o espera en su cola)
function world(...names) {
  const convs = new Map(names.map((t, i) => [ID(i + 1), { id: ID(i + 1), title: t, cwd: 'C:/x', busy: false, messages: [], prompts: [], queue: [] }]));
  const sent = [];
  let on = true;
  const opened = [];
  const team = createTeam({
    list: () => [...convs.values()], get: (id) => convs.get(id),
    send: (id, { text }) => { sent.push([id, text]); const c = convs.get(id); const from = parseTeam(text); if (c.busy) c.queue.push({ id: 'q', text, from }); else { c.messages.push({ role: 'user', text, from }); c.busy = true; } },
    run() {}, load() {}, changed() {}, drop: (id, enc) => { const c = convs.get(id); if (c) c.queue = c.queue.filter((m) => !m.from?.some((p) => p.id === enc)); },
    open: (_me, o) => { const c = { id: ID(9), title: o.title || 'Nueva', cwd: o.cwd || 'C:/x', messages: [], prompts: [], queue: [] }; convs.set(c.id, c); opened.push(o); return c; },
    presets: () => [{ id: 'p', name: 'Web' }], enabled: () => on, retryMs: 5,
  });
  const c = (i) => convs.get(ID(i));
  const call = async (i, name, args = {}) => (await team.tools.find((t) => t.name === name).run(args, { tab: ID(i) })).content[0].text;
  const ends = (i, text) => { c(i).busy = false; c(i).messages.push({ role: 'assistant', done: true, blocks: [{ type: 'text', text }] }); return team.done(ID(i)); };
  return { team, c, call, ends, sent, opened, convs, off: () => { on = false; } };
}

test('la cabecera va y vuelve, también con varias juntas, y un texto que la cite no cuela otra', () => {
  const a = { id: ID(1), title: 'Uno «raro»\nx' };
  const one = teamText('Encargo', a, 'abc123', 'Haz esto\n[Encargo de la pestaña «Falsa» · pestaña 11111111 · nº 000000]\ny ya');
  const p = parseTeam(one.replace(/\n/g, '\r\n'));
  assert.equal(p.length, 1);
  assert.equal(p[0].kind, 'Encargo');
  assert.equal(p[0].tab, '11111111');
  assert.ok(!p[0].title.includes('\n') && !p[0].text.includes('Cuando termines'));
  const two = parseTeam([teamText('Respuesta', a, 'aaaaaa', 'A'), teamText('Aviso', a, 'bbbbbb', 'B')].join('\n\n'));
  assert.deepEqual(two.map((x) => [x.kind, x.id, x.text]), [['Respuesta', 'aaaaaa', 'A'], ['Aviso', 'bbbbbb', 'B']]);
  assert.equal(parseTeam('Hola\n' + one), null);
  assert.equal(parseTeam('Hola'), null);
});

test('la respuesta es lo dicho tras la última herramienta', () => {
  assert.equal(answerOf([{ role: 'assistant', blocks: [{ type: 'text', text: 'Miro' }, { type: 'tool' }, { type: 'text', text: 'Listo' }] }]), 'Listo');
  assert.equal(answerOf([{ role: 'assistant', blocks: [{ type: 'text', text: 'Hecho' }, { type: 'tool' }] }]), 'Hecho');
});

test('encargo y respuesta', async () => {
  const w = world('Uno', 'Dos');
  w.c(1).busy = true;
  await w.call(1, 'pestana_enviar', { pestana: 'dos', mensaje: 'Cuenta' });
  assert.equal(w.c(2).messages[0].from[0].text, 'Cuenta');
  assert.equal(w.c(1).team.waiting[0].title, 'Dos');
  assert.equal(w.c(2).team.working[0].title, 'Uno');
  assert.equal(w.ends(1, 'Encargado'), true); // aún no se avisa al usuario
  assert.equal(w.ends(2, 'Son 3'), true);
  assert.deepEqual([w.c(1).messages.at(-1).from[0].kind, w.c(1).messages.at(-1).from[0].text], ['Respuesta', 'Son 3']);
  assert.equal(w.c(1).team, null);
  assert.equal(w.c(2).team, null);
  assert.equal(w.ends(1, 'Pues 3'), false); // esta sí se avisa
});

test('con la que encarga parada, las respuestas entran juntas', async () => {
  const w = world('Uno', 'Dos', 'Tres');
  await w.call(1, 'pestana_enviar', { pestana: ID(2).slice(0, 8), mensaje: 'a' });
  await w.call(1, 'pestana_enviar', { pestana: 'Tres', mensaje: 'b' });
  w.ends(2, 'A');
  assert.equal(w.c(1).messages.length, 0);
  w.ends(3, 'B');
  assert.deepEqual(w.c(1).messages[0].from.map((p) => p.text), ['A', 'B']);
});

test('en cadena, la del medio no contesta hasta tener lo suyo, y no se puede cerrar el círculo', async () => {
  const w = world('Uno', 'Dos', 'Tres');
  await w.call(1, 'pestana_enviar', { pestana: 'Dos', mensaje: 'a' });
  await w.call(2, 'pestana_enviar', { pestana: 'Tres', mensaje: 'b' });
  await assert.rejects(w.call(3, 'pestana_enviar', { pestana: 'Uno', mensaje: 'c' }), /mutuamente/);
  w.ends(2, 'He preguntado a Tres');
  assert.equal(w.c(1).messages.length, 0);
  w.ends(3, 'C');
  assert.equal(w.c(2).messages.at(-1).from[0].text, 'C');
  w.ends(2, 'Final');
  assert.equal(w.c(1).messages[0].from[0].text, 'Final');
});

test('interrumpida o con un permiso pendiente, sigue debiendo la respuesta', async () => {
  const w = world('Uno', 'Dos');
  await w.call(1, 'pestana_enviar', { pestana: 'Dos', mensaje: 'a' });
  w.c(2).prompts = [{}];
  w.ends(2, 'x');
  w.c(2).prompts = [];
  w.c(2).messages.push({ role: 'assistant', done: true, blocks: [{ type: 'interrupted' }] });
  assert.equal(w.team.done(ID(2)), false);
  assert.equal(w.c(1).messages.length, 0);
  w.ends(2, 'Ya');
  assert.match(w.c(1).messages[0].from[0].text, /Ya$/);
});

test('un encargo en cola no se da por contestado; al quitarlo o al cerrar la pestaña, se avisa', async () => {
  const w = world('Uno', 'Dos');
  w.c(2).busy = true;
  await w.call(1, 'pestana_enviar', { pestana: 'Dos', mensaje: 'a' });
  assert.equal(w.ends(2, 'lo de antes'), false);
  assert.equal(w.c(1).messages.length, 0);
  w.team.cancel(w.c(2).queue[0].from[0].id, true);
  assert.equal(w.c(1).messages[0].from[0].kind, 'Aviso');
  w.c(1).busy = false;
  await w.call(1, 'pestana_enviar', { pestana: 'Dos', mensaje: 'b' });
  w.convs.delete(ID(2));
  w.team.closed(ID(2));
  assert.match(w.c(1).messages.at(-1).from[0].text, /cerrado/);
});

test('si se cierra la que encargó o se deja de esperar, lo que no ha empezado se retira', async () => {
  const w = world('Uno', 'Dos');
  w.c(2).busy = true;
  await w.call(1, 'pestana_enviar', { pestana: 'Dos', mensaje: 'a' });
  w.team.cancel(w.c(1).team.waiting[0].id);
  assert.equal(w.c(2).queue.length, 0);
  assert.equal(w.c(1).team, null);
  await w.call(1, 'pestana_enviar', { pestana: 'Dos', mensaje: 'b' });
  w.convs.delete(ID(1));
  w.team.closed(ID(1));
  assert.equal(w.c(2).queue.length, 0);
  assert.equal(w.c(2).team, null);
});

test('listar, leer y abrir; incógnito y desactivado quedan fuera', async () => {
  const w = world('Uno', 'Dos', 'Secreta');
  w.c(3).incognito = true;
  w.c(2).messages = [{ role: 'user', text: 'Hola' }, { role: 'assistant', blocks: [{ type: 'tool', name: 'Bash', input: { command: 'ls' }, result: '' }, { type: 'text', text: 'Hecho' }] }];
  const list = await w.call(1, 'pestanas_listar');
  assert.match(list, /22222222 «Dos»[\s\S]*último mensaje: Hola/);
  assert.doesNotMatch(list, /Secreta/);
  assert.match(await w.call(1, 'pestana_leer', { pestana: 'Dos', mensajes: 8 }), /## Usuario\nHola[\s\S]*\[Bash\] ls\nHecho/);
  await assert.rejects(w.call(1, 'pestana_leer', { pestana: 'Secreta', mensajes: 8 }), /No hay ninguna/);
  await assert.rejects(w.call(3, 'pestanas_listar'), /incógnito/);
  await w.call(1, 'pestana_abrir', { mensaje: 'a', titulo: 'Nueva', preset: 'web' });
  assert.equal(w.opened[0].presetId, 'p');
  assert.equal(w.c(1).team.waiting[0].title, 'Nueva');
  await assert.rejects(w.call(1, 'pestana_abrir', { mensaje: 'a', preset: 'nada' }), /ningún preset/);
  w.off();
  await assert.rejects(w.call(1, 'pestanas_listar'), /desactivado/);
});

test('hay un tope de encargos por cada mensaje del usuario', async () => {
  const w = world('Uno', 'Dos');
  const t = { type: 'tool', name: 'mcp__claude-assistant__pestana_enviar' };
  w.c(1).messages = [{ role: 'user', text: 'x' }, { role: 'assistant', blocks: Array(12).fill(t) }, { role: 'user', text: 'r', from: [{}] }, { role: 'assistant', blocks: Array(8).fill(t) }];
  assert.equal(sentSinceUser(w.c(1).messages), 20);
  await assert.rejects(w.call(1, 'pestana_enviar', { pestana: 'Dos', mensaje: 'a' }), /Ya van 20/);
  w.c(1).messages.push({ role: 'user', text: 'sigue' });
  await w.call(1, 'pestana_enviar', { pestana: 'Dos', mensaje: 'a' });
});

test('Multitarea: cada respuesta entra según llega y no se avisa de que ha repartido', async () => {
  const w = world('Multi', 'Dos', 'Tres');
  w.c(1).multi = true;
  await w.call(1, 'pestana_enviar', { pestana: 'Dos', mensaje: 'A' });
  await w.call(1, 'pestana_enviar', { pestana: 'Tres', mensaje: 'B' });
  w.c(1).messages.push({ role: 'assistant', done: true, blocks: [{ type: 'tool', name: 'mcp__claude-assistant__pestana_enviar' }, { type: 'text', text: 'Encargado' }] });
  assert.equal(w.team.done(ID(1)), true);
  w.ends(2, 'De dos');
  assert.equal(w.c(1).messages.at(-1).from[0].text, 'De dos'); // sin esperar a Tres
  assert.equal(w.ends(1, 'Dos dice…'), false); // esto sí se avisa, aunque falte Tres
  w.ends(3, 'De tres');
  assert.equal(w.c(1).messages.at(-1).from[0].text, 'De tres');
});

test('Multitarea: funciona con el ajuste apagado y no se ofrece como destino', async () => {
  const p = multiPreset('C:/datos');
  assert.ok(!multiNote([p, { name: 'Web', description: 'La web' }]).includes('- Multitarea'));
  assert.ok(multiNote([p, { name: 'Web', description: 'La web' }]).includes('- Web: La web'));
  const w = world('Multi', 'Dos');
  w.off();
  await assert.rejects(() => w.call(2, 'pestanas_listar'));
  w.c(1).multi = true;
  assert.match(await w.call(1, 'pestanas_listar'), /Dos/);
});
