// Lógica sin interfaz de la paleta (Ctrl+K) y la línea de tiempo, aparte para poder probarla (tests/).

// Sin tildes ni mayúsculas (mismo largo que el texto)
function foldPlain(t) {
  return [...String(t || '')].map((ch) => (ch.length === 1 ? ch.normalize('NFD')[0].toLowerCase()[0] || ch : ch)).join('');
}

// Puntuación de una entrada con lo escrito: todas las palabras tienen que estar, en cualquier orden. Vale más
// en el título que en la descripción y al empezar una palabra; también las iniciales («nv» → «Nueva ventana»)
function rankEntry(words, title, desc = '') {
  const t = foldPlain(title);
  const d = foldPlain(desc);
  const q = words.join(' ');
  if (!q) return 0;
  let score = t === q ? 60 : t.startsWith(q) ? 40 : 0;
  for (const w of words) {
    const at = t.indexOf(w);
    if (at >= 0) score += at === 0 || /[^\p{L}\p{N}]/u.test(t[at - 1]) || new RegExp(`[^\\p{L}\\p{N}]${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u').test(t) ? 20 : 10;
    else if (d.includes(w)) score += 4;
    else {
      const ini = (t.match(/[\p{L}\p{N}]+/gu) || []).map((x) => x[0]).join('');
      if (words.length !== 1 || w.length < 2 || !ini.startsWith(w)) return -1;
      score += 14;
    }
  }
  return score - Math.min(t.length, 200) * 0.02;
}

// Un tramo por mensaje del usuario: qué pidió, qué archivos cambió Claude y qué falló hasta el siguiente.
// Los errores llevan mensaje y bloque (i, j) para ir hasta ellos
const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const turnParts = new WeakMap(); // mensaje terminado -> lo suyo (no cambia)
function partsOf(m, i) {
  const known = turnParts.get(m);
  if (known && known.i === i) return known;
  const files = [];
  const errors = [];
  const visit = (b, j) => {
    if (b.type === 'error') errors.push({ i, j, text: b.text });
    if (b.type !== 'tool') return;
    const p = b.input?.file_path || b.input?.notebook_path;
    if (b.isError) errors.push({ i, j, tool: b.name, text: typeof b.result === 'string' ? b.result : '' });
    else if (p && EDITS.has(b.name) && b.result !== undefined && !files.includes(p)) files.push(p);
    b.children?.forEach((x) => visit(x, j)); // lo de un agente lleva a la ficha del agente
  };
  (m.blocks || []).forEach(visit);
  const out = { i, files, errors };
  if (m.done) turnParts.set(m, out);
  return out;
}
function timelineOf(messages) {
  const turns = [];
  messages.forEach((m, i) => {
    if (m.role === 'user') {
      if (m.auto) return;
      turns.push({ i, text: String(m.from ? m.from.map((p) => `«${p.title}»: ${p.text}`).join(' ') : m.text || '').trim() || (m.images?.length ? 'Imagen' : ''), files: [], errors: [] });
      return;
    }
    const t = turns.at(-1);
    if (!t) return;
    const p = partsOf(m, i);
    for (const f of p.files) if (!t.files.includes(f)) t.files.push(f);
    t.errors.push(...p.errors);
  });
  return turns;
}

// ---------- Panel de vistas previas ----------
// Una dirección de este equipo: lo único que se abre en el panel (lo demás, en el navegador)
const LOCAL_URL = /^https?:\/\/(localhost|127(\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0|[\w-]+\.localhost)(:\d+)?([/?#]|$)/i;
// 0.0.0.0 es «todas las direcciones» para el servidor; para verlo, localhost
const localUrl = (url) => String(url).replace(/^(https?:\/\/)0\.0\.0\.0(?=[:/?#]|$)/i, '$1localhost');

// Atajos de la app que valen con el foco dentro de un documento del panel. Los de editar y buscar (Ctrl+C, Z,
// B, F…) siguen siendo del documento. input: { key, control, meta, shift, alt } (before-input-event)
function appKey({ key, control, meta, shift, alt }, mac = false) {
  if (key === 'F1') return !control && !alt && !meta;
  if (alt || !(control || meta)) return false;
  const k = key.toLowerCase();
  if (k === 'tab') return control;
  if (mac ? !meta || control : !control || meta) return false;
  return shift ? /^[kjdefn]$/.test(k) : /^([kjptnw,1-9]|pageup|pagedown)$/.test(k);
}

// La pestaña del panel que se cierra al pasar de `max`: la que hace más que no se mira, nunca la que se ve,
// la que se acaba de abrir (keep) ni una con cambios sin guardar
function trimVictim(items, { max, active, keep, dirty }) {
  if (items.length <= max) return null;
  return items.filter((it) => it !== active && it !== keep && !dirty(it)).sort((a, b) => (a.seenAt || 0) - (b.seenAt || 0))[0] || null;
}

if (typeof module !== 'undefined') module.exports = { foldPlain, rankEntry, timelineOf, LOCAL_URL, localUrl, appKey, trimVictim };
