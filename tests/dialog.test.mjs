// Lector genérico de diálogos de Claude Code (renderer/dialog.js)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { readDialog } = createRequire(import.meta.url)('../renderer/dialog.js');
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
