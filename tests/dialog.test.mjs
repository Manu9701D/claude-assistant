// Lector genérico de diálogos de Claude Code (renderer/dialog.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { readDialog } = createRequire(import.meta.url)('../renderer/dialog.js');
const { explainDialog, completeDialog, presetDir } = createRequire(import.meta.url)('../renderer/avisos.js');
const RULE = '─'.repeat(100);
const read = (s) => readDialog(s.split('\n'));

test('confianza: opciones numeradas, la marcada y el texto', () => {
  const d = read(`${RULE}
 Accessing workspace:

 C:\\proyectos\\demo

 Quick safety check: Is this a project you created or one you trust?

 ❯ 1. Yes, I trust this folder
   2. No, exit

 Enter to confirm · Esc to cancel`);
  assert.deepEqual(d.options.map((o) => o.label), ['Yes, I trust this folder', 'No, exit']);
  assert.equal(d.options.findIndex((o) => o.on), 0);
  assert.equal(d.title, 'Accessing workspace:');
  assert.match(d.text, /Quick safety check/);
  assert.equal(d.multi, false);
});

test('sin números y con explicación debajo', () => {
  const d = read(`${RULE}
  Resume session

    Resume from summary
      Uses fewer tokens
  ❯ Resume full session as-is

  Enter to confirm · Esc to cancel`);
  assert.deepEqual(d.options.map((o) => [o.label, o.desc, o.on]), [['Resume from summary', 'Uses fewer tokens', false], ['Resume full session as-is', '', true]]);
});

test('terminal sin símbolos: la marca es «>»', () => {
  const d = read(`${RULE}
 Adding a new directory:

 C:\\Users\\x\\otra

 This session hasn't worked here before.

 > No, start without it
   Yes, add it

 enter to confirm · esc to exit`);
  assert.deepEqual(d.options.map((o) => [o.label, o.on]), [['No, start without it', true], ['Yes, add it', false]]);
  const e = read(`${RULE}
 Adding a new directory:

   No, start without it
 > Yes, add it

 enter to confirm · esc to exit`);
  assert.deepEqual(e.options.map((o) => o.on), [false, true]);
  assert.equal(read(`${RULE}\n> \n${RULE}\n  ? for shortcuts`), null);
});

test('casillas: Espacio marca y Enter confirma', () => {
  const d = read(`${RULE}
  2 new MCP servers found

  ❯ [✔] uno
    [✔] dos

  Space to select · Enter to confirm · Esc to reject all`);
  assert.equal(d.options.length, 2);
  assert.equal(d.multi, true);
});

test('dentro de un recuadro', () => {
  const d = read(`╭${'─'.repeat(50)}╮
│ Allow external imports?                          │
│                                                  │
│ ❯ 1. Yes                                         │
│   2. No                                          │
╰${'─'.repeat(50)}╯
 Enter to confirm`);
  assert.deepEqual(d.options.map((o) => o.label), ['Yes', 'No']);
  assert.equal(d.title, 'Allow external imports?');
});

test('aviso sin opciones: «press any key»', () => {
  const d = read(`${RULE}\n Something changed\n\n Press any key to continue…`);
  assert.equal(d.options.length, 0);
  assert.equal(d.title, 'Something changed');
});

test('con el campo de texto a la vista no hay diálogo', () => {
  for (const field of ['❯ ', '❯ Try "fix lint errors"', '❯ 1. hola', '! ls', '❯']) {
    assert.equal(read(`❯ 1. un mensaje del historial\n\n● Elige:\n  1. uno\n  2. dos\n\n${RULE}\n${field}\n${RULE}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)`), null, field);
  }
  // Varias líneas escritas
  assert.equal(read(`${RULE}\n❯ una\n  dos\n  tres\n${RULE}\n  ? for shortcuts`), null);
});

test('trabajando o arrancando sin preguntar nada: null', () => {
  assert.equal(read(''), null);
  assert.equal(read(' ▐▛███▜▌   Claude Code v2.1\n▝▜█████▛▘  Opus'), null);
  assert.equal(read('❯ hola\n\n● Pensando… (esc to interrupt)'), null);
});

test('la opción en uso (✔) no descoloca las demás', () => {
  const base = (a, b) => `${RULE}\n  Theme\n\n${a}\n${b}\n      Light mode (ANSI)\n\n   1  function greet() {\n\n  ↑/↓ to navigate · enter to select · esc to cancel`;
  for (const [s, on] of [[base('      Auto', '  ❯ ✔ Dark mode'), 1], [base('  ❯   Auto', '    ✔ Dark mode'), 0]]) {
    const d = read(s);
    assert.deepEqual(d.options.map((o) => o.label), ['Auto', '✔ Dark mode', 'Light mode (ANSI)']);
    assert.equal(d.options.findIndex((o) => o.on), on);
  }
});

const DIR = (mark) => `${RULE}
 Adding a new directory:

 C:\\Users\\yo\\Downloads

 This session hasn't worked here before. Is this a directory you created or one you trust?
 whole repository or everything below it.

 Learn more: https://code.claude.com/docs/en/permissions

 ${mark ? '❯' : ' '} No, start without it
   Yes, add it

 enter to confirm · esc to exit`;

test('sin la marca (Claude Code la quita un momento) se leen las mismas opciones', () => {
  const a = read(DIR(true)), b = read(DIR(false));
  assert.deepEqual(b.options.map((o) => [o.label, o.on]), [['No, start without it', false], ['Yes, add it', false]]);
  assert.equal(a.key, b.key); // la misma tarjeta: no se repinta
  // Un texto sin opciones no se toma por una lista
  assert.equal(read(`${RULE}\n Something changed\n\n una línea\n otra línea\n\n Press Enter to continue`).options.length, 0);
});

test('aviso conocido: explicado en español y con sus respuestas, sin Enter ni Esc', () => {
  const x = explainDialog(read(DIR(false)));
  assert.equal(x.known, true);
  assert.equal(x.path, 'C:\\Users\\yo\\Downloads');
  assert.deepEqual(x.labels, ['No, empezar sin ella', 'Sí, añadirla']);
  assert.deepEqual(x.buttons, []);
});

test('aviso desconocido: su texto y sus opciones tal cual', () => {
  const x = explainDialog(read(`${RULE}\n Pick a flavour\n\n ❯ Vanilla\n   Mint\n\n Enter to confirm · Esc to cancel`));
  assert.equal(x.known, false);
  assert.deepEqual([x.title, x.labels, x.buttons.map((b) => b.label)], ['Pick a flavour', ['Vanilla', 'Mint'], ['Cancelar']]);
  const y = explainDialog(read(`${RULE}\n Something changed\n\n Press any key to continue…`));
  assert.deepEqual(y.buttons.map((b) => b.label), ['Continuar']);
});

test('una carpeta del preset se reconoce (también partida en dos líneas); otra, no', () => {
  const d = read(DIR(false));
  assert.equal(presetDir(d, ['c:/users/yo/downloads/'], true), 1);
  assert.equal(presetDir(d, ['C:\\Users\\yo\\Down', 'C:\\Users\\yo'], true), -1);
  assert.equal(presetDir(d, [], true), -1);
  const cut = read(DIR(true).replace('yo\\Downloads', 'yo\\Down\n loads'));
  assert.equal(presetDir(cut, ['C:\\Users\\yo\\Downloads'], true), 1);
  // Otro aviso que nombre la carpeta no se contesta
  assert.equal(presetDir({ ...d, title: 'Accessing workspace:' }, ['C:\\Users\\yo\\Downloads'], true), -1);
  // En Linux las mayúsculas cuentan
  assert.equal(presetDir({ ...d, text: '/home/yo/Docs\n\ntexto' }, ['/home/yo/docs'], false), -1);
});

// Con poca altura Claude Code lo pinta sin líneas en blanco, y con menos aún esconde opciones
const LOW = (mark, yes = true) => `${RULE}
 Adding a new directory:
 C:\\Users\\yo\\Downloads
 This session hasn't worked here before. Is this a directory you created or one you trust?
 Learn more
 ${mark ? '❯' : ' '} No, start without it${yes ? '\n   Yes, add it' : ''}
 enter to confirm · esc to exit`;

test('aviso compacto, sin marca o con opciones escondidas: siempre Sí y No, nunca «Continuar»', () => {
  for (const s of [LOW(true), LOW(false), LOW(true, false), LOW(false, false)]) {
    const d = completeDialog(read(s)), x = explainDialog(d);
    assert.deepEqual(x.labels, ['No, empezar sin ella', 'Sí, añadirla'], s);
    assert.deepEqual(x.buttons, []);
    assert.ok(x.descs.every(Boolean));
    assert.equal(x.path, 'C:\\Users\\yo\\Downloads');
    assert.equal(presetDir(d, ['C:\\Users\\yo\\Downloads'], true), 1);
    assert.equal(presetDir(d, ['C:\\Users\\yo'], true), -1);
  }
  assert.equal(read(LOW(true)).key, read(LOW(false)).key);
});

test('desconocido con respuestas que no se leen: no se ofrece un Enter a ciegas', () => {
  const x = explainDialog(read(`${RULE}\n Pick a flavour\n\n Enter to confirm · Esc to cancel`));
  assert.equal(x.blind, true);
  assert.deepEqual(x.buttons.map((b) => b.label), ['Cancelar']);
});
