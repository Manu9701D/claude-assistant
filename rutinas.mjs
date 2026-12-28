// Rutinas en la nube de Claude Code (claude.ai/code/routines) para Configuración › Programadas: verlas,
// cambiarlas, pausarlas y lanzarlas con la misma API que usa la herramienta RemoteTrigger de /schedule.
// No es una API documentada: si cambia, sale el error en la lista y queda /schedule. El token de la sesión
// solo se lee; renovarlo es cosa de Claude Code (si lo renovara la app, su sesión dejaría de valer).
const BASE = 'https://api.anthropic.com/v1/code/triggers';
const BETA = 'ccr-triggers-2026-01-30';
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const DAY_NAMES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const HOURS = [1, 2, 3, 4, 6, 8, 12, 24]; // cada cuántas horas: divisores del día, que cron no sabe otros
export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const two = (n) => String(n).padStart(2, '0');

// ---------- Horarios (cron, con su zona delante: «CRON_TZ=Europe/Madrid 0 9 * * *»; sin ella, UTC) ----------
export function splitCron(expr) {
  const m = /^(?:(?:CRON_)?TZ=(\S+)\s+)?(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)$/.exec(String(expr || '').trim());
  return m && { zone: m[1] || 'UTC', min: m[2], hour: m[3], dom: m[4], month: m[5], dow: m[6] };
}
function parseDow(s) {
  if (s === '*') return ALL_DAYS;
  const out = new Set();
  for (const part of s.split(',')) {
    const m = /^([0-7])(?:-([0-7]))?$/.exec(part);
    if (!m || (m[2] && +m[2] < +m[1])) return null;
    for (let d = +m[1]; d <= +(m[2] ?? m[1]); d++) out.add(d % 7);
  }
  return [...out].sort();
}
const num = (s, max) => (/^\d{1,2}$/.test(s) && +s <= max ? +s : null);
// Lo que cabe en el formulario: { every (minutos), days, time } en la zona del cron; null si es especial
export function parseCron(expr) {
  const c = splitCron(expr);
  if (!c || c.dom !== '*' || c.month !== '*') return null;
  const min = num(c.min, 59);
  const days = parseDow(c.dow);
  if (min == null || !days) return null;
  const step = c.hour === '*' ? 1 : +/^\*\/(\d{1,2})$/.exec(c.hour)?.[1];
  if (step) return days.length === 7 && HOURS.includes(step) ? { every: step * 60, days: ALL_DAYS, time: '09:00' } : null;
  const hour = num(c.hour, 23);
  return hour == null ? null : { every: 0, days, time: `${two(hour)}:${two(min)}` };
}
// Minutos que lleva esa zona respecto a UTC en ese momento
function offset(zone, at) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(at).map((x) => [x.type, +x.value]));
  return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - at) / 60000);
}
// El mismo horario dicho en otra zona, con la diferencia de hoy (puede caer en el día de antes o el siguiente)
export function toZone(s, from, to, at = Date.now()) {
  if (s.every || from === to) return s;
  const [h, m] = s.time.split(':').map(Number);
  const total = h * 60 + m + offset(to, at) - offset(from, at);
  const shift = Math.floor(total / 1440);
  const t = total - shift * 1440;
  return { ...s, days: s.days.map((d) => (d + shift + 7) % 7).sort(), time: `${two(Math.floor(t / 60))}:${two(t % 60)}` };
}
// minute: el que tenía, para que «cada 3 h» a y cuarto siga a y cuarto
export function buildCron({ every, days, time }, zone, minute = 0) {
  if (every) {
    const h = every / 60;
    if (!HOURS.includes(h)) throw new Error('En la nube, el intervalo tiene que ser de 1, 2, 3, 4, 6, 8, 12 o 24 horas (60, 120, 180… minutos).');
    return `CRON_TZ=${zone} ${minute} ${h === 24 ? '0' : h === 1 ? '*' : `*/${h}`} * * *`;
  }
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time || '');
  const list = [...new Set(days || [])].filter((d) => ALL_DAYS.includes(d)).sort();
  if (!m || !list.length) throw new Error('Elige al menos un día y una hora.');
  return `CRON_TZ=${zone} ${+m[2]} ${+m[1]} * * ${list.length === 7 ? '*' : list.join(',')}`;
}
export function describeCron(expr, zone = localZone()) {
  const c = splitCron(expr);
  if (!c) return expr ? `Horario especial (${expr})` : '';
  const tz = c.zone === zone ? '' : ` (${c.zone})`;
  const s = parseCron(expr);
  if (s?.every) return s.every === 60 ? 'Cada hora' : `Cada ${s.every / 60} h`;
  if (s) {
    const d = s.days.join('');
    const days = d === '0123456' ? 'Todos los días' : d === '12345' ? 'De lunes a viernes' : d === '06' ? 'Sábados y domingos'
      : [1, 2, 3, 4, 5, 6, 0].filter((n) => s.days.includes(n)).map((n) => DAY_NAMES[n]).join(', ');
    return `${days} a las ${s.time}${tz}`;
  }
  const n = /^\*\/(\d{1,2})$/.exec(c.dom)?.[1];
  const h = num(c.hour, 23);
  const m = num(c.min, 59);
  if (h != null && m != null && c.month === '*' && c.dow === '*') {
    const at = `a las ${two(h)}:${two(m)}${tz}`;
    if (n) return `Cada ${n} días ${at}`;
    if (num(c.dom, 31)) return `El día ${+c.dom} de cada mes ${at}`;
  }
  return `Horario especial (${c.min} ${c.hour} ${c.dom} ${c.month} ${c.dow})${tz}`;
}

// ---------- API ----------
// El prompt y el modelo van en job_config; con más de un mensaje, o si no es texto, solo se cambia en claude.ai
const jobMessage = (t) => {
  const ev = t.job_config?.ccr?.events;
  const msg = ev?.length === 1 ? ev[0]?.data?.message : null;
  return typeof msg?.content === 'string' ? msg : null;
};
export function slim(t, zone = localZone()) {
  const c = splitCron(t.cron_expression);
  const parsed = c && parseCron(t.cron_expression);
  const ts = (v) => (v ? Date.parse(v) || 0 : 0);
  return {
    id: t.id,
    name: t.name || 'Rutina sin nombre',
    enabled: !!t.enabled,
    cron: t.cron_expression || '',
    schedule: parsed ? toZone(parsed, c.zone, zone) : null, // en la hora de este equipo
    zone: c?.zone || '',
    foreign: !!parsed && !parsed.every && c.zone !== zone,
    when: t.cron_expression ? describeCron(t.cron_expression, zone) : '',
    onceAt: ts(t.run_once_at),
    nextRun: t.enabled ? ts(t.next_run_at) : 0,
    lastRun: ts(t.last_fired_at),
    failed: /FAILED|ERROR/.test(t.last_run?.status || ''),
    prompt: jobMessage(t)?.content ?? null,
    model: t.job_config?.ccr?.session_context?.model || '',
    connectors: (t.mcp_connections || []).map((x) => x.name).filter(Boolean),
    stopped: t.suspension_reason || t.ended_reason || '',
  };
}
// Solo lo que cambia. `from`: lo que se veía al editar; si allí ya es otra cosa, no se pisa
export function buildPatch(fresh, patch, from = {}, zone = localZone()) {
  const now = slim(fresh, zone);
  for (const k of Object.keys(from)) if (from[k] !== now[k]) throw new Error('La rutina ha cambiado en claude.ai mientras la editabas. Cancela y vuelve a abrirla.');
  const body = {};
  if ('enabled' in patch) body.enabled = !!patch.enabled;
  if ('name' in patch) {
    body.name = String(patch.name).trim().slice(0, 200);
    if (!body.name) throw new Error('Falta el nombre.');
  }
  if (patch.schedule) {
    const old = splitCron(fresh.cron_expression);
    body.cron_expression = buildCron(patch.schedule, zone, (old && parseCron(fresh.cron_expression)?.every && num(old.min, 59)) || 0);
  }
  if ('prompt' in patch || patch.model) {
    // Entera y recién leída: así se conservan el entorno, los repositorios y las herramientas
    const job = structuredClone(fresh.job_config);
    if ('prompt' in patch) {
      const msg = jobMessage({ job_config: job });
      if (!msg) throw new Error('Este prompt solo se puede cambiar en claude.ai.');
      if (!String(patch.prompt).trim()) throw new Error('Falta el prompt.');
      msg.content = String(patch.prompt);
    }
    if (patch.model) {
      if (!job?.ccr) throw new Error('El modelo de esta rutina solo se puede cambiar en claude.ai.');
      job.ccr.session_context = { ...job.ccr.session_context, model: String(patch.model) };
    }
    body.job_config = job;
  }
  return body;
}

// credentials(cuenta) → { token, org, expiresAt } | null; renew(cuenta): que Claude Code renueve la sesión
export function createRoutines({ credentials, renew, request = fetch }) {
  async function call(account, path = '', body) {
    let cred = credentials(account);
    if (!cred) throw new Error('Hace falta haber iniciado sesión con una cuenta de Claude.');
    let renewed = false;
    const again = async () => { renewed = true; await renew(account); cred = credentials(account) || cred; };
    if (cred.expiresAt && cred.expiresAt < Date.now() + 30000) await again();
    for (;;) {
      let res;
      try {
        res = await request(BASE + path, {
          method: body ? 'POST' : 'GET',
          headers: { authorization: `Bearer ${cred.token}`, 'anthropic-version': '2023-06-01', 'anthropic-beta': BETA, 'x-organization-uuid': cred.org, ...(body && { 'content-type': 'application/json' }) },
          body: body && JSON.stringify(body),
          signal: AbortSignal.timeout(20000),
        });
      } catch { throw new Error('No se pudo conectar con claude.ai.'); }
      if (res.status === 401 && !renewed) { await again(); continue; }
      const json = await res.json().catch(() => null);
      if (res.ok && json) return json;
      if (res.status === 401) throw new Error('La sesión de Claude ha caducado: envía un mensaje en una pestaña o vuelve a iniciar sesión.');
      throw new Error(`claude.ai no lo ha aceptado (${res.status})${json?.error?.message ? `: ${json.error.message}` : ''}`);
    }
  }
  const at = (id) => {
    if (!/^[\w-]+$/.test(String(id || ''))) throw new Error('Rutina desconocida.');
    return `/${id}`;
  };
  const get = async (account, id) => { const j = await call(account, at(id)); return j.trigger || j; };
  return {
    async list(account) {
      const j = await call(account);
      if (!Array.isArray(j.data)) throw new Error('claude.ai ha contestado algo que la app no entiende.');
      return { list: j.data.map((t) => slim(t)), more: !!j.has_more };
    },
    async update(account, id, patch, from) {
      const body = buildPatch(await get(account, id), patch, from);
      if (Object.keys(body).length) await call(account, at(id), body);
      return slim(await get(account, id));
    },
    async run(account, id) { await call(account, `${at(id)}/run`, {}); return true; },
  };
}
