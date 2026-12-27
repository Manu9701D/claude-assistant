import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCli, parseArgs, parseDays } from '../cli.mjs';
import { createTrimmer, isReading, trimText } from '../trim.mjs';
import { cleanRecipe, createRecipes, fillSteps } from '../recetas.mjs';
import { createToolbox } from '../herramientas.mjs';
import { createOffice, findSoffice } from '../office.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ca-test-'));
const CLIENT = fileURLToPath(new URL('../terminal/cli.mjs', import.meta.url));

test('ca: opciones, días y errores', () => {
  assert.deepEqual(parseArgs(['Buscar', 'hola mundo', '--max', '3', '--json']), { cmd: 'buscar', args: ['hola mundo'], opts: { max: '3', json: true } });
  assert.deepEqual(parseArgs(['enviar', 'x', '--', '--no-es-opcion']).args, ['x', '--no-es-opcion']);
  assert.equal(parseArgs([]).cmd, 'ayuda');
  assert.throws(() => parseArgs(['uso', '--max']), /Falta el valor/);
  assert.deepEqual(parseDays('L, x'), [1, 3]);
  assert.throws(() => parseDays('Z'), /no válido/);
});

test('ca: cliente y servidor; cada pestaña solo es ella misma', async () => {
  const dir = tmp();
  const cli = createCli({ dir, client: CLIENT, node: process.execPath, commands: {
    eco: async ({ args, tab, opts }) => ({ text: `${tab}|${args.join(',')}`, data: { tab, opts } }),
    malo: async () => { throw new Error('No se puede.'); },
  } });
  while (!fs.existsSync(path.join(dir, 'bin', 'ca'))) await new Promise((r) => setTimeout(r, 10));
  const { port, token } = JSON.parse(fs.readFileSync(path.join(dir, 'cli.json'), 'utf8'));
  const run = (args, key) => new Promise((ok) => execFile(process.execPath, [CLIENT, ...args], { env: { ...process.env, CA_PORT: String(port), CA_KEY: key } }, (e, out, err) => ok({ code: e?.code || 0, out: out.trim(), err: err.trim() })));
  try {
    const env = cli.env('pest-1', { Path: 'x' });
    assert.ok(env.Path.startsWith(cli.bin));
    assert.equal((await run(['eco', 'año ñ'], env.CA_KEY)).out, 'pest-1|año ñ');
    assert.equal((await run(['eco'], token)).out, 'null|');
    assert.equal(JSON.parse((await run(['eco', '--json'], env.CA_KEY)).out).tab, 'pest-1');
    const bad = await run(['malo'], token);
    assert.deepEqual([bad.code, bad.err], [1, 'No se puede.']);
    assert.match((await run(['constructor'], token)).err, /No conozco/);
    assert.match((await run(['eco'], env.CA_KEY.replace('pest-1', 'pest-2'))).err, /rechazado/);
  } finally { cli.close(); }
  assert.ok(!fs.existsSync(path.join(dir, 'cli.json')));
});

test('recorte: extracto con errores y salida entera guardada; lo leído y lo corto, intacto', () => {
  const dir = path.join(tmp(), 'salidas');
  const t = createTrimmer({ dir });
  const lines = Array.from({ length: 3000 }, (_, i) => (i === 1500 ? 'ERROR: falta el módulo raro' : `línea ${i} compilando`));
  const big = lines.join('\n');
  const r = t.hook('conv-0001', { tool_name: 'Bash', tool_input: { command: 'npm run build' }, tool_response: { stdout: big, stderr: '', interrupted: false } });
  const out = r.out.hookSpecificOutput.updatedToolOutput;
  assert.ok(out.stdout.length < 10000 && r.saved > 40000);
  assert.match(out.stdout, /línea 0 /); assert.match(out.stdout, /falta el módulo raro/); assert.match(out.stdout, /línea 2999/);
  assert.equal(out.interrupted, false);
  const kept = fs.readdirSync(path.join(dir, 'conv-0001'));
  assert.ok(fs.readFileSync(path.join(dir, 'conv-0001', kept[0]), 'utf8').includes(big));
  assert.equal(t.hook('conv-0001', { tool_name: 'Bash', tool_input: { command: 'cat x.js' }, tool_response: { stdout: big } }), null);
  assert.equal(t.hook('conv-0001', { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: 'ok' } }), null);
  assert.equal(trimText('corto', { max: 8000 }), null);
  assert.ok(isReading('git diff') && !isReading('npm install'));
  t.forget('conv-0001');
  assert.ok(!fs.existsSync(path.join(dir, 'conv-0001')));
});

test('recetas: parámetros, validación y fallo con el paso', async () => {
  const r = createRecipes({ dir: path.join(tmp(), 'recetas') });
  assert.equal(r.get('wikipedia').incluida, true);
  assert.throws(() => r.remove('wikipedia'), /viene con la app/);
  assert.throws(() => r.get('../config'), /minúsculas/);
  const mine = { nombre: 'mia', pasos: [{ accion: 'abrir', url: 'https://a.es/?q={{q}}' }, { accion: 'escribir', en: '#x', valor: '{{q}}' }, { accion: 'extraer', nombre: 't', en: 'h1' }] };
  r.save(mine);
  assert.deepEqual(r.get('mia').parametros, { q: '' });
  assert.deepEqual(fillSteps(r.get('mia'), { q: 'a b&c' }).slice(0, 2).map((s) => s.url || s.valor), ['https://a.es/?q=a%20b%26c', 'a b&c']);
  assert.throws(() => fillSteps(r.get('mia'), {}), /Faltan parámetros: q/);
  assert.throws(() => cleanRecipe({ nombre: 'z', pasos: [{ accion: 'abrir', url: 'file:///c:/x' }] }), /http/);
  assert.throws(() => cleanRecipe({ nombre: 'z', pasos: [{ accion: 'js', codigo: '1' }] }), /no válida/);
  const ok = { abrir: async () => {}, escribir: async () => {}, extraer: async () => 'T' };
  assert.deepEqual(await r.run('mia', { q: '1' }, ok), { t: 'T' });
  await assert.rejects(r.run('mia', { q: '1' }, { ...ok, escribir: async () => { throw new Error('No aparece.'); } }), /paso 2 \(escribir #x\): No aparece/);
});

test('herramientas: solo se añaden las carpetas con alguna', () => {
  const dir = tmp();
  const t = createToolbox({ dir });
  assert.deepEqual(t.dirsFor('p1'), []);
  const d = path.join(dir, 'p1', '.claude', 'skills', 'estado');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'SKILL.md'), '---\nname: estado\ndescription: "Mira el servidor"\n---\nx');
  assert.deepEqual(t.dirsFor('p1'), [path.join(dir, 'p1')]);
  assert.deepEqual(t.dirsFor('p2'), []);
  assert.equal(t.list('p1')[0].description, 'Mira el servidor');
  assert.equal(t.folderOf('p1', '..'), null);
  assert.ok(t.prompt('p1', 'P').includes(path.join(dir, 'p1', '.claude', 'skills')));
});

test('office: sin LibreOffice lo dice', async () => {
  await assert.rejects(createOffice({ dir: tmp(), find: () => null }).toPdf('a.docx'), /no está instalado/);
  await assert.rejects(createOffice({ dir: tmp(), find: () => 'x' }).toPdf('a.exe'), /Solo convierte/);
});
test('office: convierte de verdad y reutiliza lo hecho', { skip: !findSoffice() }, async () => {
  const dir = tmp();
  const src = path.join(dir, 'año ñ.csv');
  fs.writeFileSync(src, 'a,b\n1,2\n');
  const o = createOffice({ dir: path.join(dir, 'pdf') });
  const [a, b] = await Promise.all([o.toPdf(src), o.toPdf(src)]);
  assert.equal(a, b);
  assert.equal(fs.readFileSync(a).subarray(0, 4).toString(), '%PDF');
  const t = Date.now(); await o.toPdf(src); assert.ok(Date.now() - t < 200);
});
