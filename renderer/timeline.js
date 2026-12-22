// Línea de tiempo: una marca por mensaje tuyo a la derecha del chat, con los archivos que cambió Claude y lo
// que falló. Al pasar el ratón (o llegar con Tab) se despliega la lista. Alt+↑/↓ salta de un mensaje a otro.
const tl = { sig: '', turns: [], at: -1, raf: 0 };

function renderTimeline() {
  const c = current();
  const el = $('#timeline');
  const turns = c && !c.picker ? timelineOf(shownMessages(c)) : [];
  tl.turns = turns;
  el.hidden = turns.length < 2 || $('#stage').clientWidth < 560; // sin sitio, taparía el texto
  if (el.hidden) { tl.sig = ''; return; }
  const old = shownMessages(c) !== c.messages;
  const sig = `${c.id}|${c.busy}|${old}|` + turns.map((t) => `${t.i}:${t.text.slice(0, 90)}:${t.files.length}:${t.errors.length}`).join('|');
  if (sig === tl.sig) return;
  tl.sig = sig;
  setHtml($('#tl-marks'), turns.map((t) => `<i class="tl-mark${t.errors.length ? ' err' : ''}${t.files.length ? ' files' : ''}"></i>`).join(''));
  setHtml($('#tl-list'), turns.map((t, n) => {
    const m = c.messages[t.i];
    const back = !old && !c.busy && c.terminal && m && rewindable(m);
    return `<div class="tl-turn" data-n="${n}">
      <div class="tl-line"><button class="tl-go" data-n="${n}">${esc(t.text.replace(/\s+/g, ' ').slice(0, 160))}</button>${back ? `<button class="icon-btn xs" data-back="${t.i}" title="Volver aquí: edita este mensaje y sigue desde él (como /rewind)">${I.pencil}</button>` : ''}</div>
      ${t.files.length || t.errors.length ? `<div class="tl-chips">${t.files.slice(0, 6).map((f) => `<button class="tl-chip" data-file="${esc(f)}" title="${esc(f)}">${I.edit}<span>${esc(baseName(f))}</span></button>`).join('')}${t.files.length > 6 ? `<span class="tl-plus">y ${t.files.length - 6} más</span>` : ''}${t.errors.slice(0, 3).map((x) => `<button class="tl-chip err" data-err="${x.i}:${x.j}" title="${esc(x.text.slice(0, 300))}">${I.warn}<span>${esc(x.tool ? toolMeta(x.tool).label : 'Error')}</span></button>`).join('')}${t.errors.length > 3 ? `<span class="tl-plus">y ${t.errors.length - 3} ${t.errors.length === 4 ? 'error' : 'errores'} más</span>` : ''}</div>` : ''}
    </div>`;
  }).join(''));
  tl.at = -1;
  markTimeline();
}

// El tramo que se está leyendo
function timelineAt() {
  const top = scroller.getBoundingClientRect().top + 90;
  if (nearBottom() && scroller.scrollTop > 0) {
    const last = thread.querySelector(`.msg[data-i="${tl.turns.at(-1).i}"]`);
    if (last && last.getBoundingClientRect().top < scroller.getBoundingClientRect().bottom) return tl.turns.length - 1;
  }
  let lo = 0;
  let hi = tl.turns.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const el = thread.querySelector(`.msg[data-i="${tl.turns[mid].i}"]`);
    if (el && el.getBoundingClientRect().top <= top) lo = mid; else hi = mid - 1;
  }
  return lo;
}
function markTimeline() {
  cancelAnimationFrame(tl.raf);
  tl.raf = requestAnimationFrame(() => {
    if ($('#timeline').hidden || !tl.turns.length) return;
    const at = timelineAt();
    if (at === tl.at) return;
    tl.at = at;
    [...$('#tl-marks').children].forEach((x, n) => x.classList.toggle('on', n === at));
    [...$('#tl-list').children].forEach((x, n) => x.classList.toggle('on', n === at));
  });
}

function jumpTo(el, block = 'start') {
  if (!el) return;
  for (let d = el.closest('details'); d; d = d.parentElement.closest('details')) d.open = true;
  requestAnimationFrame(() => {
    el.scrollIntoView({ block, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    el.classList.remove('tl-flash');
    void el.offsetWidth;
    el.classList.add('tl-flash');
    setTimeout(() => el.classList.remove('tl-flash'), 1400);
  });
}
const jumpToTurn = (n) => jumpTo(tl.turns[n] && thread.querySelector(`.msg[data-i="${tl.turns[n].i}"]`));
function jumpToError(i, j) {
  const msg = thread.querySelector(`.msg[data-i="${i}"]`);
  const re = new RegExp(`^${i}-p\\d+-${j}$`);
  jumpTo([...(msg?.querySelectorAll('details[data-key]') || [])].find((d) => re.test(d.dataset.key)) || msg?.querySelector('.error') || msg, 'center');
}
// Alt+↑ / Alt+↓
function stepTurn(step) {
  if (!tl.turns.length || $('#timeline').hidden) return false;
  const at = timelineAt();
  const el = thread.querySelector(`.msg[data-i="${tl.turns[at].i}"]`);
  const above = el && el.getBoundingClientRect().top < scroller.getBoundingClientRect().top - 4; // a medio leer: primero, a su principio
  const to = step < 0 && above ? at : at + step;
  if (to >= tl.turns.length) scrollToBottom(); else jumpToTurn(Math.max(0, to));
  return true;
}

function initTimeline() {
  scroller.addEventListener('scroll', markTimeline, { passive: true });
  const el = $('#timeline');
  el.addEventListener('mouseenter', () => { const on = $('#tl-list .tl-turn.on'); if (on) $('#tl-list').scrollTop = on.offsetTop - 120; });
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const c = current();
    if (b.dataset.file) openFile(b.dataset.file, {}, c.id);
    else if (b.dataset.err) jumpToError(...b.dataset.err.split(':').map(Number));
    else if (b.dataset.back) editMessage(c, c.messages[Number(b.dataset.back)]);
    else if (b.dataset.n) jumpToTurn(Number(b.dataset.n));
    if (e.detail) b.blur(); // con el ratón, que se pliegue al salir
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); focusInput(); return; }
    if (e.altKey || !/^Arrow(Up|Down)$/.test(e.key)) return;
    const all = [...el.querySelectorAll('.tl-go')];
    const i = all.indexOf(e.target.closest('.tl-turn')?.querySelector('.tl-go'));
    if (i < 0) return;
    e.preventDefault();
    all[Math.min(all.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))].focus();
  });
  document.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !/^Arrow(Up|Down)$/.test(e.key)) return;
    const t = e.target;
    if (document.querySelector('dialog[open]') || t.closest?.('.xterm, .monaco-editor, #attn-panel, #artifact')) return;
    if (IS_MAC && t.matches?.('input, textarea') && t.value) return; // ⌥↑/↓ mueven el cursor por párrafos
    if (stepTurn(e.key === 'ArrowUp' ? -1 : 1)) { e.preventDefault(); e.stopPropagation(); }
  }, true);
}
