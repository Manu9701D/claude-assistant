// Salidas largas de la terminal (hook PostToolUse de termchat.mjs): Claude recibe el principio, los errores
// y el final, y la ruta del archivo con la salida entera, por si necesita el resto. Cada salida se queda en
// el contexto y se vuelve a leer en cada mensaje, así que las pocas muy largas son las que más gastan.
// No se toca lo que Claude pide leer a propósito (cat, sed -n, head…): recortarlo le haría pedirlo otra vez.
import fs from 'node:fs';
import path from 'node:path';

export const TRIM_MAX = 8000; // caracteres
const KEEP_MS = 7 * 86400000;
const ID = /^[\w-]{8,}$/;
const ERROR = /\b(?:error|errors|fail(?:ed|ure)?|fatal|panic|exception|traceback|denied|refused|not found|no such file|cannot|warn(?:ing)?|fallo|fallido|aviso)\b|✗|✖|\bnot ok\b/i;
const NO_ERROR = /\b(?:0|no|sin) (?:errors?|errores|fail(?:ed|ures?)?|fallos?|warnings?|avisos)\b/i;

const READERS = new Set(['cat', 'bat', 'type', 'nl', 'less', 'more', 'head', 'tail', 'get-content', 'gc', 'jq']);
/** La orden solo lee archivos (o un trozo elegido): lo que devuelve es lo que se quería leer */
export function isReading(command) {
  const cmd = String(command || '').replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, 'x'); // lo entrecomillado no cuenta
  const parts = cmd.split(/&&|\|\||[;\n]/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
  const work = parts.filter((s) => !/^(?:cd|echo|printf|export|set|pwd|true|ls|wc)\b|^\w+=\S*$/i.test(s));
  if (!work.length) return false;
  return work.every((s) => {
    if (/\|\s*(?:head|tail|select-object)\b/i.test(s)) return true; // ya lo ha acotado
    const [w, a] = s.split(/\s+/);
    return READERS.has(w.toLowerCase()) || (w === 'sed' && a === '-n') || (w === 'git' && /^(?:diff|show)$/.test(a || ''));
  });
}

/** Principio, líneas con errores del centro y final; null si cabe entera */
export function trimText(text, { max = TRIM_MAX, file = '' } = {}) {
  text = String(text ?? '');
  if (text.length <= max * 1.25) return null; // por poco no compensa
  const lines = text.split('\n');
  const long = Math.max(300, Math.floor(max / 8)); // una línea enorme (JSON, minificado) no se come el resto
  const cut = (s) => (s.length > long ? `${s.slice(0, long)}… (+${s.length - long} caracteres)` : s);
  let a = 0;
  for (let n = 0; a < lines.length; a++) { n += cut(lines[a]).length + 1; if (n > max * 0.4 && a) break; }
  let b = lines.length;
  for (let n = 0; b > a; b--) { n += cut(lines[b - 1]).length + 1; if (n > max * 0.35) break; }
  const errors = [];
  let size = 0, left = 0;
  for (let i = a; i < b; i++) {
    if (!ERROR.test(lines[i]) || NO_ERROR.test(lines[i])) continue;
    const l = `${i + 1}: ${cut(lines[i]).slice(0, 400)}`;
    if (size + l.length > max * 0.2) { left++; continue; }
    size += l.length + 1;
    errors.push(l);
  }
  const note = `[… Claude Assistant ha omitido ${b - a} de ${lines.length} líneas (${text.length} caracteres en total)${file ? `. Salida completa: ${file} (búscala con Grep o léela por partes si te hace falta)` : ''} …]`;
  const mid = errors.length ? `\n[Líneas omitidas con posibles errores o avisos${left ? `, las primeras ${errors.length} de ${errors.length + left}` : ''}:]\n${errors.join('\n')}\n[…]` : '';
  return [...lines.slice(0, a).map(cut), note + mid, ...lines.slice(b).map(cut)].join('\n');
}

export function createTrimmer({ dir, log = () => {} }) {
  let seq = 0;
  const folder = (id) => path.join(dir, id);
  // Solo carpetas reales de aquí dentro
  const drop = (p) => { try { if (!fs.lstatSync(p).isSymbolicLink()) fs.rmSync(p, { recursive: true, force: true }); } catch {} };
  const forget = (id) => { if (ID.test(id)) drop(folder(id)); };
  function clean(now = Date.now()) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) try { if (now - fs.statSync(folder(n)).mtimeMs > KEEP_MS) forget(n); } catch {}
  }
  /** Respuesta para el hook PostToolUse de Bash o PowerShell, o null para dejarla como está */
  function hook(id, input) {
    const r = input?.tool_response;
    if (!ID.test(id) || !r || typeof r !== 'object' || typeof r.stdout !== 'string' || r.isImage || r.interrupted) return null;
    if (r.persistedOutputPath || r.backgroundTaskId) return null; // Claude Code ya la ha guardado aparte
    const command = input.tool_input?.command || '';
    if (r.stdout.length <= TRIM_MAX * 1.25 || command.includes(path.basename(dir)) || isReading(command)) return null;
    try {
      fs.mkdirSync(folder(id), { recursive: true });
      const file = path.join(folder(id), `${Date.now().toString(36)}-${++seq}.txt`);
      fs.writeFileSync(file, r.stdout);
      const stdout = trimText(r.stdout, { file });
      return stdout && { out: { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { ...r, stdout } } }, saved: r.stdout.length - stdout.length };
    } catch (e) { log(e.message); return null; } // sin sitio donde guardarla, entera
  }
  return { hook, forget, clean, dir };
}
