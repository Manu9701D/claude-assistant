// Centro de atención (Ctrl+J): todo lo que espera una respuesta, de todas las pestañas, para contestarlo sin
// ir una a una. Las tarjetas son las del chat (promptHtml/dialogHtml, con bindPrompts) y no gastan nada:
// enseñan lo que ya hay. De las demás ventanas solo se sabe qué espera (ui «attn:others») y se va a ellas.
const attn = { others: [], sent: '', cards: new Map() };
const attnOpen = () => !$('#attn-panel').hidden;
const attnWaits = (c) => !!c && !c.picker && (c.prompts?.length > 0 || screenAsks.has(c.id));

function attnWhat(c) {
  const p = c.prompts?.[0];
  if (!p) return screenAsks.has(c.id) ? explainDialog(screenAsks.get(c.id)).title : 'Claude Code pregunta';
  return p.kind === 'question' ? p.input.questions?.[0]?.question || 'Tiene una pregunta' : p.kind === 'plan' ? 'Plan listo para revisar' : p.title || `Permiso: ${toolMeta(p.toolName).label}`;
}

// Al final de renderTabs: el contador de la barra y, si está abierto, el panel
function renderAttention() {
  const mine = state.tabs.map((id) => state.convs.get(id)).filter(attnWaits);
  const list = mine.map((c) => ({ id: c.id, title: tabTitle(c.id), what: String(attnWhat(c)).slice(0, 160) }));
  const sig = JSON.stringify(list);
  if (sig !== attn.sent) { attn.sent = sig; api.setWaiting(list); }
  const n = mine.length + attn.others.length;
  const btn = $('#attn');
  btn.classList.toggle('on', n > 0);
  const badge = btn.querySelector('.attn-n');
  if (badge.textContent !== String(n || '')) badge.textContent = n || '';
  btn.title = `${n ? `${n} ${n === 1 ? 'cosa espera' : 'cosas esperan'} tu respuesta` : 'Centro de atención: nada te espera'} (${K('Ctrl+J')})`;
  btn.setAttribute('aria-label', btn.title);
  if (attnOpen()) renderAttnPanel(mine);
  renderTeamCards();
}

const attnRow = (c, icon, desc) => `<button class="attn-row" data-go="${esc(c.id)}">${icon}<span class="attn-text"><span class="t">${esc(c.title)}</span><span class="d">${esc(desc)}</span></span></button>`;
const lastWords = (c) => {
  const b = c.messages?.at(-1)?.blocks?.findLast((x) => x.type === 'text' && x.text.trim());
  return b ? b.text.replace(/[#*`_>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 140) : 'Ha terminado';
};

// Pone en «box» las tarjetas de esas conversaciones: lo usan este panel y el chat de quien les ha encargado algo
function placeCards(box, cards, mine, refocus) {
  const seen = new Set();
  const place = (key, c, make) => {
    seen.add(key);
    let el = cards.get(key);
    if (!el) { // cada tarjeta conserva su elemento: una respuesta a medias no se pierde porque llegue otra
      el = document.createElement('section');
      el.className = 'attn-item';
      el.dataset.conv = c.id;
      make(el);
      cards.set(key, el);
    }
    const head = el.querySelector('.attn-tab .t');
    if (head.textContent !== tabTitle(c.id)) head.textContent = tabTitle(c.id);
    box.append(el);
  };
  const head = (c) => `<button class="attn-tab" data-go="${esc(c.id)}" title="Ir a la pestaña">${c.preset ? presetAvatar(c.preset) : `<span class="tab-icon">${sparkSvg()}</span>`}<span class="t"></span>${I.chevron}</button>`;
  // append() de lo que ya está en su sitio quitaría el foco: solo si cambia el orden o la lista
  const want = mine.flatMap((c) => (c.prompts?.length ? c.prompts.map((p) => `${c.id}|${p.id}`) : [`${c.id}|${screenAsks.get(c.id).key}`]));
  const changed = want.join('\n') !== (box.dataset.sig || '') || want.some((k) => !cards.has(k));
  if (changed) {
    const had = box.contains(document.activeElement) ? document.activeElement : null;
    for (const c of mine) {
      for (const p of c.prompts || []) {
        place(`${c.id}|${p.id}`, c, (el) => {
          el.innerHTML = head(c) + promptHtml(p, c.id);
          if (p.kind === 'question') initQuestion(el.querySelector('.prompt-card'), p, c.id);
        });
      }
      if (!c.prompts?.length) place(`${c.id}|${screenAsks.get(c.id).key}`, c, (el) => { el.innerHTML = head(c) + dialogHtml(screenAsks.get(c.id)); });
    }
    for (const [k, el] of cards) if (!seen.has(k)) { el.remove(); cards.delete(k); }
    box.dataset.sig = want.join('\n');
    if (had?.isConnected) had.focus({ preventScroll: true }); else refocus?.(had);
  }
  // El plan se pinta antes de que sus opciones estén en la terminal: se vuelven a leer
  for (const el of cards.values()) {
    const card = el.querySelector('.prompt-card[data-retry]');
    const c = state.convs.get(el.dataset.conv);
    const p = card && c?.prompts?.find((x) => x.id === card.dataset.id);
    if (!p || !termPlanOptions(c.id) || el.contains(document.activeElement)) continue;
    card.outerHTML = promptHtml(p, c.id);
  }
  return changed;
}

// Lo que necesitan las pestañas que trabajan para la activa (y las que trabajan para ellas) sale también en su chat
const teamCards = new Map();
let teamRetry = null;
function renderTeamCards() {
  const seen = new Set([state.activeId]);
  const walk = (c) => (c?.team?.waiting || []).filter((j) => !seen.has(j.tab) && seen.add(j.tab)).map((j) => state.convs.get(j.tab)).flatMap((x) => [x, ...walk(x)]);
  const mine = walk(state.convs.get(state.activeId)).filter(attnWaits);
  const box = $('#team-prompts');
  if (!mine.length && !teamCards.size) return;
  const stick = nearBottom();
  if (placeCards(box, teamCards, mine) && stick) scrollToBottom();
  clearTimeout(teamRetry);
  if (box.querySelector('.prompt-card[data-retry]')) teamRetry = setTimeout(renderTeamCards, 500);
}

function renderAttnPanel(mine = state.tabs.map((id) => state.convs.get(id)).filter(attnWaits)) {
  placeCards($('#attn-cards'), attn.cards, mine, (had) => { if (had || document.activeElement === document.body) attnFocus(); });
  const tabs = state.tabs.map((id) => state.convs.get(id)).filter((c) => c && !c.picker && !attnWaits(c)).map((c) => ({ ...c, title: tabTitle(c.id) }));
  const group = (title, rows) => (rows.length ? `<div class="attn-title">${title}</div>${rows.join('')}` : '');
  const rest = group('En otra ventana', attn.others.map((o) => attnRow(o, `<span class="tab-attn">${I.question}</span>`, `${o.half ? 'En la otra mitad' : 'En otra ventana'} · ${o.what}`)))
    + group('Han terminado', tabs.filter((c) => !c.busy && state.unread.has(c.id)).map((c) => attnRow(c, '<span class="tab-dot"></span>', lastWords(c))))
    + group('Trabajando', tabs.filter((c) => c.busy).map((c) => {
      const t = c.messages?.at(-1)?.blocks?.findLast((b) => b.type === 'tool' && b.result === undefined);
      return attnRow(c, '<span class="tab-spinner"></span>', t ? `${toolMeta(t.name).label}…` : 'Pensando…');
    }));
  setHtml($('#attn-rest'), rest);
  $('#attn-empty').hidden = !!(mine.length || rest);
}

function attnFocus() {
  const first = $('#attn-cards .prompt-card:not(.answered)');
  (first?.querySelector('.opt, .q-opt, .btn.primary') || $('#attn-rest .attn-row') || $('#attn-panel')).focus({ preventScroll: true });
  first?.closest('.attn-item').scrollIntoView({ block: 'nearest' });
}
function openAttention() {
  closePopover();
  $('#attn-panel').hidden = false;
  $('#attn').classList.add('open');
  renderAttnPanel();
  attnFocus();
}
function closeAttention(focus = true) {
  if (!attnOpen()) return;
  $('#attn-panel').hidden = true;
  $('#attn').classList.remove('open');
  $('#attn-cards').textContent = '';
  delete $('#attn-cards').dataset.sig;
  attn.cards.clear();
  if (focus) focusInput();
}
const toggleAttention = () => (attnOpen() ? closeAttention() : openAttention());
// Contestada una: a la siguiente, o fuera si era la última
function attnNext() {
  if ($('#attn-cards .prompt-card:not(.answered)')) attnFocus(); else closeAttention();
}

function initAttention() {
  const panel = $('#attn-panel');
  $('#attn').addEventListener('click', toggleAttention);
  $('#attn-close').addEventListener('click', () => closeAttention());
  bindPrompts(panel);
  bindPrompts($('#team-prompts'));
  $('#team-prompts').addEventListener('click', (e) => { const go = e.target.closest('[data-go]'); if (go) activateTab(go.dataset.go); });
  panel.addEventListener('click', (e) => {
    const go = e.target.closest('[data-go]')?.dataset.go;
    if (!go) return;
    closeAttention(false);
    if (state.convs.has(go)) activateTab(go); else api.goToTab(go);
  });
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeAttention(); return; }
    const rows = [...panel.querySelectorAll('.attn-row')];
    const i = rows.indexOf(document.activeElement);
    if (i < 0 || !/^Arrow(Up|Down)$/.test(e.key)) return;
    e.preventDefault();
    rows[(i + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length].focus();
  });
  document.addEventListener('pointerdown', (e) => { if (attnOpen() && !e.target.closest('#attn-panel, #attn')) closeAttention(false); }, true);
  api.onWaiting((list) => { attn.others = list; renderAttention(); });
}
