// «ca …» con la app abierta: sus pestañas, conversaciones, uso, tareas, recetas y herramientas desde una terminal
// o desde las propias pestañas. Aquí, el servidor (HTTP local con clave) y la lectura de las órdenes; el cliente
// es terminal/cli.mjs. Desde una pestaña valen las mismas reglas que con las herramientas pestana_* (team.mjs)
// y lo que se programa queda pausado hasta que el usuario lo active.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const HELP = `ca <orden> — con Claude Assistant abierto. Con --json, la salida para scripts.

  ca pestanas                             pestañas abiertas
  ca leer <pestaña> [--mensajes 8]        últimos mensajes de una
  ca enviar <pestaña> "texto"             mandarle un mensaje (gasta del plan)
  ca buscar "texto" [--max 10]            en todas las conversaciones guardadas
  ca uso                                  uso del plan
  ca tareas                               tareas programadas
  ca programar "nombre" --pedir "texto" (--cada 60 | --hora 09:00 [--dias L,M,X,J,V]) [--preset x]
  ca receta [nombre] [--parametro valor]  recetas del navegador integrado (sin nombre, la lista; --borrar)
  ca herramientas                         las creadas con «Convertir en herramienta»
  ca pdf <archivo> [salida.pdf] [--forzar]  Word, Excel o PowerPoint a PDF (con LibreOffice)

<pestaña>: su identificador o parte del título.`;
const FLAGS = new Set(['json', 'borrar', 'forzar']); // sin valor

/** ['buscar', 'hola', '--max', '3'] → { cmd, args, opts } */
export function parseArgs(argv) {
  const args = [], opts = {};
  let raw = false;
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    const m = !raw && /^--([\p{L}\d][\p{L}\d-]*)(?:=([\s\S]*))?$/u.exec(a);
    if (!raw && a === '--') raw = true;
    else if (!m) args.push(a);
    else if (m[2] !== undefined) opts[m[1]] = m[2];
    else if (FLAGS.has(m[1])) opts[m[1]] = true;
    else if (i + 1 < argv.length) opts[m[1]] = String(argv[++i]);
    else throw new Error(`Falta el valor de --${m[1]}.`);
  }
  return { cmd: (args.shift() || 'ayuda').toLowerCase(), args, opts };
}
const DAYS = { L: 1, M: 2, X: 3, J: 4, V: 5, S: 6, D: 0 };
export function parseDays(s) {
  if (!s) return [1, 2, 3, 4, 5, 6, 0];
  return String(s).toUpperCase().split(/[\s,]+/).filter(Boolean).map((d) => {
    if (!(d in DAYS)) throw new Error(`Día «${d}» no válido: usa L, M, X, J, V, S y D, separados por comas.`);
    return DAYS[d];
  });
}

/**
 * @param {object} o
 * @param {string} o.dir       carpeta de datos (cli.json y bin/)
 * @param {string} o.client    terminal/cli.mjs
 * @param {string} o.node      con qué ejecutarlo (node o la propia app)
 * @param {Record<string, (o: {args, opts, tab, cwd}) => Promise<string | {text, data}>>} o.commands
 */
export function createCli({ dir, client, node, commands, log = () => {} }) {
  const token = crypto.randomBytes(24).toString('hex');
  const file = path.join(dir, 'cli.json');
  const bin = path.join(dir, 'bin');
  let port = 0;
  // La clave de cada pestaña dice cuál es: no vale para hacerse pasar por otra
  const sign = (tab) => `${tab}.${crypto.createHmac('sha256', token).update(tab).digest('hex')}`;
  const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  function who(key) {
    if (same(key, token)) return { tab: null };
    const tab = key.split('.')[0];
    return tab && same(key, sign(tab)) ? { tab } : null;
  }

  const server = http.createServer((req, res) => {
    const from = who(String(req.headers['x-ca-key'] || ''));
    if (req.method !== 'POST' || req.headers.origin || !from) { res.writeHead(403).end(); return; }
    const chunks = [];
    let size = 0;
    req.on('data', (d) => { size += d.length; if (size > 1e6) req.destroy(); else chunks.push(d); });
    req.on('end', async () => {
      const out = (code, body) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      try {
        const { argv, cwd } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const { cmd, args, opts } = parseArgs(Array.isArray(argv) ? argv : []);
        if (cmd === 'ayuda' || cmd === 'help') return out(200, { ok: true, text: HELP });
        if (!Object.hasOwn(commands, cmd)) throw new Error(`No conozco «${cmd}». Mira «ca ayuda».`);
        const r = await commands[cmd]({ args, opts, tab: from.tab, cwd: String(cwd || '') });
        const text = typeof r === 'string' ? r : opts.json && r.data !== undefined ? JSON.stringify(r.data, null, 2) : r.text;
        return out(200, { ok: true, text });
      } catch (e) { return out(200, { ok: false, text: e.message }); }
    });
  });
  server.requestTimeout = 0;
  server.on('error', (e) => log(e.message));
  server.listen(0, '127.0.0.1', () => {
    port = server.address().port;
    try {
      fs.writeFileSync(file, JSON.stringify({ port, token }), { mode: 0o600 });
      fs.mkdirSync(bin, { recursive: true });
      const q = (s) => `'${s.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`;
      fs.writeFileSync(path.join(bin, 'ca'), `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${q(node)} ${q(client)} "$@"\n`, { mode: 0o755 });
      if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'ca.cmd'), `@echo off\r\nsetlocal\r\nchcp 65001 >nul\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${node}" "${client}" %*\r\n`);
    } catch (e) { log(e.message); }
  });

  /** Variables para el entorno de una pestaña: «ca» en su PATH y su clave */
  function env(tab, base = {}) {
    if (!port) return {};
    const k = Object.keys(base).find((x) => x.toUpperCase() === 'PATH') || 'PATH';
    return { [k]: [bin, base[k]].filter(Boolean).join(path.delimiter), CA_PORT: String(port), CA_KEY: sign(tab) };
  }
  function close() {
    server.close();
    try { if (JSON.parse(fs.readFileSync(file, 'utf8')).token === token) fs.unlinkSync(file); } catch {}
  }
  return { env, close, bin };
}
