// Lo que se ve en el panel lateral (docview.mjs lo sirve; app.js lo pinta en <webview partition="vista-previa">):
// - Qué puede hacer cada página: solo direcciones de este equipo, sin cámara, micrófono, ubicación ni avisos.
//   Un enlace a otro documento se abre en el panel; uno de internet, en el navegador (si lo ha pulsado alguien).
// - Los atajos de la app con el foco dentro del documento.
// - La herramienta MCP vista_previa: abrir una página o un archivo, saber si falla y, si se pide, verlo.
import { BrowserWindow, session } from 'electron';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { PREVIEW_EXT, extOf } from './docview.mjs';

const { LOCAL_URL, localUrl, appKey } = createRequire(import.meta.url)('./renderer/pure.js');
export const PREVIEW_PARTITION = 'vista-previa';
const ALLOW = new Set(['clipboard-sanitized-write', 'fullscreen', 'pointerLock']);

// Sin cámara, micrófono, ubicación ni notificaciones
export function lockPermissions(partition) {
  const ses = session.fromPartition(partition);
  ses.setPermissionRequestHandler((_wc, perm, cb) => cb(ALLOW.has(perm)));
  ses.setPermissionCheckHandler((_wc, perm) => ALLOW.has(perm));
}

// Lo que se puede cargar en el panel
export const canLoad = (url) => LOCAL_URL.test(url);

// Un servidor de desarrollo con https usa un certificado propio: en este equipo vale
function trustLocal(wc) {
  wc.on('certificate-error', (ev, url, _err, _cert, cb) => {
    if (!LOCAL_URL.test(url)) return;
    ev.preventDefault();
    cb(true);
  });
}

// Qué contesta una dirección de este equipo: { status } o { error }
function ask(url, hops = 0) {
  return new Promise((resolve) => {
    const req = (url.startsWith('https:') ? https : http).get(url, { rejectUnauthorized: false, timeout: 4000, headers: { accept: 'text/html,*/*' } }, (res) => {
      res.destroy();
      const to = res.statusCode >= 300 && res.statusCode < 400 && res.headers.location;
      const next = to && new URL(to, url).href;
      if (next && LOCAL_URL.test(next) && hops < 5) ask(next, hops + 1).then(resolve);
      else resolve({ status: res.statusCode });
    });
    req.on('timeout', () => { req.destroy(); resolve({ error: 'tiempo', slow: true }); });
    req.on('error', (e) => resolve({ error: e.code || e.message }));
  });
}

export function createPreview({ docView, send, openExternal, tabOf }) {
  function guestCreated(guest, host) {
    const toHost = (ch, data) => { if (!host.isDestroyed()) host.send(ch, { wcId: guest.id, ...data }); };
    trustLocal(guest);
    // Ctrl + rueda (o pellizco) y Ctrl++/-/0 dentro del documento: lo amplía el panel (applyArtZoom en app.js)
    const zoom = (step) => toHost('art:zoom', { step });
    // (un paso cada 60 ms: un panel táctil, o una sola muesca a veces, lo pide varias veces seguidas)
    let wheelAt = 0;
    guest.on('zoom-changed', (_e, dir) => {
      const now = Date.now();
      if (now - wheelAt < 60) return;
      wheelAt = now;
      zoom(dir === 'in' ? 1 : -1);
    });
    // ¿Lo ha hecho alguien o lo hace la página sola?
    let inputAt = 0;
    guest.on('input-event', (_e, input) => { if (/^(mouseDown|mouseUp|rawKeyDown|keyDown|gestureTap|touchStart|touchEnd)$/.test(input.type)) inputAt = Date.now(); });
    guest.on('before-input-event', (ev, input) => {
      if (input.type !== 'keyDown') return;
      if ((input.control || input.meta) && !input.alt && /^[-+=0]$/.test(input.key)) {
        ev.preventDefault();
        zoom(input.key === '0' ? 0 : input.key === '-' ? -1 : 1);
      } else if (appKey(input, process.platform === 'darwin')) {
        ev.preventDefault();
        toHost('art:key', { key: input.key, code: input.code, ctrlKey: input.control, metaKey: input.meta, shiftKey: input.shift, altKey: input.alt });
      }
    });

    // Un enlace: aquí mismo (true), en otra pestaña del panel o en el navegador
    const follow = (url) => {
      const cur = docView.fileOf(guest.getURL());
      const doc = docView.fileOf(url, !!cur?.view);
      if (doc) {
        if (cur && doc.file === cur.file && doc.view === cur.view) return true;
        // Desde una página HTML, sus páginas e imágenes se ven ahí; lo demás (y todo desde un Markdown), en el panel
        if (cur && !cur.view && /^(|html?|svg|png|jpe?g|gif|webp|avif|ico|bmp)$/.test(extOf(doc.file))) return true;
        toHost('preview:open', { file: doc.file, hash: doc.hash });
        return false;
      }
      if (LOCAL_URL.test(url)) return true;
      if (/^(https?|mailto):/i.test(url) && Date.now() - inputAt < 3000) openExternal(url);
      return false;
    };
    guest.setWindowOpenHandler(({ url }) => {
      if (/^(https?|mailto):/i.test(url) && Date.now() - inputAt < 3000 && follow(url)) guest.loadURL(localUrl(url)).catch(() => {});
      return { action: 'deny' };
    });
    guest.on('will-navigate', (ev, url) => { if (!follow(url)) ev.preventDefault(); });
  }

  // Captura en una ventana aparte que no se ve (la del panel puede estar tapada, y entonces no hay nada pintado)
  async function shoot(url, width) {
    const w = new BrowserWindow({
      show: false, width, height: Math.round(Math.max(600, Math.min(900, width * 0.75))), useContentSize: true, frame: false, skipTaskbar: true,
      webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, partition: PREVIEW_PARTITION, spellcheck: false },
    });
    const wc = w.webContents;
    const errors = [];
    try {
      wc.setAudioMuted(true);
      trustLocal(wc);
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-navigate', (ev, to) => { if (!LOCAL_URL.test(to)) ev.preventDefault(); });
      wc.on('console-message', (ev) => { if (ev.level === 'error' && errors.length < 10) errors.push(String(ev.message).slice(0, 300)); });
      await Promise.race([
        wc.loadURL(url).catch((e) => { if (e.code !== 'ERR_ABORTED') throw e; }),
        new Promise((r) => setTimeout(r, 15000)),
      ]);
      await new Promise((r) => setTimeout(r, 900)); // lo que pinta al terminar de cargar
      const img = await wc.capturePage();
      if (img.isEmpty()) throw new Error('la página no ha pintado nada');
      return { png: (img.getSize().width > 1400 ? img.resize({ width: 1400 }) : img).toPNG(), errors };
    } finally { if (!w.isDestroyed()) w.destroy(); }
  }

  // El archivo que pide Claude, desde la carpeta de su pestaña
  function fileFor(name, cwd) {
    const file = path.resolve(cwd || '.', name);
    let st;
    try { st = fs.statSync(file); } catch { throw new Error(`No existe ${file}.`); }
    if (!st.isFile()) throw new Error(`${file} es una carpeta: indica el archivo.`);
    return file;
  }
  // La captura enseña el contenido a Claude: solo de su carpeta, como lo que lee sin pedir permiso
  function within(file, cwd) {
    try {
      const rel = path.relative(fs.realpathSync(cwd), fs.realpathSync(file));
      return !!rel && !path.isAbsolute(rel) && !rel.split(path.sep).some((p) => p.startsWith('.'));
    } catch { return false; }
  }

  const tool = {
    name: 'vista_previa',
    description: 'Abre en el panel lateral de esta pestaña de Claude Assistant, junto al chat, una página de este equipo (url: http://localhost:<puerto>/…) o un archivo (archivo: HTML, Markdown, Word, Excel, CSV, PowerPoint, PDF, imagen, vídeo…). El usuario ve los cambios al momento. Con una url, espera unos segundos a que el servidor conteste y avisa si responde con un error. Con captura: true devuelve además una imagen de cómo se ve y los errores de su consola, para comprobar el resultado.',
    shape: {
      url: z.string().optional().describe('http(s)://localhost:<puerto>/… o http://127.0.0.1:<puerto>/…'),
      archivo: z.string().optional().describe('Ruta de un archivo (absoluta o desde la carpeta de trabajo), en vez de url'),
      captura: z.boolean().optional().describe('Devolver una captura (los archivos, solo si están en la carpeta de trabajo)'),
      ancho: z.number().int().min(320).max(1920).optional().describe('Ancho de la captura en píxeles (390: móvil; 820: tableta; por defecto, 1280)'),
    },
    run: async ({ url, archivo, captura, ancho }, { tab }) => {
      const conv = tab && tabOf(tab);
      if (!conv) throw new Error('No sé desde qué pestaña llamas: da el enlace en el chat para que lo abra con un clic.');
      if (!url === !archivo) throw new Error('Indica url o archivo (uno de los dos).');
      const notes = [];
      let target;
      if (archivo) {
        const file = fileFor(archivo, conv.cwd);
        send('ui:art-file', { convId: tab, file });
        notes.push(`Abierto en el panel lateral: ${file}. Se actualiza solo al cambiar.`);
        if (captura && !PREVIEW_EXT.has(extOf(file))) notes.push('Es un archivo de texto: no hace falta captura, léelo.');
        else if (captura && !within(file, conv.cwd)) notes.push('Sin captura: el archivo no está en la carpeta de trabajo.');
        else if (captura) target = await docView.urlFor(file, conv.cwd);
      } else {
        if (!LOCAL_URL.test(url)) throw new Error('Solo páginas de este equipo: http://localhost:<puerto>/… o http://127.0.0.1:<puerto>/…');
        url = localUrl(url);
        let r;
        for (let i = 0; i < 16; i++) {
          r = await ask(url);
          if (r.status || (r.slow && i > 1)) break;
          await new Promise((next) => setTimeout(next, 500));
        }
        if (!r.status) throw new Error(`${url} no contesta: ¿está en marcha el servidor?`);
        send('ui:art-url', { convId: tab, url });
        notes.push(r.status >= 400
          ? `Abierta en el panel lateral, pero ${url} contesta con un error ${r.status}: el usuario está viendo ese error. Revisa la ruta o el servidor.`
          : `Abierta en el panel lateral: ${url}. Se actualiza sola si la página lo hace; el usuario puede cerrarla o abrirla en el navegador con ↗.`);
        if (captura) target = url;
      }
      const content = [];
      if (target) {
        try {
          const { png, errors } = await shoot(target, ancho || 1280);
          content.push({ type: 'image', data: png.toString('base64'), mimeType: 'image/png' });
          notes.push(errors.length ? `Errores en la consola de la página:\n${errors.map((e) => `- ${e}`).join('\n')}` : 'Sin errores en la consola.');
        } catch (e) { notes.push(`No se ha podido capturar: ${e.message}`); }
      }
      return { content: [...content, { type: 'text', text: notes.join('\n') }] };
    },
  };

  return { guestCreated, tool, shoot };
}
