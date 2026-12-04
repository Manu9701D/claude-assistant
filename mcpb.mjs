// Extensiones de escritorio (.mcpb, antes .dxt): un zip con manifest.json y el servidor MCP. Se lee el
// manifiesto, se extrae en <datos>/extensiones/<nombre> y su mcp_config se resuelve (variables ${...},
// platform_overrides y user_config) en la configuración que se registra con `claude mcp add-json`.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const PLATFORM = process.platform; // win32 | darwin | linux, como en el manifiesto

async function openZip(file) {
  const JSZip = (await import('jszip')).default;
  return JSZip.loadAsync(fs.readFileSync(file));
}

// Nombre válido para `claude mcp add-json`
export const mcpName = (s) => String(s || '').toLowerCase().replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'extension';

function checkManifest(m) {
  if (!m || typeof m !== 'object') throw new Error('El manifest.json no es válido.');
  if (!m.name) throw new Error('Al manifiesto le falta "name".');
  const cfg = m.server?.mcp_config;
  if (!cfg?.command) throw new Error('Al manifiesto le falta server.mcp_config.command.');
  const plats = m.compatibility?.platforms;
  if (Array.isArray(plats) && plats.length && !plats.includes(PLATFORM)) throw new Error(`Esta extensión no es para este sistema (solo ${plats.join(', ')}).`);
  return m;
}

// Lo que la interfaz necesita para pedir el user_config
export async function readMcpb(file) {
  const zip = await openZip(file);
  const entry = zip.file('manifest.json');
  if (!entry) throw new Error('No es una extensión: falta manifest.json.');
  let m;
  try { m = JSON.parse(await entry.async('string')); } catch { throw new Error('El manifest.json no es JSON válido.'); }
  checkManifest(m);
  return {
    name: mcpName(m.name),
    displayName: m.display_name || m.name,
    version: m.version || '',
    description: m.description || '',
    author: m.author?.name || '',
    type: m.server?.type || '',
    tools: (m.tools || []).map((t) => t.name).filter(Boolean),
    userConfig: Object.entries(m.user_config || {}).map(([key, o]) => ({
      key, type: o.type || 'string', title: o.title || key, description: o.description || '',
      required: !!o.required, sensitive: !!o.sensitive, multiple: !!o.multiple,
      default: o.default, min: o.min, max: o.max,
    })),
  };
}

const sysDir = (name) => {
  const home = os.homedir();
  return { HOME: home, DESKTOP: path.join(home, 'Desktop'), DOCUMENTS: path.join(home, 'Documents'), DOWNLOADS: path.join(home, 'Downloads') }[name];
};

// Sustituye ${...} en un texto; los valores de lista solo se expanden si son el argumento entero
function subst(str, vars) {
  return String(str).replace(/\$\{([^}]+)\}/g, (all, k) => {
    const v = vars(k);
    if (v == null) return all; // desconocida: se deja tal cual
    return Array.isArray(v) ? v.join(' ') : String(v);
  });
}

// mcp_config del manifiesto -> { command, args, env } listo para add-json
export function resolveConfig(manifest, dir, values = {}, { hasNode = true, execPath = process.execPath } = {}) {
  const base = manifest.server.mcp_config;
  const over = base.platform_overrides?.[PLATFORM] || {};
  const cfg = {
    command: over.command ?? base.command,
    args: over.args ?? base.args ?? [],
    env: { ...(base.env || {}), ...(over.env || {}) },
  };
  const uc = manifest.user_config || {};
  const user = {};
  for (const [k, o] of Object.entries(uc)) {
    let v = values[k] !== undefined && values[k] !== '' ? values[k] : o.default;
    if (v === undefined) continue;
    if (typeof v === 'string') v = subst(v, sysDir); // p. ej. ${HOME} en un valor por defecto
    if (Array.isArray(v)) v = v.map((x) => subst(x, sysDir));
    if (typeof v === 'boolean') v = String(v);
    if (typeof v === 'number') v = String(v);
    user[k] = v;
  }
  const vars = (k) => {
    if (k === '__dirname') return dir;
    if (k === 'pathSeparator' || k === '/') return path.sep;
    if (k.startsWith('user_config.')) return user[k.slice(12)];
    return sysDir(k);
  };
  const args = [];
  for (const a of cfg.args) {
    const m = /^\$\{user_config\.([^}]+)\}$/.exec(a);
    if (m && Array.isArray(user[m[1]])) args.push(...user[m[1]].map(String));
    else {
      const s = subst(a, vars);
      args.push(a.includes('${__dirname}') && path.isAbsolute(s) ? path.normalize(s) : s); // sin \ y / mezcladas
    }
  }
  const env = {};
  for (const [k, v] of Object.entries(cfg.env)) {
    const s = subst(v, vars);
    if (/\$\{user_config\./.test(s)) continue; // opcional sin valor: no se pasa
    env[k] = s;
  }
  let command = subst(cfg.command, vars);
  // Sin node instalado, el propio Electron hace de node
  if (manifest.server.type === 'node' && command === 'node' && !hasNode) {
    command = execPath;
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  const out = { type: 'stdio', command, args };
  if (Object.keys(env).length) out.env = env;
  return out;
}

export function missingRequired(manifest, values = {}) {
  return Object.entries(manifest.user_config || {})
    .filter(([k, o]) => o.required && o.default === undefined && (values[k] === undefined || values[k] === '' || (Array.isArray(values[k]) && !values[k].length)))
    .map(([k, o]) => o.title || k);
}

let nodeChecked = null;
function nodeAvailable() {
  if (nodeChecked != null) return nodeChecked;
  try { execFileSync(PLATFORM === 'win32' ? 'where' : 'which', ['node'], { stdio: 'ignore', windowsHide: true, timeout: 5000 }); nodeChecked = true; } catch { nodeChecked = false; }
  return nodeChecked;
}

// Extrae el paquete y devuelve { name, config }; lo que hubiera de una versión anterior se sustituye
export async function installMcpb(file, root, values = {}) {
  const zip = await openZip(file);
  const manifest = checkManifest(JSON.parse(await zip.file('manifest.json').async('string')));
  const miss = missingRequired(manifest, values);
  if (miss.length) throw new Error(`Falta: ${miss.join(', ')}.`);
  const name = mcpName(manifest.name);
  const dir = path.join(root, name);
  const tmp = `${dir}.nuevo`;
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const [rel, entry] of Object.entries(zip.files)) {
    const dest = path.resolve(tmp, rel);
    if (!(dest + path.sep).startsWith(path.resolve(tmp) + path.sep) && dest !== path.resolve(tmp)) continue; // zip slip
    if (entry.dir) { fs.mkdirSync(dest, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, await entry.async('nodebuffer'));
    if (entry.unixPermissions & 0o111 && PLATFORM !== 'win32') try { fs.chmodSync(dest, 0o755); } catch {}
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
  return { name, displayName: manifest.display_name || manifest.name, config: resolveConfig(manifest, dir, values, { hasNode: nodeAvailable() }) };
}

export function removeMcpbDir(root, name) {
  const dir = path.resolve(root, mcpName(name));
  if (path.dirname(dir) !== path.resolve(root) || !fs.existsSync(path.join(dir, 'manifest.json'))) return;
  fs.rmSync(dir, { recursive: true, force: true });
}
