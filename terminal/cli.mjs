// Cliente de «ca <orden>» (el servidor, cli.mjs de la app): manda la orden a la app abierta y enseña la respuesta.
// En una pestaña de la app, CA_PORT y CA_KEY dicen cuál es; en una terminal cualquiera se leen de cli.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const HOME = os.homedir();
const DATA = path.join(process.platform === 'win32' ? process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming')
  : process.platform === 'darwin' ? path.join(HOME, 'Library', 'Application Support')
    : process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), process.env.CA_PROFILE === 'dev' ? 'claude-assistant-dev' : 'claude-assistant');
const fail = (msg) => { process.stderr.write(`${msg}\n`); process.exitCode = 1; };

let port = process.env.CA_PORT, key = process.env.CA_KEY;
if (!port || !key) try { ({ port, token: key } = JSON.parse(fs.readFileSync(path.join(DATA, 'cli.json'), 'utf8'))); } catch {}
if (!port || !key) fail('Claude Assistant no está abierto: ábrelo y repite la orden.');
else {
  const body = JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() });
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/', headers: { 'x-ca-key': key, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
    const chunks = [];
    res.on('data', (d) => chunks.push(d));
    res.on('end', () => {
      let r;
      try { r = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return fail('Claude Assistant ha rechazado la orden (¿se ha reiniciado? Abre otra pestaña).'); }
      return r.ok ? process.stdout.write(`${r.text}\n`) : fail(r.text);
    });
  });
  req.on('error', () => fail('Claude Assistant no responde: ¿está abierto?'));
  req.end(body);
}
