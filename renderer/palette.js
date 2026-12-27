// Paleta (Ctrl+K): un solo buscador para pestañas, presets, acciones, conversaciones y archivos.
// Tab cambia de filtro, ↑↓ y Enter eligen, Ctrl+Enter abre al lado (en la otra mitad de la ventana).
const PAL_KINDS = [['all', 'Todo'], ['act', 'Acciones'], ['conv', 'Conversaciones'], ['file', 'Archivos']];
const pal = { kind: 'all', sel: 0, rows: [], history: [], hits: new Map(), hitsFor: '', timer: 0, back: null };
const isSplit = () => document.body.classList.contains('split-left') || document.body.classList.contains('is-pane');

function palActions() {
  const c = current();
  const chat = !!c && !c.picker;
  const set = (tab, title) => ({ icon: I.tool, title: `Configuración: ${title}`, desc: '', run: () => openSettings(tab) });
  return [
    { icon: I.plus, title: 'Nueva pestaña', keys: 'Ctrl+T', top: 1, run: () => newTab() },
    { icon: I.incognito, title: 'Nueva pestaña de incógnito', keys: 'Ctrl+Shift+N', run: () => newTab(true) },
    { icon: I.question, title: 'Centro de atención', desc: 'Lo que espera tu respuesta en todas las pestañas', keys: 'Ctrl+J', top: 1, run: openAttention },
    { icon: I.clock, title: 'Conversaciones anteriores', desc: 'historial retomar', keys: 'Ctrl+H', top: 1, run: () => openHistory() },
    { icon: I.panel, title: isSplit() ? 'Mover esta pestaña a la otra mitad' : 'Dividir en dos', desc: isSplit() ? '' : 'Dos conversaciones lado a lado', keys: isSplit() ? '' : 'Ctrl+Shift+D', top: 1, off: isSplit() && !chat, run: () => (isSplit() ? moveToHalf(c.id) : splitWindow($('#tb-menu'))) },
    { icon: I.panel, title: 'Juntar las mitades', desc: 'Todas las pestañas en una', off: !isSplit(), run: () => api.joinSplit() },
    { icon: I.panel, title: 'Colocar las ventanas lado a lado', run: () => tileWindows() },
    { icon: I.search, title: 'Buscar en esta conversación', keys: 'Ctrl+F', off: !chat, run: () => openFind() },
    { icon: I.terminal, title: 'Cambiar entre chat y terminal', keys: 'Ctrl+º', off: !c?.terminal, run: () => toggleTermView() },
    { icon: I.folder, title: 'Panel de documentos', desc: 'Mostrar u ocultar', keys: 'Ctrl+Shift+F', off: !chat, run: () => togglePanel() },
    { icon: I.list, title: 'Barra lateral', desc: 'Mostrar u ocultar', keys: 'Ctrl+Shift+E', run: () => toggleSidebar() },
    { icon: I.retry, title: 'Volver a un mensaje anterior', desc: '/rewind', off: !chat || !c.terminal || c.busy, run: () => openRewind() },
    { icon: I.download, title: 'Exportar la conversación', desc: 'Markdown', off: !c?.messages?.length, run: () => exportConversation(c, null, true) },
    { icon: I.tool, title: 'Convertir en herramienta', desc: 'Guardar lo resuelto como script para repetirlo', off: !canConvert(c), run: () => convertToTool(c) },
    { icon: I.x, title: 'Cerrar esta pestaña', keys: 'Ctrl+W', off: !c, run: () => closeTab(c.id) },
    ...[...document.querySelectorAll('#settings .settings-nav [data-tab]')].map((b) => set(b.dataset.tab, b.textContent.trim())),
    { icon: I.question, title: 'Atajos de teclado', desc: 'ayuda', keys: 'F1', run: () => showHelp() },
    ...(chat ? allCommands().map((x) => ({ icon: I.slash, title: `/${x.name}`, desc: x.description || x.desc || '', low: 1, run: () => palCommand(x.name) })) : []),
  ].filter((a) => !a.off).map((a) => ({ ...a, kind: 'act' }));
}
function palCommand(name) {
  if (current()?.terminal && termViewOf(state.activeId) === 'terminal') setTermView(state.activeId, 'chat');
  if (input.value.trim()) remember(input.value.trim()); // lo que hubiera se recupera con ↑
  input.value = `/${name} `;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  focusInput();
}
// Abre algo y lo pasa a la otra mitad (o divide la ventana si no lo está)
async function palBeside(open) {
  const before = state.activeId;
  const conv = await open();
  const id = conv?.id || (state.activeId !== before ? state.activeId : null);
  if (id && state.convs.has(id)) await moveToHalf(id);
}

function palRows() {
  const raw = $('#pal-input').value.trim();
  const words = foldPlain(raw).split(/\s+/).filter(Boolean);
  const kind = pal.kind;
  const on = (k) => kind === 'all' || kind === k;
  const c = current();
  const out = [];
  const add = (label, list, max) => {
    const ranked = words.length ? list.map((x) => ({ x, s: rankEntry(words, x.title, x.desc) - (x.low ? 8 : 0) + (x.boost || 0) })).filter((r) => r.s > -1 + (x0(r.x))).sort((a, b) => b.s - a.s) : list.map((x) => ({ x, s: 0 }));
    const cut = ranked.slice(0, max);
    if (cut.length) out.push({ label, best: cut[0].s, rows: cut.map((r) => r.x) });
  };
  const x0 = (x) => (x.low ? -8 : 0) + (x.boost || 0); // rankEntry da -1 si no casa: el umbral va con sus ajustes
  // En una línea cabe poco: el trozo empieza justo antes de lo buscado
  const palNear = (s) => {
    const at = Math.min(...words.map((w) => foldPlain(s).indexOf(w)).filter((i) => i >= 0));
    return at > 14 && at < Infinity ? `…${s.slice(at - 10).trimStart()}` : s;
  };
  if (kind === 'all') {
    add('Pestañas abiertas', state.tabs.filter((id) => id !== state.activeId && !isPicker(id)).map((id) => {
      const t = state.convs.get(id);
      return { icon: t.preset ? presetAvatar(t.preset) : I.chat, title: tabTitle(id), desc: attnWaits(t) ? 'Espera tu respuesta' : t.busy ? 'Trabajando' : baseName(t.cwd), boost: 6, run: () => activateTab(id), beside: () => moveToHalf(id) };
    }), words.length ? 6 : 5);
    add('Presets', presets().map((p) => ({ icon: presetAvatar(p), title: p.name, desc: baseName(p.cwd) || 'Preset', boost: 5, run: () => openSession({ presetId: p.id, replace: isPicker(state.activeId) ? state.activeId : undefined }), beside: () => palBeside(() => openSession({ presetId: p.id })) })), words.length ? 6 : 12);
  }
  if (on('act')) { const acts = palActions(); add('Acciones', words.length || kind === 'act' ? acts : acts.filter((a) => a.top), kind === 'act' ? 80 : words.length ? 7 : 5); }
  if (on('conv')) {
    const conv = (it, snippet) => {
      const p = presets().find((x) => samePath(x.cwd, it.cwd));
      if (snippet) snippet = palNear(snippet);
      return { icon: p ? presetAvatar(p) : I.chat, title: it.title, desc: snippet || (it.prompt !== it.title ? it.prompt : '') || '', snippet, meta: `${agoText(it.mtime)} · ${baseName(it.cwd)}`, run: () => openHistoryItem(it), beside: () => palBeside(() => openHistoryItem(it)) };
    };
    const list = pal.history.filter((it) => !(it.openIn && state.convs.has(it.openIn)));
    const max = kind === 'conv' ? 60 : words.length ? 6 : 5;
    add('Conversaciones', list.map((it) => conv(it)), max);
    if (words.length && pal.hitsFor === words.join(' ') && pal.hits.size) {
      const found = list.filter((it) => pal.hits.has(it.id) && rankEntry(words, it.title, it.prompt) < 0).slice(0, kind === 'conv' ? 40 : 4);
      if (found.length) out.push({ label: 'Dentro de las conversaciones', best: 1, rows: found.map((it) => conv(it, pal.hits.get(it.id))) });
    }
  }
  if (on('file') && c && !c.picker && (words.length || kind === 'file')) {
    const docs = sessionDocs(c).map((d) => ({ full: d.path, rel: relOf(c.cwd, d.path) }));
    const seen = new Set(docs.map((d) => d.rel));
    const all = [...docs, ...(repoList(c.cwd)?.files || []).filter((f) => !seen.has(f)).map((f) => ({ rel: f }))];
    const q = raw.toLowerCase().replace(/\s+/g, '');
    const hit = (q ? all.map((f, i) => ({ f, i, m: fuzzy(q, f.rel) })).filter((x) => x.m).sort((a, b) => b.m.score - a.m.score || a.i - b.i) : all.map((f) => ({ f, m: { score: 0 } }))).slice(0, kind === 'file' ? 60 : 6);
    if (hit.length) out.push({ label: 'Archivos', best: Math.min(30, hit[0].m.score), rows: hit.map(({ f }) => ({ icon: I.file, title: baseName(f.rel), desc: f.rel, run: () => openFile(f.full || joinCwd(c.cwd, f.rel), {}, c.id) })) });
  }
  return { words, groups: words.length && kind === 'all' ? out.sort((a, b) => b.best - a.best) : out };
}

function renderPalette() {
  const { words, groups } = palRows();
  pal.rows = groups.flatMap((g) => g.rows);
  pal.sel = Math.max(0, Math.min(pal.sel, pal.rows.length - 1));
  let i = 0;
  setHtml($('#pal-list'), groups.map((g) => `<div class="pal-group" role="presentation">${g.label}</div>` + g.rows.map((r) => {
    const n = i++;
    return `<div class="pal-item${n === pal.sel ? ' sel' : ''}" role="option" id="pal-${n}" aria-selected="${n === pal.sel}" data-n="${n}">
      <span class="pal-icon">${r.icon}</span><span class="pal-text"><span class="t">${markWords(r.title, words)}</span>${r.desc ? `<span class="d">${r.snippet ? markWords(r.desc, words) : esc(String(r.desc).slice(0, 160))}</span>` : ''}</span>
      ${r.keys ? `<kbd>${esc(K(r.keys))}</kbd>` : r.meta ? `<span class="pal-meta">${esc(r.meta)}</span>` : ''}</div>`;
  }).join('')).join('') || `<div class="pal-none">${pal.kind === 'file' && (!current() || current().picker) ? 'Abre una conversación para buscar en su carpeta' : 'Sin resultados'}</div>`);
  setHtml($('#pal-kinds'), PAL_KINDS.map(([k, t]) => `<button type="button" tabindex="-1" data-kind="${k}" class="${k === pal.kind ? 'on' : ''}">${t}</button>`).join(''));
  $('#pal-beside').hidden = !pal.rows[pal.sel]?.beside;
  $('#pal-input').setAttribute('aria-activedescendant', `pal-${pal.sel}`);
}
function palSelect(n, scroll = true) {
  pal.sel = n;
  $('#pal-list').querySelectorAll('.pal-item').forEach((el) => {
    const on = Number(el.dataset.n) === n;
    el.classList.toggle('sel', on);
    el.setAttribute('aria-selected', on);
    if (on && scroll) el.scrollIntoView({ block: n ? 'nearest' : 'end' });
  });
  if (!n && scroll) $('#pal-list').scrollTop = 0;
  $('#pal-beside').hidden = !pal.rows[n]?.beside;
  $('#pal-input').setAttribute('aria-activedescendant', `pal-${n}`);
}
function palSearchText() {
  clearTimeout(pal.timer);
  const key = foldPlain($('#pal-input').value.trim()).split(/\s+/).filter(Boolean).join(' ');
  if (key.length < 3 || pal.kind === 'act' || pal.kind === 'file') return;
  pal.timer = setTimeout(async () => {
    const hits = await api.searchHistory(key).catch(() => []);
    if (!$('#palette').open || foldPlain($('#pal-input').value.trim()).split(/\s+/).filter(Boolean).join(' ') !== key) return;
    pal.hits = new Map(hits.map((h) => [h.id, h.snippet]));
    pal.hitsFor = key;
    palRefresh();
  }, 150);
}
// Llega algo tarde (historial, archivos): la fila elegida sigue siendo la misma
function palRefresh() {
  if (!$('#palette').open) return;
  const was = pal.rows[pal.sel];
  const { groups } = palRows();
  const at = was && pal.sel > 0 ? groups.flatMap((g) => g.rows).findIndex((r) => r.title === was.title && r.desc === was.desc) : -1;
  pal.sel = at >= 0 ? at : 0;
  renderPalette();
}
async function openPalette() {
  const dlg = $('#palette');
  if (dlg.open) return dlg.close();
  if (document.querySelector('dialog[open]')) return;
  closePopover();
  closeAttention(false);
  Object.assign(pal, { kind: 'all', sel: 0, hits: new Map(), hitsFor: '' });
  $('#pal-input').value = '';
  dlg.showModal();
  renderPalette();
  $('#pal-list').scrollTop = 0;
  $('#pal-input').focus();
  try { pal.history = await api.history(); } catch {}
  palRefresh();
}
function palRun(beside) {
  const r = pal.rows[pal.sel];
  if (!r) return;
  pal.ran = true;
  $('#palette').close();
  Promise.resolve().then(() => (beside && r.beside ? r.beside() : r.run())).catch((err) => toast(errText(err), 'err'));
}

function initPalette() {
  const dlg = $('#palette');
  const inp = $('#pal-input');
  const setKind = (k) => { pal.kind = k; pal.sel = 0; renderPalette(); $('#pal-list').scrollTop = 0; palSearchText(); inp.focus(); };
  inp.addEventListener('input', () => { pal.sel = 0; renderPalette(); $('#pal-list').scrollTop = 0; palSearchText(); });
  inp.addEventListener('keydown', (e) => {
    const n = pal.rows.length;
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (n) palSelect((pal.sel + (e.key === 'ArrowDown' ? 1 : -1) + n) % n); }
    else if (e.key === 'PageDown' || e.key === 'PageUp') { e.preventDefault(); if (n) palSelect(Math.max(0, Math.min(n - 1, pal.sel + (e.key === 'PageDown' ? 8 : -8)))); }
    else if (e.key === 'Enter') { e.preventDefault(); palRun(e.ctrlKey || e.metaKey); }
    else if (e.key === 'Tab') { e.preventDefault(); const i = PAL_KINDS.findIndex(([k]) => k === pal.kind); setKind(PAL_KINDS[(i + (e.shiftKey ? -1 : 1) + PAL_KINDS.length) % PAL_KINDS.length][0]); }
  });
  $('#pal-kinds').addEventListener('click', (e) => { const k = e.target.closest('[data-kind]')?.dataset.kind; if (k) setKind(k); });
  const list = $('#pal-list');
  // mousemove y no mouseover: al desplazar con el teclado, la fila que pasa bajo el ratón no roba la selección
  list.addEventListener('mousemove', (e) => { const el = e.target.closest('.pal-item'); if (el && Number(el.dataset.n) !== pal.sel) palSelect(Number(el.dataset.n), false); });
  list.addEventListener('mousedown', (e) => e.preventDefault());
  list.addEventListener('click', (e) => { const el = e.target.closest('.pal-item'); if (el) { pal.sel = Number(el.dataset.n); palRun(e.ctrlKey || e.metaKey); } });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  dlg.addEventListener('close', () => { clearTimeout(pal.timer); if (!pal.ran) focusInput(); pal.ran = false; });
}
