// Búsqueda en el texto de todas las conversaciones (Ctrl+H). Lee las transcripciones .jsonl en un
// worker para no bloquear el proceso principal: solo lo que escribes y lo que contesta Claude (sin la
// salida de las herramientas), con un índice en memoria que se rehace por archivo cuando cambia.
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import readline from 'node:readline';

const IDLE_MS = 15 * 60 * 1000; // sin buscar en este tiempo, el worker se cierra y suelta la memoria
const MAX_TEXT = 4 * 1024 * 1024; // por conversación

export function createSearch({ log = () => {} } = {}) {
  let w = null, seq = 0, idle = null;
  const pending = new Map();
  const failAll = (msg) => { for (const p of pending.values()) p.resolve({ hits: [], error: msg }); pending.clear(); };
  function worker() {
    if (w) return w;
    w = new Worker(new URL(import.meta.url), { workerData: { search: true } });
    w.unref();
    w.on('message', ({ id, hits, error }) => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (error) log(error);
      p.resolve({ hits: hits || [], error });
    });
    w.on('error', (err) => { log(err.message); failAll(err.message); });
    w.on('exit', () => { w = null; failAll('worker cerrado'); });
    return w;
  }
  // files: [{ file, mtime, size }]. Sin palabras solo pone el índice al día (al abrir el historial).
  function search(query, files) {
    clearTimeout(idle);
    idle = setTimeout(() => w?.terminate(), IDLE_MS);
    idle.unref?.();
    const id = ++seq;
    return new Promise((resolve) => {
      pending.set(id, { resolve });
      try { worker().postMessage({ id, query: String(query || ''), files }); } catch (err) { pending.delete(id); resolve({ hits: [], error: err.message }); }
    });
  }
  return { search, stop: () => w?.terminate() };
}

// ---------- Worker ----------
// Sin mayúsculas ni tildes y con la misma longitud que el original, para sacar el fragmento
const foldCache = new Map();
function fold(s) {
  return s.replace(/[^\x00-\x7f]/g, (ch) => {
    let f = foldCache.get(ch);
    if (f === undefined) { f = ch.normalize('NFD')[0].toLowerCase(); if (f.length !== 1) f = ch; foldCache.set(ch, f); }
    return f;
  }).toLowerCase();
}
const unwrapPasted = (s) => s.replace(/<pasted_content(?: id="[^"]*")?>\n?/g, '').replace(/\n?<\/pasted_content(?: id="[^"]*")?>/g, '');
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

async function extract(file) {
  const parts = [];
  let len = 0;
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (len > MAX_TEXT) break;
    // Las líneas de resultados de herramientas (a veces con imágenes en base64) no se analizan
    if (!line.startsWith('{') || line.includes('"tool_result"') || !/"type":"(user|assistant|custom-title)"/.test(line)) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    let t = '';
    if (o.type === 'custom-title') t = o.customTitle || '';
    else if (o.isSidechain || o.isMeta || o.isCompactSummary) continue;
    else if (o.type === 'user') { t = unwrapPasted(textOf(o.message?.content)).trim(); if (t.startsWith('<')) continue; }
    else if (o.type === 'assistant') t = textOf(o.message?.content);
    if (!t) continue;
    parts.push(t);
    len += t.length;
  }
  const text = parts.join('\n\n').slice(0, MAX_TEXT);
  return { text, folded: fold(text) };
}

function snippet(text, at, len) {
  const from = Math.max(0, at - 60), to = Math.min(text.length, at + len + 100);
  let s = text.slice(from, to).replace(/\s+/g, ' ').trim();
  if (from > 0) s = '…' + s.replace(/^\S*\s/, '');
  if (to < text.length) s = s.replace(/\s\S*$/, '') + '…';
  return s;
}

if (!isMainThread && workerData?.search) {
  const index = new Map(); // archivo -> { mtime, size, text, folded }
  let queue = Promise.resolve();
  parentPort.on('message', (msg) => { queue = queue.then(() => run(msg)); });
  async function run({ id, query, files }) {
    try {
      const keep = new Set(files.map((f) => f.file));
      for (const k of index.keys()) if (!keep.has(k)) index.delete(k);
      const words = fold(query).split(/\s+/).filter(Boolean);
      const hits = [];
      for (const f of files) {
        let e = index.get(f.file);
        if (!e || e.mtime !== f.mtime || e.size !== f.size) {
          try { e = { mtime: f.mtime, size: f.size, ...await extract(f.file) }; } catch { continue; }
          index.set(f.file, e);
        }
        if (!words.length || !words.every((w) => e.folded.includes(w))) continue;
        const at = e.folded.indexOf(words[0]);
        hits.push({ file: f.file, snippet: snippet(e.text, at, words[0].length) });
      }
      parentPort.postMessage({ id, hits });
    } catch (err) { parentPort.postMessage({ id, error: err.message }); }
  }
}
