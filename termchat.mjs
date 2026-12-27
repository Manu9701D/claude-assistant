// Chat limpio sobre el `claude` de la terminal: la conversación se lee de su transcripción
// (~/.claude/projects/…/<sesión>.jsonl) y se pasa a mensajes con bloques (texto, razonamiento,
// herramientas) que pinta la interfaz; las preguntas y los permisos llegan por hooks HTTP y se
// contestan con los selectores de la app. Lo que se escribe en el chat se teclea en la terminal.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { PREVIEW_EXT, extOf } from './docview.mjs';
import { parseTeam } from './team.mjs';

const PROJECTS = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
const POLL_MS = 250; // mientras no se conoce el archivo o tras /clear; con fs.watch, solo de respaldo (×4)
const MAX_IMAGE = 2 * 1024 * 1024; // imágenes del historial que se enseñan (en base64)
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
const INTERRUPTED = 'Interrumpido. ¿Qué quieres que haga en su lugar?';
const MAX_FIELD = 6000;

// Recorta los campos largos para no mandar megas a la interfaz
function cap(value, max = MAX_FIELD) {
  if (typeof value === 'string') return value.length > max ? value.slice(0, max) + `\n… (${value.length - max} caracteres más)` : value;
  if (Array.isArray(value)) return value.map((v) => cap(v, max));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = cap(v, max);
    return out;
  }
  return value;
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n');
  return content == null ? '' : JSON.stringify(content);
}

// Lista de tareas como la de la terminal, a partir de TaskCreate / TaskUpdate
function applyTask(conv, t, structured) {
  const tasks = conv.tasks;
  if (t.name === 'TaskCreate') {
    const id = structured?.task?.id || String(t.result || '').match(/#(\d+)/)?.[1];
    if (id) tasks.push({ id: String(id), subject: t.input.subject, activeForm: t.input.activeForm, status: 'pending' });
  } else if (t.name === 'TaskUpdate') {
    const task = tasks.find((x) => x.id === String(t.input.taskId));
    if (!task) return;
    if (t.input.status === 'deleted') conv.tasks = tasks.filter((x) => x !== task);
    else Object.assign(task, Object.fromEntries(['status', 'subject', 'activeForm'].filter((k) => t.input[k]).map((k) => [k, t.input[k]])));
  }
}

// Texto de la opción «Sí, y no volver a preguntar…» de un permiso
function describeSuggestions(suggestions) {
  if (!suggestions?.length) return null;
  const rules = suggestions.flatMap((s) => s.rules || []);
  if (rules.length) {
    const r = rules[0];
    const what = r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName;
    return `Sí, y no volver a preguntar por ${what}`;
  }
  const mode = suggestions.find((s) => s.type === 'setMode');
  if (mode?.mode === 'acceptEdits') return 'Sí, y aceptar ediciones el resto de la sesión';
  const dirs = suggestions.find((s) => s.type === 'addDirectories');
  if (dirs) return `Sí, y permitir acceso a ${dirs.directories?.[0] || 'esa carpeta'}`;
  return 'Sí, y no volver a preguntar';
}

const between = (text, tag) => {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text);
  return m ? m[1] : null;
};
const clean = (s) => String(s || '').replace(ANSI, '').trim();
// Documentos que una herramienta puede crear o cambiar: el archivo de Write/Edit y las rutas con una
// extensión que se pueda ver (docx, xlsx, pdf, html…) en un comando o en el script que se escribe
const SCRIPT_EXT = /\.(py|js|mjs|cjs|ts|ps1|psm1|sh|bash|rb|r|bat|cmd)$/i;
const DOC_EXT = [...PREVIEW_EXT].join('|');
const QUOTED_DOC = new RegExp(`(["'\`])([^"'\`\\n]{1,400}?\\.(?:${DOC_EXT}))\\1`, 'gi');
const BARE_DOC = new RegExp(`(?:^|[\\s=(>])((?:[A-Za-z]:)?[^\\s"'\`<>|;,()=]{1,400}?\\.(?:${DOC_EXT}))(?=$|[\\s"'\`);,|&])`, 'gi');
const ABS_PATH = /(?<![\w:/.\\-])(?:[A-Za-z]:[\\/]|~[\\/]|\/)[^\s"'`<>|;,()=$*?]*/g;
const absolute = (p) => {
  if (/^~[\\/]/.test(p)) return path.join(os.homedir(), p.slice(2));
  if (process.platform === 'win32' && /^\/[a-z](\/|$)/i.test(p)) return `${p[1].toUpperCase()}:${p.slice(2) || '\\'}`;
  return p;
};
// Lo que no es un documento para el usuario, aunque Claude lo toque: lo de las carpetas temporales
// (capturas de comprobación, borradores del scratchpad, imágenes pegadas) y los HTML de una aplicación
// o web (cargan sus scripts de la carpeta del proyecto: fuera de ella salen en blanco) o plantillas
const TEMP_DIRS = [...new Set([os.tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp', '/var/tmp', '/private/tmp', '/private/var/folders'])]
  .flatMap((d) => { try { return [d, fs.realpathSync(d)]; } catch { return [d]; } }))]
  .map((d) => path.normalize(d).replace(/[\\/]+$/, '') + path.sep);
const sameCase = (s) => (process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s);
const fileKey = (f) => (process.platform === 'win32' ? f.toLowerCase() : f);
const sameFile = (a, b) => fileKey(String(a)) === fileKey(String(b));
const CLAUDE_DIR = path.normalize(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const LOCAL_SCRIPT = /<script\b[^>]*\bsrc\s*=\s*["']?(?!https?:|data:|blob:|\/\/)[^"'\s>]/i;
// Plantillas de servidor (Django, Jinja, Liquid…): {% … %}, o {{ … }} sin scripts (con ellos puede ser Vue)
const TEMPLATE = (s) => /\{%[\s\S]{0,200}?%\}/.test(s) || (!/<script\b/i.test(s) && /\{\{[\s\S]{0,200}?\}\}/.test(s));
export function isDocument(file) {
  const f = sameCase(path.normalize(file));
  if (TEMP_DIRS.some((d) => f.startsWith(sameCase(d)))) return false;
  if (!/\.html?$/i.test(file)) return true;
  let head = '';
  try {
    const fd = fs.openSync(file, 'r');
    try { const buf = Buffer.alloc(256 * 1024); head = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)); } finally { fs.closeSync(fd); }
  } catch { return false; }
  return !LOCAL_SCRIPT.test(head) && !TEMPLATE(head);
}

export function touchedFiles(name, input, cwd) {
  if (!input || typeof input !== 'object') return [];
  const out = new Set();
  // Un nombre suelto puede ser de la carpeta de la pestaña o de otra a la que se entra (cd "C:/…"):
  // se prueba con todas las que salen; solo cuenta el que luego cambia de verdad
  const bases = new Set(cwd ? [cwd] : []);
  // Rutas de red (\\equipo\…) solo si las nombra Write/Edit: sacadas de un comando suelen ser trozos
  // mal cortados, y comprobarlas bloquea el proceso principal segundos mientras Windows busca ese equipo
  const add = (p, net = false) => {
    p = String(p || '').trim().replace(/^file:\/\/\/?/i, '');
    if (!p || p.includes('://') || /[*?<>|$]/.test(p) || !PREVIEW_EXT.has(extOf(p))) return;
    p = absolute(p);
    for (const f of path.isAbsolute(p) ? [p] : [...bases].map((b) => path.join(b, p))) {
      const n = path.normalize(f);
      if (!/[\\/](node_modules|\.git)[\\/]/.test(n) && (net || !/^[\\/]{2}/.test(n))) out.add(n);
    }
  };
  const scan = (s) => {
    s = String(s || '').slice(0, 20000);
    for (const m of s.matchAll(ABS_PATH)) {
      if (bases.size >= 8) break;
      const p = absolute(m[0].replace(/[\\/]+$/, ''));
      if (p.length > 3 && path.isAbsolute(p)) bases.add(extOf(p) ? path.dirname(p) : p);
    }
    for (const m of s.matchAll(QUOTED_DOC)) add(m[2]);
    for (const m of s.replace(QUOTED_DOC, ' ').matchAll(BARE_DOC)) add(m[1]);
  };
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) {
    add(input.file_path || input.notebook_path, true);
    if (name === 'Write' && SCRIPT_EXT.test(String(input.file_path || ''))) {
      bases.add(path.dirname(path.resolve(cwd || '.', absolute(String(input.file_path)))));
      scan(input.content);
    }
  } else if (name === 'Bash' || name === 'PowerShell') scan(input.command);
  return [...out];
}

// Lo pegado llega envuelto en <pasted_content id="…">…</pasted_content id="…"> (marcas de Claude Code para el modelo): en el chat, solo el texto
export const unwrapPasted = (s) => String(s || '').replace(/<pasted_content(?: id="[^"]*")?>\n?/g, '').replace(/\n?<\/pasted_content(?: id="[^"]*")?>/g, '').trim();

/**
 * @param {object} o
 * @param {(event, payload) => void} o.emit  eventos para la interfaz (conv:update, prompt:new…)
 * @param {(id, data) => void} o.write  teclear en la terminal de la pestaña
 * @param {(conv) => { max, compactAt } | null} [o.ctxLimits]  ventana de contexto y umbral de compactado
 */
export function createTermChat({ emit, write, ctxLimits = () => null, onSession = () => {}, trim = () => null }) {
  const token = crypto.randomBytes(16).toString('hex');
  const tabs = new Map(); // id -> estado (ver attach)
  let port = 0;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const id = url.pathname.split('/')[2];
    if (url.searchParams.get('k') !== token || !tabs.has(id)) { res.writeHead(403).end(); return; }
    const body = []; // en trozos: un carácter puede llegar partido entre dos
    req.on('data', (d) => body.push(d));
    req.on('end', () => {
      let input = {};
      try { input = JSON.parse(Buffer.concat(body).toString('utf8') || '{}'); } catch {}
      onHook(tabs.get(id), input, res);
    });
  });
  server.requestTimeout = 0;
  server.listen(0, '127.0.0.1', () => { port = server.address().port; });

  // Hooks que se añaden al --settings de cada pestaña
  function hookSettings(id) {
    if (!port) return null;
    const hook = (timeout, matcher = '*') => [{ matcher, hooks: [{ type: 'http', url: `http://127.0.0.1:${port}/hook/${id}?k=${token}`, timeout }] }];
    return { PermissionRequest: hook(86400), UserPromptSubmit: hook(10), Stop: hook(10), Notification: hook(10), PostToolUse: hook(10, 'Bash|PowerShell') }; // el último, para las salidas largas (trim.mjs)
  }

  function attach(conv) {
    const t = {
      conv, file: null, offset: 0, rest: null, timer: null, flushTimer: null, clearAt: 0, drainTimer: null,
      cmds: [], // /model y /effort de los selectores, por teclear (ver command)
      ready: false, readyTimer: null, // Claude Code ya acepta mensajes (ha puesto su título)
      tmp: [], // imágenes pegadas (archivos temporales): se borran al cerrar la pestaña
      reply: null, tools: new Map(), keys: new Map(), usage: new Map(),
      toolAt: new Map(), // id de la herramienta -> índice de su mensaje (su resultado lo cambia)
      at: new Map(), lastUuid: null, // uuid de cada registro -> mensajes que había tras él (para seguir la rama tras /rewind)
      sent: null, sentLen: 0, dirty: Infinity, // lo último enviado a la interfaz, para mandar solo lo nuevo
      pending: new Map(), // promptId -> { res, toolName, key, suggestions, input }
      touch: new Map(), // id de la herramienta -> documentos que puede crear o cambiar (ver trackFiles)
      maybe: new Map(), // documento -> { since, mtime }: tras cada herramienta se mira si ha cambiado
      opened: [], // documentos que el usuario ha abierto a mano en el panel: se le cuentan a Claude con su siguiente mensaje
      base: new Map(), // archivo editado -> { backup, version }: la copia de antes que guarda Claude Code (file-history, la de /rewind)
    };
    tabs.set(conv.id, t);
    return t;
  }

  // ---------- Notificaciones a la interfaz ----------
  // Solo viajan los mensajes desde el primero que ha podido cambiar (from); la interfaz los empalma
  // con los que ya tiene. Una conversación larga no se copia entera cada 60 ms.
  function flush(t, now = false) {
    const send = () => {
      t.flushTimer = null;
      const { messages, ...rest } = t.conv;
      const from = messages === t.sent ? Math.max(0, Math.min(t.dirty, t.sentLen - 2, messages.length)) : 0;
      emit('conv:update', { convId: t.conv.id, conv: { ...rest, messages: messages.slice(from) }, from });
      t.sent = messages;
      t.sentLen = messages.length;
      t.dirty = Infinity;
    };
    if (now) { clearTimeout(t.flushTimer); send(); return; }
    if (!t.flushTimer) t.flushTimer = setTimeout(send, 60);
  }

  // ---------- Transcripción ----------
  function findTranscript(id) {
    try {
      for (const d of fs.readdirSync(PROJECTS)) {
        const f = path.join(PROJECTS, d, `${id}.jsonl`);
        if (fs.existsSync(f)) return f;
      }
    } catch {}
    return null;
  }

  function setTranscript(t, file) {
    if (!file || file === t.file) return;
    const first = !t.file;
    t.file = file;
    // Avisos del sistema de archivos: lo nuevo se lee al momento sin mirar el archivo cada 250 ms
    t.watcher?.close();
    try {
      t.watcher = fs.watch(file, () => { if (!t.readSoon) t.readSoon = setTimeout(() => { t.readSoon = null; if (t.timer) read(t); }, 15); });
      t.watcher.on('error', () => { t.watcher?.close(); t.watcher = null; });
    } catch { t.watcher = null; }
    // Tras /clear Claude Code sigue en otra sesión: es la que hay que retomar al reiniciar
    t.conv.sessionId = path.basename(file, '.jsonl');
    onSession(t.conv, t.conv.sessionId);
    t.offset = 0;
    t.rest = null;
    // /clear: sesión nueva en la misma pestaña, el chat empieza de cero
    if (!first) {
      t.conv.messages = [];
      t.conv.tasks = [];
      t.turnFiles = null;
      t.conv.context = null;
      t.reply = null;
      t.tools.clear();
      t.toolAt.clear();
      t.keys.clear();
      t.conv.files = [];
      t.touch.clear();
      t.maybe.clear();
      t.base.clear();
    }
    t.at.clear();
    t.lastUuid = null;
    read(t);
  }

  // /clear no avisa por ningún hook: la sesión nueva se busca en la misma carpeta (un .jsonl
  // reciente que empiece por ese /clear y que no sea de otra pestaña)
  function findCleared(t) {
    if (Date.now() - t.clearAt > 20000) { t.clearAt = 0; return; }
    const dir = path.dirname(t.file);
    const taken = new Set([...tabs.values()].map((x) => x.file));
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')); } catch { return; }
    for (const n of names) {
      const file = path.join(dir, n);
      if (taken.has(file)) continue;
      try {
        // (algunos sistemas de archivos de Linux no dan la fecha de creación: birthtimeMs llega a 0)
        const st = fs.statSync(file);
        if ((st.birthtimeMs || st.ctimeMs) < t.clearAt - 2000) continue;
        if (!/<command-name>\/(clear|reset|new)<\/command-name>/.test(fs.readFileSync(file, 'utf8').slice(0, 20000))) continue;
      } catch { continue; }
      t.clearAt = 0;
      setTranscript(t, file);
      return;
    }
  }

  // Lo nuevo, si lo hay: mirar el archivo no bloquea la app aunque el disco (o el antivirus) tarde
  function poll(t) {
    if (!t.file || t.clearAt) { read(t); return; }
    if (t.polling) return;
    t.polling = true;
    fs.stat(t.file, (err, st) => {
      t.polling = false;
      if (!err && t.timer && st.size !== t.offset) read(t);
    });
  }

  function read(t) {
    if (!t.file) { setTranscript(t, findTranscript(t.conv.sessionId || t.conv.id)); return; }
    if (t.clearAt) findCleared(t);
    let size;
    try { size = fs.statSync(t.file).size; } catch { return; }
    if (size < t.offset) { t.offset = 0; t.rest = null; }
    if (size === t.offset) return;
    const fd = fs.openSync(t.file, 'r');
    let buf = Buffer.alloc(size - t.offset);
    try { fs.readSync(fd, buf, 0, buf.length, t.offset); } finally { fs.closeSync(fd); }
    t.offset = size;
    // Solo líneas enteras; lo que queda a medias se guarda en bytes (un acento partido en dos lecturas saldría �)
    if (t.rest) buf = Buffer.concat([t.rest, buf]);
    const end = buf.lastIndexOf(10) + 1;
    t.rest = end < buf.length ? Buffer.from(buf.subarray(end)) : null;
    if (!end) return;
    const lines = buf.toString('utf8', 0, end).split('\n');
    let changed = false;
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (branch(t, rec)) changed = true;
      if (onRecord(t, rec) !== false) changed = true;
      if (rec.uuid && !rec.isSidechain) { t.at.set(rec.uuid, t.conv.messages.length); t.lastUuid = rec.uuid; }
    }
    if (changed) flush(t);
  }

  // Tras /rewind, Claude Code sigue en el mismo .jsonl: el siguiente mensaje cuelga de un registro
  // anterior (parentUuid) y lo que había después queda en otra rama. El chat sigue la rama nueva.
  function branch(t, rec) {
    if (rec.type !== 'user' || rec.isSidechain || rec.isMeta || rec.isCompactSummary || !('parentUuid' in rec)) return false;
    const content = rec.message?.content;
    if (Array.isArray(content) ? content.some((b) => b.type === 'tool_result') : typeof content !== 'string') return false;
    const parent = rec.parentUuid;
    if (parent === t.lastUuid || !t.at.size) return false;
    const cut = parent ? t.at.get(parent) : 0;
    if (cut === undefined || cut >= t.conv.messages.length) return false;
    // Solo si se descarta algún mensaje tuyo (si no, no es otra rama)
    if (!t.conv.messages.slice(cut).some((m) => m.role === 'user')) return false;
    truncate(t, cut);
    return true;
  }

  function truncate(t, cut) {
    // Lo que se descarta es una versión anterior del mensaje que venga a ocupar su sitio
    // (como las ramas de claude.ai: «‹ 1/2 ›»); se guarda colgada de él
    const tail = t.conv.messages.slice(cut);
    if (tail[0]?.role === 'user') {
      const { prev = [], ...first } = tail[0];
      t.branchAt = { at: cut, prev: [...prev, [first, ...tail.slice(1)]].slice(-10) };
    }
    t.conv.messages = t.conv.messages.slice(0, cut);
    for (const [k, i] of t.toolAt) if (i >= cut) { t.toolAt.delete(k); t.tools.delete(k); t.keys.delete(k); }
    closeReply(t);
    t.reply = null;
  }

  // /rewind desde el chat: vuelve ya al punto anterior a ese mensaje (la transcripción no cambia
  // hasta que se envía otro, y entonces branch() llega al mismo sitio)
  function rewind(id, msgId) {
    const t = tabs.get(id);
    const i = t ? t.conv.messages.findIndex((m) => m.role === 'user' && m.id === msgId) : -1;
    if (i < 0) return false;
    truncate(t, i);
    flush(t, true);
    return true;
  }

  function ensureReply(t) {
    const last = t.conv.messages.at(-1);
    if (last?.role === 'assistant' && !last.done) return (t.reply = last);
    t.reply = { role: 'assistant', blocks: [], done: false };
    t.usage.clear();
    t.conv.messages.push(t.reply);
    return t.reply;
  }

  function closeReply(t) {
    const last = t.conv.messages.at(-1);
    if (last?.role === 'assistant') last.done = true;
  }

  function addUser(t, text, images = [], extra = {}) {
    closeReply(t);
    if (t.branchAt?.at === t.conv.messages.length) extra = { ...extra, prev: t.branchAt.prev };
    t.branchAt = null;
    const from = parseTeam(text); // llegado de otra pestaña (team.mjs)
    t.conv.messages.push({ role: 'user', id: crypto.randomUUID(), text, images, ...(from ? { from } : {}), ...extra });
    // Lo que estaba en la cola ya lo ha recogido Claude (si Claude Code lo ha retocado, p. ej. una imagen
    // como [Image #1], es el primero de los que ya tenía en su cola)
    const q = t.conv.queue;
    let i = q.findIndex((m) => m.text.trim() === text.trim());
    if (i < 0) i = q.findIndex((m) => m.sent);
    if (i >= 0) { q.splice(i, 1); setTimeout(() => pump(t), 0); }
    ensureReply(t);
  }

  function note(t, text, icon) {
    if (text) ensureReply(t).blocks.push({ type: 'note', text: cap(text, 3000), icon });
  }

  // Texto de un mensaje de usuario o de un comando local
  function onText(t, text) {
    if (text.includes('<command-name>')) {
      const name = clean(between(text, 'command-name'));
      const args = clean(between(text, 'command-args'));
      // /clear empieza una conversación nueva: el chat se queda en blanco
      if (name.replace(/^\//, '') === 'clear') { t.conv.messages = []; t.conv.tasks = []; t.conv.context = null; t.reply = null; return; }
      addUser(t, [name.startsWith('/') ? name : `/${name}`, args].filter(Boolean).join(' '));
      return;
    }
    const out = between(text, 'local-command-stdout') ?? between(text, 'local-command-stderr');
    // La app devuelve el predeterminado que /model y /effort guardan (main.mjs, keepClaudeDefaults)
    if (out !== null) { note(t, clean(out).replace(/ and saved as your default for new sessions/, ' (solo en esta pestaña)')); return; }
    if (text.includes('<bash-input>')) { addUser(t, `! ${clean(between(text, 'bash-input'))}`); return; }
    const so = between(text, 'bash-stdout');
    if (so !== null) {
      const res = [clean(so), clean(between(text, 'bash-stderr'))].filter(Boolean).join('\n');
      const prev = t.conv.messages.at(-2);
      ensureReply(t).blocks.push({ type: 'tool', id: crypto.randomUUID(), name: 'Bash', input: { command: prev?.text?.replace(/^! /, '') || '' }, result: cap(res) });
      return;
    }
    if (text.startsWith('<task-notification>')) { taskDone(t, text); return; }
    if (text.startsWith('<system-reminder>')) return;
    if (text.startsWith('[Request interrupted by user')) { interrupted(t); return; }
    addUser(t, unwrapPasted(text));
  }

  // Aviso de que ha acabado algo en segundo plano (Claude Code: «Background command … completed»)
  function taskDone(t, text) {
    const id = clean(between(text, 'task-id') || '');
    const status = clean(between(text, 'status') || '');
    const summary = clean(between(text, 'summary') || '');
    const task = t.conv.background?.find((x) => x.id === id);
    if (task) t.conv.background = t.conv.background.filter((x) => x !== task);
    const label = task?.label || /"(.+)"/.exec(summary)?.[1] || id;
    // Detenido desde /tasks: Claude Code lo da por fallido (el código de salida es el de matarlo)
    const code = task?.stopping ? null : /exit code (\d+)/.exec(summary)?.[1];
    const what = task?.agent || /agent/i.test(summary) ? 'Agente en segundo plano' : 'Comando en segundo plano';
    const verb = task?.stopping ? 'detenido' : { completed: 'terminado', failed: 'ha fallado', killed: 'detenido', stopped: 'detenido' }[status] || status || 'terminado';
    note(t, `${what} «${label}» ${verb}${code && code !== '0' ? ` (código ${code})` : ''}`, status === 'completed' && (!code || code === '0') ? 'check' : 'x');
  }

  function interrupted(t) {
    const r = ensureReply(t);
    if (r.blocks.at(-1)?.type !== 'interrupted') r.blocks.push({ type: 'interrupted', text: INTERRUPTED });
    r.done = true;
    settleAll(t);
  }

  function onRecord(t, rec) {
    if (rec.isSidechain) return false;
    const conv = t.conv;
    switch (rec.type) {
      case 'file-history-snapshot': {
        // Lo que Claude Code respalda antes de cambiar cada archivo: la versión más antigua es la de antes
        // de la sesión (o null si lo ha creado él). El panel compara con ella («Cambios»)
        for (const [key, v] of Object.entries(rec.snapshot?.trackedFileBackups || {})) {
          if (!v || typeof v !== 'object') continue;
          const full = path.normalize(path.isAbsolute(key) ? key : v.realParentDir ? path.join(v.realParentDir, path.basename(key)) : path.resolve(conv.cwd || '.', key));
          const k = fileKey(full);
          const old = t.base.get(k);
          if (!old || (v.version || 0) < old.version) t.base.set(k, { backup: v.backupFileName || null, version: v.version || 0 });
        }
        return false;
      }
      case 'permission-mode':
        if (rec.permissionMode) conv.permissionMode = rec.permissionMode;
        return true;
      case 'attachment': {
        const a = rec.attachment;
        // Escrito mientras trabajaba: Claude Code lo mete en el turno en curso y no sale en /rewind (queued)
        if (a?.type === 'queued_command' && a.origin?.kind === 'human' && typeof a.prompt === 'string') { addUser(t, unwrapPasted(a.prompt), [], { queued: true }); return true; }
        return false;
      }
      case 'system':
        if (rec.subtype === 'turn_duration') {
          const r = conv.messages.at(-1);
          if (r?.role === 'assistant') {
            let input = 0, cacheWrite = 0, cacheRead = 0, tokensOut = 0;
            for (const u of t.usage.values()) {
              input += u.input_tokens || 0; cacheWrite += u.cache_creation_input_tokens || 0;
              cacheRead += u.cache_read_input_tokens || 0; tokensOut += u.output_tokens || 0;
            }
            r.stats = { durationMs: rec.durationMs, input, cacheWrite, cacheRead, tokensOut };
            // Tarjeta «Resultados» bajo la respuesta: lo que se creó o cambió en este turno
            if (t.turnFiles?.size) r.files = [...t.turnFiles.values()].slice(0, 30);
            r.done = true;
          }
          t.turnFiles = null;
          settleAll(t);
          return true;
        }
        if (rec.subtype === 'compact_boundary') { note(t, 'Conversación compactada'); return true; }
        if (rec.subtype === 'local_command' && typeof rec.content === 'string') { onText(t, rec.content); return true; }
        if (rec.subtype === 'informational' && rec.content) { note(t, clean(rec.content)); return true; }
        return false;
      case 'user': {
        if (rec.isMeta || rec.isCompactSummary || rec.isVisibleInTranscriptOnly) return false;
        const content = rec.message?.content;
        if (typeof content === 'string') { onText(t, content); return true; }
        if (!Array.isArray(content)) return false;
        let text = '';
        const images = [];
        for (const b of content) {
          if (b.type === 'tool_result') onToolResult(t, b, rec.toolUseResult, rec.timestamp);
          else if (b.type === 'text') text += (text ? '\n' : '') + b.text;
          else if (b.type === 'image' && b.source?.type === 'base64' && b.source.data.length < MAX_IMAGE) {
            images.push(`data:${b.source.media_type};base64,${b.source.data}`);
          }
        }
        if (text.startsWith('[Request interrupted by user')) interrupted(t);
        else if (text.trim() || images.length) {
          if (text.includes('<command-name>') || text.includes('<local-command-stdout>')) onText(t, text);
          else if (text.startsWith('<task-notification>')) taskDone(t, text);
          else if (!text.startsWith('<system-reminder>')) addUser(t, text.replace(/\[Image #\d+\]\s*/g, '').trim(), images);
        }
        return true;
      }
      case 'assistant': {
        const msg = rec.message;
        if (!msg || !Array.isArray(msg.content)) return false;
        const r = ensureReply(t);
        if (msg.model === '<synthetic>') {
          const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
          if (text && text !== 'No response requested.') r.blocks.push({ type: rec.isApiErrorMessage ? 'error' : 'text', text });
          return true;
        }
        if (msg.id && msg.usage) { t.usage.set(msg.id, msg.usage); setContext(t, msg.usage); }
        for (const b of msg.content) {
          if (b.type === 'text' && b.text.trim()) r.blocks.push({ type: 'text', text: b.text });
          else if (b.type === 'thinking' && b.thinking?.trim()) r.blocks.push({ type: 'thinking', text: b.thinking });
          else if (b.type === 'tool_use') {
            if (b.name === 'TodoWrite') {
              conv.tasks = (b.input?.todos || []).map((x, i) => ({ id: String(i + 1), subject: x.content, activeForm: x.activeForm, status: x.status }));
            }
            const tool = { type: 'tool', id: b.id, name: b.name, input: cap(b.input) };
            t.tools.set(b.id, tool);
            t.toolAt.set(b.id, conv.messages.length - 1);
            t.keys.set(b.id, b.name + JSON.stringify(b.input));
            const docs = touchedFiles(b.name, b.input, conv.cwd);
            if (docs.length) t.touch.set(b.id, { docs, since: Date.parse(rec.timestamp || 0) || Date.now() });
            r.blocks.push(tool);
          }
        }
        return true;
      }
      default:
        return false;
    }
  }

  // Contexto ocupado: lo que entró en la última llamada al modelo (como el anillo del SDK)
  function setContext(t, u) {
    const used = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    const lim = ctxLimits(t.conv);
    if (!used || !lim?.max) return;
    t.conv.context = { used, max: lim.max, pct: Math.min(100, Math.round((used / lim.max) * 100)), compactAt: lim.compactAt ?? null };
  }

  function onToolResult(t, b, structured, timestamp) {
    const tool = t.tools.get(b.tool_use_id);
    if (!tool) return;
    t.dirty = Math.min(t.dirty, t.toolAt.get(b.tool_use_id) ?? 0);
    tool.result = cap(resultText(b.content));
    tool.isError = !!b.is_error;
    if (!tool.isError) applyTask(t.conv, tool, structured);
    // Comandos y agentes en segundo plano: siguen hasta su <task-notification>. Los de antes de
    // arrancar este Claude Code ya no corren (al salir los cierra). Solo lo lanzado aparte: los agentes
    // normales, que son parte de la respuesta, también devuelven su agentId
    const bg = !tool.isError && /running in background with ID: (\S+?)\.?(\s|$)|Async agent launched[\s\S]*?agentId: (\w+)/.exec(tool.result);
    if (bg && Date.parse(timestamp || 0) >= t.startedAt - 5000) {
      const id = bg[1] || bg[3];
      const label = tool.input?.description || tool.input?.command || tool.name;
      // Lo que se ve en /tasks: la salida del comando o la transcripción del agente
      const output = bg[1] ? /Output is being written to: (.+?\.output)/.exec(tool.result)?.[1]
        : t.file && path.join(path.dirname(t.file), path.basename(t.file, '.jsonl'), 'subagents', `agent-${id}.jsonl`);
      t.conv.background = [...(t.conv.background || []).filter((x) => x.id !== id), {
        id, label: cap(label, 200), agent: !bg[1], tool: tool.name,
        command: bg[1] ? cap(String(tool.input?.command || ''), 2000) : cap(String(tool.input?.prompt || ''), 2000),
        output: output || null, startedAt: Date.parse(timestamp || 0) || Date.now(),
      }];
    }
    const live = Date.parse(timestamp || 0) >= t.startedAt - 5000;
    if (!tool.isError && EDIT_TOOLS.has(tool.name)) noteEdit(t, structured?.filePath || tool.input?.file_path || tool.input?.notebook_path, live, structured?.type === 'create');
    trackFiles(t, b.tool_use_id, live);
    // Si el permiso se contestó en la terminal, la tarjeta sobra
    const key = t.keys.get(b.tool_use_id);
    for (const [pid, p] of t.pending) if (p.key === key) settle(t, pid, {});
  }

  // Documentos que Claude crea o cambia (Word, Excel, PDF, HTML…), para enseñarlos en el panel lateral sin
  // pulsar nada: los que nombra cada herramienta se apuntan y, tras cada resultado, entran en conv.files
  // los que han cambiado desde entonces (un script que escribe un Excel lo cambia en una herramienta
  // posterior). Al leer la historia solo se miran los de esa herramienta
  function trackFiles(t, toolId, live) {
    const touch = t.touch.get(toolId);
    t.touch.delete(toolId);
    if (touch) for (const f of touch.docs) {
      t.maybe.delete(f);
      t.maybe.set(f, { since: touch.since, mtime: 0 });
      if (t.maybe.size > 60) t.maybe.delete(t.maybe.keys().next().value);
    }
    for (const f of live ? [...t.maybe.keys()] : touch?.docs || []) {
      const m = t.maybe.get(f);
      let st;
      try { st = fs.statSync(f); } catch { continue; }
      const mtime = st.mtimeMs;
      if (mtime < m.since - 2000 || mtime === m.mtime) continue;
      if (!st.size) continue; // recién creado y aún vacío: se vuelve a mirar cuando tenga algo
      m.mtime = mtime;
      if (!isDocument(f)) continue;
      addFile(t, { path: f, at: mtime, live, doc: true }); // live: se acaba de cambiar (se abre solo)
      turnFile(t, f, {});
    }
  }

  // Al principio de conv.files (lo más reciente primero), sin perder lo que ya se sabía de él
  function addFile(t, entry) {
    const old = (t.conv.files || []).find((x) => sameFile(x.path, entry.path));
    t.conv.files = [{ ...old, ...entry, edit: !!(old?.edit || entry.edit), doc: !!(old?.doc || entry.doc), created: !!(old?.created || entry.created) },
      ...(t.conv.files || []).filter((x) => x !== old)].slice(0, 60);
  }

  // Archivos que Claude crea o cambia con Write/Edit, también código: el panel los lista («Cambiados en
  // esta conversación») y enseña sus cambios. No los de las carpetas temporales ni los de Claude Code
  function noteEdit(t, file, live, created) {
    if (!file || typeof file !== 'string') return;
    const f = path.normalize(path.resolve(t.conv.cwd || '.', file));
    const low = sameCase(f);
    if (TEMP_DIRS.some((d) => low.startsWith(sameCase(d))) || low.startsWith(sameCase(CLAUDE_DIR + path.sep))) return;
    if (/^[\\/]{2}/.test(f)) return; // en otro equipo: mirarlo bloquearía el proceso principal
    let at;
    try { at = fs.statSync(f).mtimeMs; } catch { return; } // ya no existe
    const doc = PREVIEW_EXT.has(extOf(f)) && isDocument(f);
    // Un documento lo abre trackFiles con su «live» si ha cambiado de verdad: aquí no se adelanta
    addFile(t, { path: f, at, live: false, edit: true, doc, created });
    turnFile(t, f, { edit: true, created });
  }

  // Archivos del turno en curso, para la tarjeta «Resultados» (los cierra turn_duration)
  function turnFile(t, f, { edit = false, created = false }) {
    t.turnFiles ||= new Map();
    const k = fileKey(f);
    const old = t.turnFiles.get(k);
    t.turnFiles.delete(k);
    t.turnFiles.set(k, { path: f, edit: !!(old?.edit || edit), created: !!(old?.created || created) });
  }

  // Versión de antes de la sesión de un archivo editado: { text }, { created } (no existía) o null (no se sabe)
  async function fileBase(id, file) {
    const t = tabs.get(id);
    const full = path.normalize(String(file || ''));
    if (!t?.file || !t.conv.sessionId) return null;
    const dir = path.join(path.dirname(path.dirname(path.dirname(t.file))), 'file-history', t.conv.sessionId);
    let backup = t.base.get(fileKey(full))?.backup;
    if (backup === undefined) {
      // Aún sin apuntar (Claude Code lo apunta con el mensaje siguiente), pero la copia ya está: se llama
      // <sha256 de la ruta, 16 cifras>@v<versión>, y la de versión más baja es la de antes de la sesión
      const hash = crypto.createHash('sha256').update(full).digest('hex').slice(0, 16);
      let names = [];
      try { names = await fs.promises.readdir(dir); } catch {}
      const v = names.filter((n) => n.startsWith(`${hash}@v`)).map((n) => Number(n.slice(hash.length + 2))).filter((n) => n > 0).sort((a, b) => a - b)[0];
      const known = (t.conv.files || []).find((x) => sameFile(x.path, full));
      if (known?.created) return { created: true }; // creado en esta sesión: no hay copia de antes
      if (!v) return null;
      backup = `${hash}@v${v}`;
    }
    if (!backup) return { created: true };
    const f = path.join(dir, backup);
    try {
      if ((await fs.promises.stat(f)).size > 5 * 1024 * 1024) return null;
      return { text: await fs.promises.readFile(f, 'utf8') };
    } catch { return null; }
  }

  // ---------- Hooks ----------
  function reply(res, out) {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out || {}));
  }

  function onHook(t, input, res) {
    if (input.transcript_path) setTranscript(t, input.transcript_path);
    const ev = input.hook_event_name;
    if (ev === 'PermissionRequest') return onPermission(t, input, res);
    if (ev === 'PostToolUse') return reply(res, trim(t.conv, input) || {});
    reply(res, ev === 'UserPromptSubmit' ? openedContext(t) : {});
    if (ev === 'UserPromptSubmit') {
      t.conv.busy = true;
      flush(t, true);
    } else if (ev === 'Stop') {
      // El último texto llega a la transcripción después de este hook: la respuesta la cierra turn_duration
      read(t);
      settleAll(t);
      flush(t, true);
    } else if (ev === 'Notification' && ['permission_prompt', 'elicitation_dialog'].includes(input.notification_type)) {
      // Un diálogo que el chat no sabe enseñar: que la interfaz pase a la terminal
      setTimeout(() => {
        if (!t.pending.size && !t.conv.prompts.length) emit('termchat:attention', { convId: t.conv.id, message: input.message || '' });
      }, 800);
    }
    return undefined;
  }

  // Como el <ide_opened_file> de Claude Code con un IDE conectado: Claude sabe qué tiene el usuario delante
  function openedContext(t) {
    if (!t.opened.length) return {};
    const additionalContext = t.opened.splice(0).map((f) => `<ide_opened_file>The user opened the file ${f} in the document panel next to the chat. This may or may not be related to the current task.</ide_opened_file>`).join('\n');
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } };
  }
  function noteOpened(id, files, open = true) {
    const t = tabs.get(id);
    if (!t || !Array.isArray(files)) return;
    const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
    files = files.map(String);
    t.opened = t.opened.filter((f) => !files.some((g) => same(f, g)));
    if (open) t.opened.push(...files);
  }

  function onPermission(t, input, res) {
    const name = input.tool_name;
    const toolInput = input.tool_input || {};
    const kind = name === 'AskUserQuestion' ? 'question' : name === 'ExitPlanMode' ? 'plan' : 'permission';
    const prompt = { id: crypto.randomUUID(), kind, toolName: name, input: cap(toolInput, 8000), terminal: true };
    const suggestions = input.permission_suggestions || [];
    if (kind === 'permission') {
      prompt.canAlways = !!suggestions.length;
      prompt.alwaysLabel = describeSuggestions(suggestions);
    }
    // El plan no admite respuesta por el hook: se contesta tecleando en su diálogo
    if (kind === 'plan') reply(res, {});
    t.pending.set(prompt.id, { res: kind === 'plan' ? null : res, toolName: name, key: name + JSON.stringify(toolInput), suggestions, input: toolInput });
    res.on('close', () => { if (!res.writableEnded && kind !== 'plan') settle(t, prompt.id, null); });
    t.conv.prompts.push(prompt);
    t.conv.busy = true;
    flush(t, true);
    emit('prompt:new', { convId: t.conv.id, kind, title: t.conv.title });
  }

  function settle(t, promptId, out) {
    const p = t.pending.get(promptId);
    if (!p) return;
    t.pending.delete(promptId);
    t.conv.prompts = t.conv.prompts.filter((x) => x.id !== promptId);
    if (p.res && out) reply(p.res, out);
    flush(t, true);
    if (t.conv.queue.length || t.cmds.length) t.drainTimer = setTimeout(() => pump(t), 500); // sin el diálogo, ya se puede teclear
  }
  function settleAll(t) { for (const id of [...t.pending.keys()]) settle(t, id, {}); }

  const decide = (decision) => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } });

  // Teclas con pausas, para que la interfaz de la terminal procese cada una
  function keys(id, seq) {
    let delay = 0;
    for (const k of seq) { setTimeout(() => write(id, k), delay); delay += 140; }
  }

  function respond(id, promptId, payload = {}) {
    const t = tabs.get(id);
    const p = t?.pending.get(promptId);
    const prompt = t?.conv.prompts.find((x) => x.id === promptId);
    if (!p || !prompt) return;
    if (prompt.kind === 'question') {
      if (payload.skip) return settle(t, promptId, decide({ behavior: 'deny', message: 'El usuario ha preferido no responder a las preguntas.' }));
      return settle(t, promptId, decide({ behavior: 'allow', updatedInput: { ...p.input, answers: payload.answers } }));
    }
    if (prompt.kind === 'plan') {
      // payload.option: número de la opción en el diálogo de la terminal
      const n = Math.max(1, Number(payload.option) || 1);
      const seq = Array(n - 1).fill('\x1b[B');
      if (payload.feedback?.trim()) seq.push(payload.feedback.trim().replace(/\r?\n/g, ' '));
      seq.push('\r');
      keys(id, seq);
      return settle(t, promptId, null);
    }
    if (payload.decision === 'allow') return settle(t, promptId, decide({ behavior: 'allow' }));
    if (payload.decision === 'always') {
      const mode = p.suggestions.find((s) => s.type === 'setMode')?.mode;
      if (mode) t.conv.permissionMode = mode;
      return settle(t, promptId, decide({ behavior: 'allow', updatedPermissions: p.suggestions }));
    }
    const fb = payload.feedback?.trim();
    return settle(t, promptId, decide({
      behavior: 'deny',
      message: fb ? `El usuario no lo permite y dice: ${fb}` : 'El usuario ha denegado el permiso.',
      interrupt: !fb,
    }));
  }

  // ---------- Ciclo de la pestaña ----------
  function start(id) {
    const t = tabs.get(id);
    if (!t || t.timer) return;
    // Lo que se envíe antes de que Claude Code esté listo espera en la cola (por si no llega el título, 15 s)
    t.ready = false;
    clearTimeout(t.readyTimer);
    t.readyTimer = setTimeout(() => markReady(t), 15000);
    t.startedAt = Date.now();
    t.conv.background = [];
    t.tick = 0;
    t.timer = setInterval(() => { if (t.watcher && !t.clearAt && ++t.tick % 4) return; poll(t); }, POLL_MS);
    read(t);
  }

  // Lee la conversación de una pestaña reabierta que aún no se ha mirado (sin lanzar Claude Code)
  function load(id) {
    const t = tabs.get(id);
    if (!t || t.timer || t.conv.messages.length || !t.conv.resume) return;
    try { read(t); } catch {}
  }

  // Claude Code no ha podido arrancar: se dice en el chat (lo que espera en la cola sigue ahí, con su ✕)
  function fail(id, text) {
    const t = tabs.get(id);
    if (!t) return;
    ensureReply(t).blocks.push({ type: 'error', text: cap(text, 3000) });
    closeReply(t);
    t.reply = null;
    flush(t, true);
  }

  // Claude Code espera una respuesta en su pantalla (p. ej. el aviso del acceso total): lo que se escriba
  // aguarda en la cola, porque su Intro contestaría a esa pregunta. Queda listo al poner su título
  function hold(id) {
    const t = tabs.get(id);
    if (!t) return;
    clearTimeout(t.readyTimer);
    clearTimeout(t.drainTimer);
    t.ready = false;
  }

  // Un diálogo de Claude Code que la interfaz ha visto en su pantalla y enseña como tarjeta (termDialog en
  // terminal.js): mientras siga ahí no se teclea nada, que lo contestaría
  function dialog(id, on, tell) {
    const t = tabs.get(id);
    if (!t) return;
    if (!!t.conv.asking !== !!on) {
      t.conv.asking = !!on;
      clearTimeout(t.drainTimer);
      if (!on && (t.conv.queue.length || t.cmds.length)) t.drainTimer = setTimeout(() => pump(t), 700);
      flush(t, true);
    }
    if (on && tell) emit('prompt:new', { convId: id, kind: 'screen', title: t.conv.title });
  }

  function stop(id) {
    const t = tabs.get(id);
    if (!t) return;
    clearInterval(t.timer);
    t.timer = null;
    t.ready = false;
    clearTimeout(t.readyTimer);
    read(t);
    settleAll(t);
    closeReply(t);
    t.conv.busy = false;
    t.conv.asking = false;
    // Lo que no llegó a leer Claude no se pierde: sale al volver a abrirse
    for (const m of t.conv.queue) m.sent = false;
    for (const c of t.cmds.splice(0)) c.done(false); // al relanzarse ya sale con su modelo y effort
    t.conv.background = [];
    flush(t, true);
  }

  // Estado del título de la terminal: ✳ en espera, un spinner mientras trabaja. El título
  // parpadea a ✳ entre herramientas, así que el fin solo cuenta si dura; la respuesta la
  // cierran Stop, turn_duration o una interrupción
  function setBusy(id, busy) {
    const t = tabs.get(id);
    if (!t) return;
    clearTimeout(t.idleTimer);
    if (!t.ready) markReady(t, !busy);
    if (busy) {
      if (t.conv.busy) return;
      t.conv.busy = true;
      return flush(t, true);
    }
    if (!t.conv.busy) return;
    t.idleTimer = setTimeout(() => {
      if (!tabs.has(id) || !t.conv.busy) return;
      t.conv.busy = false;
      read(t);
      emit('chat:done', { convId: id, title: t.conv.title });
      flush(t, true);
      pump(t);
    }, 1500);
  }

  // Lista para teclear: lo que esperaba en la cola sale (ver pump)
  function markReady(t, drainNow = true) {
    if (t.ready) return;
    t.ready = true;
    clearTimeout(t.readyTimer);
    if (drainNow) t.drainTimer = setTimeout(() => pump(t), 300);
  }

  // La cola, como en Claude Code: lo que se escribe mientras trabaja se teclea ya en su campo y Enter lo
  // deja en SU cola, que pasa al modelo en el siguiente hueco entre herramientas (queued_command) sin
  // cortar el turno, o como mensaje nuevo si acaba antes. Aquí sigue en la cola (sent) hasta que sale en
  // la transcripción (addUser). Esperan en la nuestra: lo escrito con un diálogo en pantalla (permiso,
  // pregunta, plan: se teclearía en él) o mientras arranca, y los comandos (/x, !), hasta que acabe
  const typedLater = (m) => /^[/!]/.test(m.text);
  const isJob = (m) => !!m.from?.some((p) => p.kind === 'Encargo');
  const isLoose = (m) => !m.sent && !typedLater(m) && !m.from; // lo de otras pestañas va suelto, con su cabecera
  const GAP = 900; // entre dos mensajes tecleados (más seguidos, Claude Code pierde el Enter del segundo)
  const IMG_TAIL = /\s*("[^"]*claude-assistant-[0-9a-f]{8}\.\w+"|\S*claude-assistant-[0-9a-f]{8}\.\w+)$/; // imagen de send
  const IMG_GAP = 400; // entre imágenes pegadas (Claude Code lee cada archivo antes de la siguiente)
  function pump(t) {
    clearTimeout(t.drainTimer);
    t.drainTimer = null;
    const q = t.conv.queue;
    if (!t.ready || !tabs.has(t.conv.id) || t.pending.size || t.conv.asking || t.clearing || !(q.length || t.cmds.length)) return;
    if (t.cmds.length) {
      const left = GAP - (Date.now() - (t.typedAt || 0));
      if (left > 0) { t.drainTimer = setTimeout(() => pump(t), left); return; }
      const c = t.cmds.shift();
      t.typedAt = Date.now() + 600; // puede preguntar «Switch model?»: lo siguiente espera algo más
      deliver(t, c.text);
      c.done(true);
      if (q.length || t.cmds.length) t.drainTimer = setTimeout(() => pump(t), GAP + 600);
      return;
    }
    if (!t.conv.busy && q.some((m) => m.sent)) {
      // Acabado el turno, Claude Code manda él solo lo de su cola; si no sale en la transcripción, se da por enviado
      t.drainTimer = setTimeout(() => {
        if (t.conv.busy || !tabs.has(t.conv.id)) return;
        t.conv.queue = t.conv.queue.filter((m) => !m.sent);
        flush(t, true);
        pump(t);
      }, 8000);
      return;
    }
    // Un encargo de otra pestaña espera a que acabe el turno, sin retener lo que escriba el usuario
    const next = q.find((m) => !m.sent && !(t.conv.busy && isJob(m)));
    if (!next || (t.conv.busy && typedLater(next))) return;
    const wait = GAP - (Date.now() - (t.typedAt || 0));
    if (wait > 0) { t.drainTimer = setTimeout(() => pump(t), wait); return; }
    if (t.conv.busy) next.sent = true;
    else q.splice(q.indexOf(next), 1);
    t.typedAt = Date.now();
    deliver(t, next.text);
    flush(t, true);
    if (q.some((m) => !m.sent && !(t.conv.busy && isJob(m)))) t.drainTimer = setTimeout(() => pump(t), t.conv.busy ? GAP : 3000);
  }

  // Teclea un mensaje en la terminal y lo envía con Enter
  function deliver(t, full) {
    const id = t.conv.id;
    // Al interrumpir antes de que responda, Claude Code devuelve el mensaje a su campo: sin vaciarlo, este se
    // pegaría detrás («hola?hola?»). Ctrl+U borra la línea y Retroceso la une a la anterior
    if (t.dirtyField && !t.conv.busy) {
      const n = t.dirtyField;
      t.dirtyField = 0;
      write(id, '\x15\x7f'.repeat(n));
      setTimeout(() => { if (tabs.has(id)) deliver(t, full); }, 150);
      return;
    }
    if (/^\/(clear|reset|new)\s*$/.test(full)) {
      // A veces la transcripción nueva no aparece hasta el siguiente mensaje: el chat se vacía ya
      t.clearAt = Date.now();
      t.conv.messages = [];
      t.conv.tasks = [];
      t.conv.files = [];
      t.conv.context = null;
      t.reply = null;
      flush(t, true);
    }
    // Las imágenes (rutas al final, ver send) se pegan antes y cada una sola: así Claude Code las adjunta
    // como [Image #n] (las versiones recientes no las sacan de en medio de un texto)
    const imgs = [];
    for (let m; (m = full.match(IMG_TAIL));) { imgs.unshift(m[1]); full = full.slice(0, m.index); }
    imgs.forEach((f, i) => setTimeout(() => write(id, `\x1b[200~${f}\x1b[201~`), i * IMG_GAP));
    const typeText = () => {
      // Los comandos (/x) y el modo bash (!) se teclean; el resto se pega para conservar los saltos de línea
      if (!imgs.length && /^[/!]/.test(full) && !full.includes('\n')) write(id, full);
      else if (full) write(id, `\x1b[200~${imgs.length ? ' ' : ''}${full}\x1b[201~`);
      setTimeout(() => write(id, '\r'), 120);
    };
    if (imgs.length) setTimeout(typeText, imgs.length * IMG_GAP); else typeText();
  }

  // Un comando de la app (/model, /effort), por delante de la cola y con la misma separación que los mensajes:
  // tecleado a la vez que uno, acababan en la misma línea. La promesa se cumple al teclearlo
  function command(id, text) {
    const t = tabs.get(id);
    if (!t) return Promise.resolve(false);
    const verb = text.split(' ')[0];
    t.cmds = t.cmds.filter((c) => c.text.split(' ')[0] !== verb || c.done(false)); // solo cuenta el último
    return new Promise((done) => { t.cmds.push({ text, done: (ok) => { done(ok); } }); pump(t); });
  }

  // Un mensaje del chat: se pega en la terminal y se envía con Enter
  function send(id, { text = '', images = [] } = {}) {
    const t = tabs.get(id);
    if (!t) return;
    // Las imágenes van a archivos temporales y se pega su ruta: Claude Code las adjunta
    const files = images.map(({ mediaType = '', data } = {}) => {
      const ext = mediaType.split('/')[1];
      if (!data || !ext) return null;
      const f = path.join(os.tmpdir(), `claude-assistant-${crypto.randomUUID().slice(0, 8)}.${ext === 'jpeg' ? 'jpg' : ext}`);
      fs.writeFileSync(f, Buffer.from(data, 'base64'));
      t.tmp.push(f);
      return /\s/.test(f) ? `"${f}"` : f;
    }).filter(Boolean);
    const full = [text, ...files].filter(Boolean).join(' ');
    if (!full) return;
    // Mientras trabaja (o mientras arranca, o justo tras otro: se pegaría en el mismo), a la cola (ver pump)
    if (t.conv.busy || !t.ready || t.pending.size || t.conv.asking || t.conv.queue.length || t.cmds.length || Date.now() - (t.typedAt || 0) < GAP) {
      const from = parseTeam(full);
      t.conv.queue.push({ id: crypto.randomUUID(), text: full, ...(from ? { from } : {}) });
      flush(t, true);
      pump(t);
      return;
    }
    t.typedAt = Date.now();
    deliver(t, full);
  }

  // Retira un mensaje de la cola: su texto vuelve al cuadro de texto. Si ya estaba en la de Claude Code,
  // ↑ sube toda su cola a su campo («Press up to edit queued messages»): se vacía (Ctrl+U borra la línea
  // y Retroceso la une a la anterior) y lo demás se vuelve a teclear
  function unqueue(id, uuid) {
    const t = tabs.get(id);
    const m = t?.conv.queue.find((x) => x.id === uuid);
    if (!m) return null;
    const typed = t.conv.queue.filter((x) => x.sent);
    t.conv.queue = t.conv.queue.filter((x) => x !== m);
    if (m.sent) {
      clearTimeout(t.drainTimer);
      clearTimeout(t.clearing);
      const lines = typed.reduce((n, x) => n + x.text.split('\n').length, 2);
      write(id, '\x1b[A');
      t.clearing = setTimeout(() => { // mientras, la cola no teclea (ver pump)
        t.clearing = null;
        if (!tabs.has(id)) return;
        write(id, '\x15\x7f'.repeat(Math.min(lines, 3000)));
        for (const x of t.conv.queue) x.sent = false;
        t.typedAt = Date.now();
        flush(t, true);
        pump(t);
      }, 400);
    }
    flush(t, true);
    return m.text;
  }

  // Tarea en segundo plano detenida desde /tasks: su <task-notification> la quita y lo dice en el
  // chat; si no llega, se quita igualmente
  function backgroundStopped(id, taskId) {
    const t = tabs.get(id);
    const task = t?.conv.background?.find((x) => x.id === taskId);
    if (!task) return;
    task.stopping = true;
    flush(t, true);
    setTimeout(() => {
      if (!t.conv.background?.includes(task)) return;
      t.conv.background = t.conv.background.filter((x) => x !== task);
      note(t, `Comando en segundo plano «${task.label}» detenido`, 'x');
      if (!t.conv.busy) closeReply(t);
      flush(t, true);
    }, 8000);
  }

  // Enviar ya (Ctrl+Enter): el ctrl+x ctrl+s de Claude Code, que corta el turno y manda ya su cola. Lo
  // que aún no estaba en ella se teclea antes, junto; con un diálogo en pantalla, Esc (sale al acabar)
  function sendNow(id) {
    const t = tabs.get(id);
    if (!t?.conv.queue.length || t.conv.asking) return false; // con un aviso en pantalla, lo contestaría
    clearTimeout(t.drainTimer);
    const loose = t.conv.queue.filter(isLoose);
    if (loose.length > 1) {
      loose[0].text = loose.map((m) => m.text).join('\n\n');
      t.conv.queue = t.conv.queue.filter((m) => !loose.includes(m) || m === loose[0]);
    }
    if (!t.conv.busy) pump(t);
    else if (t.pending.size) write(id, '\x1b');
    else {
      const go = () => {
        const m = t.conv.queue.find(isLoose);
        if (m) { m.sent = true; t.typedAt = Date.now(); deliver(t, m.text); flush(t, true); }
        setTimeout(() => { write(id, '\x18'); setTimeout(() => write(id, '\x13'), 100); }, m ? 500 : 0);
      };
      setTimeout(go, Math.max(0, GAP - (Date.now() - (t.typedAt || 0))));
    }
    flush(t, true);
    return true;
  }

  function interrupt(id) {
    const t = tabs.get(id);
    if (!t) return '';
    write(id, '\x1b');
    const asked = t.conv.messages.findLast((m) => m.role === 'user');
    t.dirtyField = Math.min(200, (asked?.text || '').split('\n').length + 2);
    // Lo que ya estaba en la cola de Claude Code lo manda él al cortar, como en la terminal; lo demás
    // vuelve al cuadro de texto
    clearTimeout(t.drainTimer);
    // (lo de otras pestañas no: sigue en la cola)
    const returned = t.conv.queue.filter((m) => !m.sent && !m.from).map((m) => m.text).filter(Boolean).join('\n\n');
    t.conv.queue = t.conv.queue.filter((m) => m.sent || m.from);
    flush(t, true);
    return returned;
  }

  function detach(id) {
    const t = tabs.get(id);
    if (!t) return;
    clearInterval(t.timer);
    t.watcher?.close();
    clearTimeout(t.readSoon);
    clearTimeout(t.flushTimer);
    clearTimeout(t.idleTimer);
    clearTimeout(t.drainTimer);
    clearTimeout(t.clearing);
    clearTimeout(t.readyTimer);
    for (const c of t.cmds.splice(0)) c.done(false);
    settleAll(t);
    for (const f of t.tmp) fs.rm(f, { force: true }, () => {});
    tabs.delete(id);
  }

  // Imágenes pegadas que quedaron de otras veces (la app se cerró con la pestaña abierta)
  try {
    const old = Date.now() - 24 * 3600e3;
    for (const n of fs.readdirSync(os.tmpdir())) {
      if (!/^claude-assistant-[0-9a-f]{8}\.\w+$/.test(n)) continue;
      const f = path.join(os.tmpdir(), n);
      if (fs.statSync(f).mtimeMs < old) fs.rmSync(f, { force: true });
    }
  } catch {}

  function close() {
    for (const id of [...tabs.keys()]) detach(id);
    server.close();
  }

  return { hookSettings, attach, load, start, stop, fail, hold, dialog, setBusy, command, send, sendNow, interrupt, rewind, unqueue, backgroundStopped, respond, noteOpened, fileBase, detach, close, has: (id) => tabs.has(id) };
}
