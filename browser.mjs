// Navegador integrado: una pestaña «Navegador» en el panel lateral de cada pestaña del chat (un <webview> con
// su propia sesión persistente, partition persist:navegador, aparte de la de la app y de las vistas previas)
// y herramientas MCP navegador_* para que Claude lo use: abrir, leer la página con sus elementos numerados,
// pulsar, escribir, teclas, captura y JavaScript. Los clics y teclas van como entrada real (sendInputEvent).
import { webContents, session, nativeImage } from 'electron';
import { z } from 'zod';
import { STEP } from './recetas.mjs';

export const BROWSER_PARTITION = 'persist:navegador';
const WEB_URL = /^(https?:\/\/|about:blank$)/i;

// Se ejecuta en la página: texto visible y elementos con los que se puede hacer algo, numerados (data-ca-ref)
const READ_PAGE = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  document.querySelectorAll('[data-ca-ref]').forEach((el) => el.removeAttribute('data-ca-ref'));
  const sel = 'a[href], button, input:not([type=hidden]), textarea, select, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=option], [contenteditable=true], [onclick]';
  const items = [];
  let n = 0;
  for (const el of document.querySelectorAll(sel)) {
    if (!vis(el) || el.closest('[aria-hidden=true]')) continue;
    if (++n > 400) break;
    el.setAttribute('data-ca-ref', String(n));
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? (el.type || 'text') : el.getAttribute('role') || tag;
    const label = (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || el.title || el.alt || el.name || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    const extra = tag === 'a' ? ' → ' + (el.getAttribute('href') || '').slice(0, 80) : (tag === 'input' || tag === 'textarea') && el.value ? ' = «' + String(el.value).slice(0, 40) + '»' : el.checked ? ' (marcado)' : '';
    items.push('[' + n + '] ' + type + ': ' + (label || '(sin texto)') + extra);
  }
  const text = (document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim();
  return { title: document.title, url: location.href, text: text.slice(0, 15000), cut: text.length > 15000, items };
})()`;

export function createBrowser({ send, recipes, log = () => {} }) {
  const byTab = new Map(); // convId -> webContents del <webview>
  const waiting = new Map(); // convId -> [resolve]

  function attach(convId, wcId) {
    const wc = webContents.fromId(Number(wcId));
    if (!wc || wc.isDestroyed() || wc.session !== session.fromPartition(BROWSER_PARTITION)) return; // solo los del navegador
    if (byTab.get(convId) !== wc) {
      byTab.set(convId, wc);
      wc.once('destroyed', () => { if (byTab.get(convId) === wc) byTab.delete(convId); });
    }
    for (const r of waiting.get(convId) || []) r(wc);
    waiting.delete(convId);
  }
  const live = (tab) => { const wc = byTab.get(tab); return wc && !wc.isDestroyed() ? wc : null; };

  // El de la pestaña o, si no tiene, se le abre uno en el panel y se espera a que esté
  async function ensure(tab, url) {
    if (!tab) throw new Error('No sé desde qué pestaña llamas.');
    const wc = live(tab);
    if (wc) return wc;
    send('ui:browser-open', { convId: tab, url: url || 'about:blank' });
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('No se ha podido abrir el navegador en el panel.')), 15000);
      waiting.set(tab, [...(waiting.get(tab) || []), (w) => { clearTimeout(t); resolve(w); }]);
    });
  }
  const need = (tab) => {
    const wc = live(tab);
    if (!wc) throw new Error('El navegador no está abierto: usa navegador_abrir primero.');
    return wc;
  };
  // Espera a que deje de cargar (como mucho unos segundos: hay páginas que no terminan nunca)
  const settle = (wc, ms = 15000) => new Promise((resolve) => {
    if (!wc.isLoading()) return setTimeout(resolve, 300);
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); wc.off('did-stop-loading', done); setTimeout(resolve, 300); }
    wc.on('did-stop-loading', done);
  });
  const text = (s) => ({ content: [{ type: 'text', text: s }] });
  const where = (wc) => `${wc.getTitle() || '(sin título)'} — ${wc.getURL()}`;

  async function refCenter(wc, ref) {
    const r = await wc.executeJavaScript(`(() => { const el = document.querySelector('[data-ca-ref="${Number(ref)}"]'); if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' }); const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    if (!r) throw new Error(`No encuentro el elemento [${ref}]: vuelve a leer la página con navegador_leer (los números cambian al cambiar la página).`);
    return { x: Math.round(r.x), y: Math.round(r.y) };
  }
  function clickAt(wc, x, y) {
    wc.sendInputEvent({ type: 'mouseMove', x, y });
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  }
  async function debuggerShot(wc) {
    const dbg = wc.debugger;
    const mine = !dbg.isAttached();
    if (mine) dbg.attach('1.3');
    try {
      const r = await Promise.race([
        dbg.sendCommand('Page.captureScreenshot', { format: 'png' }),
        new Promise((_r, rej) => setTimeout(() => rej(new Error('tiempo')), 5000)),
      ]);
      return nativeImage.createFromBuffer(Buffer.from(r.data, 'base64'));
    } finally { if (mine) try { dbg.detach(); } catch {} }
  }
  const KEYS = { enter: 'Enter', intro: 'Enter', tab: 'Tab', escape: 'Escape', esc: 'Escape', backspace: 'Backspace', delete: 'Delete', up: 'Up', down: 'Down', left: 'Left', right: 'Right', pageup: 'PageUp', pagedown: 'PageDown', home: 'Home', end: 'End', space: 'Space' };
  function press(wc, combo) {
    const parts = String(combo).split('+').map((s) => s.trim()).filter(Boolean);
    const key = parts.pop() || '';
    const modifiers = parts.map((m) => ({ ctrl: 'control', control: 'control', cmd: 'meta', meta: 'meta', alt: 'alt', shift: 'shift' }[m.toLowerCase()])).filter(Boolean);
    const keyCode = KEYS[key.toLowerCase()] || key;
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    const ch = keyCode === 'Enter' ? '\r' : keyCode.length === 1 ? keyCode : ''; // Intro envía formularios con su char
    if (ch && !modifiers.some((m) => m === 'control' || m === 'meta')) wc.sendInputEvent({ type: 'char', keyCode: ch, modifiers });
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  }

  // ----- Recetas (recetas.mjs): los pasos, sobre la página -----
  // Un elemento por selector CSS o por su texto (texto=…): el primero que se ve
  const FIND = `(q) => { const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
    const m = /^texto=([\\s\\S]+)$/.exec(q); if (!m) return [...document.querySelectorAll(q)].find(vis) || null;
    const n = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase(); const t = n(m[1]);
    const all = [...document.querySelectorAll('a, button, input, textarea, select, label, summary, [role], [contenteditable=true]')].filter(vis);
    const names = (el) => [el.innerText, el.getAttribute('aria-label'), el.placeholder, el.title, /^(button|submit)$/.test(el.type) ? el.value : ''].map(n);
    return all.find((el) => names(el).includes(t)) || all.find((el) => names(el).some((x) => x.includes(t))) || null; }`;
  const inPage = async (wc, code) => {
    const r = await wc.executeJavaScript(`(() => { try { return { v: (${code})() }; } catch (e) { return { error: String(e && e.message || e) }; } })()`, true);
    if (r.error) throw new Error(r.error);
    return r.v;
  };
  async function appear(wc, q, ms = 10000) {
    for (const end = Date.now() + ms; ;) {
      if (wc.isDestroyed()) throw new Error('Se ha cerrado el navegador.');
      if (await inPage(wc, `() => !!(${FIND})(${JSON.stringify(q)})`)) return;
      if (Date.now() > end) throw new Error('No aparece en la página.');
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  function driver(tab) {
    const click = async (wc, q) => {
      await appear(wc, q);
      const { x, y } = await inPage(wc, `() => { const el = (${FIND})(${JSON.stringify(q)}); el.scrollIntoView({ block: 'center', inline: 'center' }); const b = el.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; }`);
      clickAt(wc, x, y);
      await new Promise((r) => setTimeout(r, 400));
      await settle(wc, 8000);
    };
    return {
      abrir: async ({ url }) => { const wc = await ensure(tab, url); if (wc.getURL() !== url) wc.loadURL(url).catch(() => {}); await settle(wc); },
      esperar: async ({ en, segundos }) => { if (en) await appear(need(tab), en, (segundos || 10) * 1000); else await new Promise((r) => setTimeout(r, (segundos || 1) * 1000)); },
      clic: ({ en }) => click(need(tab), en),
      tecla: async ({ tecla }) => { const wc = need(tab); press(wc, tecla); await new Promise((r) => setTimeout(r, 300)); await settle(wc, 8000); },
      escribir: async ({ en, valor, enviar }) => {
        const wc = need(tab);
        await appear(wc, en);
        const pass = await inPage(wc, `() => { const el = (${FIND})(${JSON.stringify(en)}); if (el.type === 'password') return true; el.scrollIntoView({ block: 'center' }); el.focus();
          if ('value' in el) el.select?.(); else { const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); } return false; }`);
        if (pass) throw Object.assign(new Error('Es un campo de contraseña: las recetas no los rellenan. Que el usuario inicie sesión en el navegador integrado.'), { known: true });
        await wc.insertText(valor);
        if (enviar) { press(wc, 'Enter'); await new Promise((r) => setTimeout(r, 400)); await settle(wc, 8000); }
      },
      extraer: async ({ en, atributo, todos, campos, max = 50 }) => {
        const wc = need(tab);
        await appear(wc, en);
        return inPage(wc, `() => { const val = (el, a) => el ? String(a ? (el[a] ?? el.getAttribute(a) ?? '') : (el.innerText ?? el.textContent ?? '')).trim().slice(0, 4000) : null;
          const q = ${JSON.stringify(en)}, at = ${JSON.stringify(atributo || '')}, f = ${JSON.stringify(campos || null)};
          const one = (el) => f ? Object.fromEntries(Object.entries(f).map(([k, s]) => { const i = s.lastIndexOf('@'); const css = i >= 0 ? s.slice(0, i) : s; return [k, val(css ? el.querySelector(css) : el, i >= 0 ? s.slice(i + 1) : '')]; })) : val(el, at);
          if (!${!!todos}) return one((${FIND})(q));
          return [...document.querySelectorAll(q)].map(one).filter((v) => v && (typeof v === 'string' || Object.values(v).some(Boolean))).slice(0, ${Number(max)}); }`);
      },
    };
  }
  const busy = new Set();
  async function runRecipe(tab, name, values) {
    if (busy.has(tab)) throw new Error('Ya hay una receta en marcha en esta pestaña.');
    busy.add(tab);
    try { return await recipes.run(name, values, driver(tab)); } finally { busy.delete(tab); }
  }

  const tools = [
    {
      name: 'navegador_receta',
      description: 'Recetas del navegador integrado: recorridos que se repiten (abrir, escribir, pulsar, extraer datos) guardados para lanzarlos de una vez, sin leer la página paso a paso. accion «listar», «ejecutar» (con nombre y parametros) o «guardar» (con receta; hazlo si el usuario lo pide, después de comprobar el recorrido, y sin contraseñas ni datos personales dentro: usa {{parametro}}).',
      shape: {
        accion: z.enum(['listar', 'ejecutar', 'guardar']),
        nombre: z.string().optional().describe('Minúsculas, números y guiones'),
        parametros: z.record(z.string(), z.string()).optional().describe('ejecutar: sus valores; guardar: qué es cada uno'),
        descripcion: z.string().max(200).optional(),
        pasos: z.array(STEP).optional().describe('Para guardar. El primero, «abrir»'),
      },
      run: async ({ accion, nombre, parametros, descripcion, pasos }, { tab }) => {
        if (accion === 'listar') return text(recipes.list().map((r) => `${r.nombre}: ${r.descripcion} (parámetros: ${Object.keys(r.parametros).join(', ') || 'ninguno'})`).join('\n'));
        if (accion === 'guardar') return text(`Guardada la receta «${recipes.save({ nombre, descripcion, parametros, pasos }).nombre}».`);
        return text(JSON.stringify(await runRecipe(tab, nombre, parametros), null, 2).slice(0, 20000));
      },
    },
    {
      name: 'navegador_abrir',
      description: 'Abre una dirección web en el navegador integrado del panel lateral de esta pestaña de Claude Assistant (el usuario lo ve). Tiene su propia sesión: si el usuario ha iniciado sesión en una web ahí, sigue dentro. Después usa navegador_leer para ver la página.',
      shape: { url: z.string().describe('https://… (o http://)') },
      run: async ({ url }, { tab }) => {
        if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
        const wc = await ensure(tab, url);
        if (wc.getURL() !== url) wc.loadURL(url).catch(() => {});
        await settle(wc);
        return text(`Abierta: ${where(wc)}`);
      },
    },
    {
      name: 'navegador_leer',
      description: 'Lee la página abierta en el navegador integrado: título, dirección, texto visible y la lista de elementos con los que se puede interactuar, numerados ([n]), para usarlos con navegador_clic y navegador_escribir.',
      shape: {},
      run: async (_a, { tab }) => {
        const wc = need(tab);
        const r = await wc.executeJavaScript(READ_PAGE, true);
        return text(`# ${r.title || '(sin título)'}\n${r.url}\n\n## Texto${r.cut ? ' (recortado)' : ''}\n${r.text || '(vacía)'}\n\n## Elementos\n${r.items.join('\n') || '(ninguno)'}`);
      },
    },
    {
      name: 'navegador_clic',
      description: 'Pulsa un elemento de la página (su número [n] de navegador_leer), como un clic de verdad.',
      shape: { ref: z.number().int().describe('El número [n] del elemento') },
      run: async ({ ref }, { tab }) => {
        const wc = need(tab);
        const { x, y } = await refCenter(wc, ref);
        clickAt(wc, x, y);
        await new Promise((r) => setTimeout(r, 400));
        await settle(wc, 8000);
        return text(`Pulsado [${ref}]. Ahora: ${where(wc)}`);
      },
    },
    {
      name: 'navegador_escribir',
      description: 'Escribe en un campo de la página (su número [n] de navegador_leer), sustituyendo lo que tuviera. Con enviar: true pulsa Intro al terminar.',
      shape: { ref: z.number().int(), texto: z.string(), enviar: z.boolean().optional() },
      run: async ({ ref, texto, enviar }, { tab }) => {
        const wc = need(tab);
        const ok = await wc.executeJavaScript(`(() => { const el = document.querySelector('[data-ca-ref="${Number(ref)}"]'); if (!el) return false;
          el.scrollIntoView({ block: 'center' }); el.focus();
          if ('value' in el) { el.select?.(); } else { const r = document.createRange(); r.selectNodeContents(el); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
          return true; })()`);
        if (!ok) throw new Error(`No encuentro el elemento [${ref}]: vuelve a leer la página.`);
        await wc.insertText(texto);
        if (enviar) { press(wc, 'Enter'); await new Promise((r) => setTimeout(r, 400)); await settle(wc, 8000); }
        return text(`Escrito en [${ref}]${enviar ? ' y enviado' : ''}. Ahora: ${where(wc)}`);
      },
    },
    {
      name: 'navegador_tecla',
      description: 'Pulsa una tecla o combinación en la página (p. ej. Enter, Escape, Tab, PageDown, ctrl+a).',
      shape: { tecla: z.string() },
      run: async ({ tecla }, { tab }) => {
        const wc = need(tab);
        press(wc, tecla);
        await new Promise((r) => setTimeout(r, 300));
        return text(`Pulsada ${tecla}. Ahora: ${where(wc)}`);
      },
    },
    {
      name: 'navegador_captura',
      description: 'Captura de pantalla de lo que se ve en el navegador integrado.',
      shape: {},
      run: async (_a, { tab }) => {
        const wc = need(tab);
        let img = await wc.capturePage().catch(() => null);
        // Con la ventana tapada o el panel en otra pestaña no hay nada compuesto: se pide al propio Chromium por su depurador
        if (!img || img.isEmpty()) img = await debuggerShot(wc).catch(() => null);
        if (!img || img.isEmpty()) throw new Error('No se puede capturar: la ventana de Claude Assistant está oculta o minimizada. navegador_leer sí funciona.');
        const sz = img.getSize();
        const png = (sz.width > 1400 ? img.resize({ width: 1400 }) : img).toPNG();
        return { content: [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }, { type: 'text', text: where(wc) }] };
      },
    },
    {
      name: 'navegador_js',
      description: 'Ejecuta JavaScript en la página del navegador integrado y devuelve el resultado (en JSON). Para lo que no se pueda hacer con las otras herramientas.',
      shape: { codigo: z.string().describe('Una expresión; puede devolver una promesa') },
      run: async ({ codigo }, { tab }) => {
        const wc = need(tab);
        const r = await wc.executeJavaScript(`(async () => { try { const v = await (0, eval)(${JSON.stringify(codigo)}); return { ok: JSON.stringify(v) ?? 'undefined' }; } catch (e) { return { error: String(e && e.message || e) }; } })()`, true);
        if (r.error) throw new Error(r.error);
        return text(String(r.ok).slice(0, 20000));
      },
    },
  ];

  // Política de los <webview> del navegador: http(s), las ventanas nuevas en el mismo y nada de permisos raros
  function guestCreated(guest) {
    guest.setWindowOpenHandler(({ url }) => { if (WEB_URL.test(url)) guest.loadURL(url).catch(() => {}); return { action: 'deny' }; });
    guest.on('will-navigate', (ev, url) => { if (!WEB_URL.test(url)) ev.preventDefault(); });
    guest.on('render-process-gone', (_e, d) => log(`navegador: ${d.reason}`));
  }

  return { attach, tools, runRecipe, guestCreated, isWebUrl: (u) => WEB_URL.test(String(u || '')) };
}
