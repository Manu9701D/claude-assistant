// Fórmulas de Excel sin resultado guardado (los libros hechos con un script, p. ej. openpyxl o SheetJS, no
// lo traen): se calculan aquí las habituales para la vista del panel. Cada fórmula se compila a funciones
// (los argumentos se evalúan solo si hacen falta: SI, SI.ERROR…). Lo que no se sabe calcular da
// #¿NOMBRE?, nunca un resultado inventado: ni SI.ERROR lo tapa.
// fresh: recalcular también las que tienen resultado guardado (el libro pide recalcular al abrir, como los
// guardados desde aquí); si algo no se sabe calcular, vale el guardado.
const err = (t) => ({ err: t });
const VALOR = err('#¡VALOR!');
const DIV0 = err('#¡DIV/0!');
const NA = err('#N/D');
const REFE = err('#¡REF!');
const NUME = err('#¡NUM!');
const UNSUP = { err: '#¿NOMBRE?', unsup: true };
// Los códigos de error que guarda Excel
const CODES = { 0: err('#¡NULO!'), 7: DIV0, 15: VALOR, 23: REFE, 29: err('#¿NOMBRE?'), 36: NUME, 42: NA };
export const errorText = (code) => (CODES[code] || VALOR).err;
const LITERALS = { '#DIV/0!': DIV0, '#N/A': NA, '#REF!': REFE, '#VALUE!': VALOR, '#NUM!': NUME, '#NAME?': CODES[29], '#NULL!': CODES[0] };
const MAX_DEPTH = 200; // cadenas largas (saldos acumulados): se sigue desde la celda más honda, sin agotar la pila
const MAX_CELLS = 400000;

const DAY = 864e5;
const EPOCH = Date.UTC(1899, 11, 30);
export const toSerial = (y, m, d) => (Date.UTC(y, m - 1, d) - EPOCH) / DAY;
const parts = (n) => { const d = new Date(EPOCH + Math.floor(n) * DAY); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), w: d.getUTCDay() }; };
const localNow = () => { const d = new Date(); return (d.getTime() - d.getTimezoneOffset() * 6e4 - EPOCH) / DAY; };

// Formatos que dependen del idioma de quien abre el libro (los guarda «a la americana»)
const LOCAL_FMT = { 'm/d/yy': 'dd/mm/yyyy', 'm/d/yyyy': 'dd/mm/yyyy', 'm/d/yy h:mm': 'dd/mm/yyyy h:mm', 'm/d/yyyy h:mm': 'dd/mm/yyyy h:mm' };
export const localFormat = (z) => LOCAL_FMT[String(z ?? '').toLowerCase()] || z;

export const showValue = (v) => (v?.err ? v.err
  : typeof v === 'number' ? (Number.isInteger(v) ? String(v) : String(Math.round(v * 1e10) / 1e10))
    : typeof v === 'boolean' ? (v ? 'VERDADERO' : 'FALSO') : String(v ?? ''));

// Un resultado con el formato de su celda (%, €, fechas…)
export function formatValue(XLSX, v, z, f = '') {
  if (typeof v !== 'number') return showValue(v);
  let fmt = localFormat(z);
  if ((!fmt || fmt === 'General') && /^(TODAY|DATE|EDATE|EOMONTH)\(/i.test(f)) fmt = 'dd/mm/yyyy';
  if ((!fmt || fmt === 'General') && /^NOW\(/i.test(f)) fmt = 'dd/mm/yyyy h:mm';
  if (!fmt || fmt === 'General') return showValue(v);
  try { return XLSX.SSF.format(fmt, v); } catch { return showValue(v); }
}

export function evaluator(XLSX, wb, fresh = false) {
  const memo = new Map();
  const ranges = new Map();
  const busy = new Set();
  const names = new Map((wb.Workbook?.Names || []).filter((n) => n.Name && n.Ref).map((n) => [n.Name.toLowerCase(), n.Ref]));
  const today = localNow();

  // ---------- Valores ----------
  const fail = (e) => { throw e; };
  const ok = (v) => (v?.err ? fail(v) : v);
  const flat = (a) => (Array.isArray(a) ? a.flat(Infinity) : [a]);
  const one = (v) => ok(Array.isArray(v) ? flat(v)[0] ?? '' : v);
  const toNum = (v) => {
    v = one(v);
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return +v;
    if (v === '' || v == null) return 0;
    const n = Number(String(v).trim().replace(/^([-+]?[\d.]+)%$/, (_, x) => +x / 100));
    return Number.isFinite(n) ? n : fail(VALOR);
  };
  const int = (v) => Math.trunc(toNum(v));
  const str = (v) => { v = one(v); return typeof v === 'number' || typeof v === 'boolean' ? showValue(v) : String(v ?? ''); };
  const bool = (v) => {
    v = one(v);
    if (typeof v === 'string' && v !== '') return /^(true|verdadero)$/i.test(v) ? true : /^(false|falso)$/i.test(v) ? false : fail(VALOR);
    return !!v;
  };
  const finite = (n) => (Number.isFinite(n) ? n : fail(NUME));
  const empty = (v) => v === '' || v == null;
  const nums = (args) => args.flatMap(flat).map(ok).filter((v) => typeof v === 'number');
  const sum = (n) => n.reduce((s, x) => s + x, 0);
  const avg = (n) => (n.length ? sum(n) / n.length : fail(DIV0));
  // Como ordena Excel: números, textos y lógicos; una celda vacía vale lo que haga falta
  const kind = (v) => (typeof v === 'number' ? 0 : typeof v === 'boolean' ? 2 : 1);
  const cmp = (a, b) => {
    if (empty(a) && empty(b)) return 0;
    if (empty(a)) a = typeof b === 'number' ? 0 : typeof b === 'boolean' ? false : '';
    if (empty(b)) b = typeof a === 'number' ? 0 : typeof a === 'boolean' ? false : '';
    if (kind(a) !== kind(b)) return kind(a) - kind(b);
    if (typeof a === 'string') { a = a.toLowerCase(); b = b.toLowerCase(); }
    return a < b ? -1 : a > b ? 1 : 0;
  };
  const wild = (s) => new RegExp(`^${s.replace(/~([*?~])|([*?])|([.+^${}()|[\]\\])/g, (_, lit, w, sp) => (lit ? `\\${lit}` : w ? (w === '*' ? '[^]*' : '[^]') : `\\${sp}`))}$`, 'i');
  // Criterio de SUMAR.SI y compañía: número, texto (con comodines) o ">=10"
  const crit = (c) => {
    c = one(c);
    if (typeof c !== 'string') return (v) => (empty(v) ? false : cmp(v, c) === 0);
    const [, op = '=', rhs] = /^(<=|>=|<>|<|>|=)?([^]*)$/.exec(c);
    if (rhs === '') return op === '<>' ? (v) => !empty(v) : op === '=' ? empty : () => false;
    const n = Number(rhs);
    if (Number.isFinite(n)) {
      const x = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN);
      return (v) => { const l = x(v); return op === '=' ? l === n : op === '<>' ? l !== n : typeof v !== 'number' ? false : op === '<' ? l < n : op === '>' ? l > n : op === '<=' ? l <= n : l >= n; };
    }
    const re = wild(rhs);
    return (v) => {
      if (op === '=' || op === '<>') return (typeof v === 'string' && re.test(v)) === (op === '=');
      if (typeof v !== 'string' || !v) return false;
      const k = cmp(v, rhs);
      return op === '<' ? k < 0 : op === '>' ? k > 0 : op === '<=' ? k <= 0 : k >= 0;
    };
  };
  // Las posiciones que cumplen todos los criterios de una función …SI.CONJUNTO
  const where = (pairs) => {
    const tests = [];
    for (let i = 0; i + 1 < pairs.length; i += 2) tests.push([flat(pairs[i]), crit(pairs[i + 1])]);
    if (tests.some(([r]) => r.length !== tests[0][0].length)) fail(VALOR);
    return tests[0][0].map((_, i) => tests.every(([r, t]) => t(r[i])));
  };
  const pickNums = (r, mask) => flat(r).filter((v, i) => mask[i]).map(ok).filter((v) => typeof v === 'number');
  const grid = (v) => (Array.isArray(v) ? v : [[v]]);
  const line = (v) => { const g = grid(v); return g.length === 1 ? g[0] : g.map((r) => r[0]); };
  // Posición de un valor: exacta (con comodines) o la última que no lo supera (o no baja de él)
  const locate = (x, list, mode) => {
    x = one(x);
    if (!mode) {
      const re = typeof x === 'string' && /[*?~]/.test(x) ? wild(x) : null;
      return list.findIndex((v) => (re ? typeof v === 'string' && re.test(v) : !v?.err && !empty(v) && cmp(v, x) === 0));
    }
    let at = -1;
    for (let i = 0; i < list.length; i++) {
      const v = list[i];
      if (empty(v) || v?.err || kind(v) !== kind(x)) continue;
      const k = cmp(v, x) * mode;
      if (k <= 0) at = i; else break;
    }
    return at;
  };
  const round = (fn) => (x, d = 0) => { const p = 10 ** int(d); const n = toNum(x) * p; return finite(fn(Math.abs(n) * (1 + 1e-15)) * Math.sign(n) / p); };
  const dateOf = (n) => { n = toNum(n); return n < 0 ? fail(NUME) : parts(n); };
  const addMonths = (n, k) => {
    const { y, m, d } = dateOf(n);
    const last = parts(toSerial(y, m + int(k) + 1, 0)).d;
    return toSerial(y, m + int(k), Math.min(d, last));
  };
  const text = (v, f) => {
    v = one(v);
    if (typeof v === 'string' && v !== '') return v;
    let z = str(f);
    if (/[dm]/i.test(z)) z = z.replace(/a{4}/gi, 'yyyy').replace(/a{2}/gi, 'yy'); // dd/mm/aaaa
    try { return XLSX.SSF.format(z, toNum(v)); } catch { return fail(VALOR); }
  };
  const variance = (n, k) => { if (n.length <= k) fail(DIV0); const m = avg(n); return sum(n.map((x) => (x - m) ** 2)) / (n.length - k); };
  const sorted = (a, dir) => nums([a]).sort((x, y) => (x - y) * dir);
  const nth = (a, k, dir) => { const s = sorted(a, dir); k = int(k); return k >= 1 && k <= s.length ? s[k - 1] : fail(NUME); };
  const median = (n) => { if (!n.length) fail(NUME); const s = [...n].sort((a, b) => a - b); const h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
  const min = (n) => n.reduce((a, b) => Math.min(a, b), n.length ? Infinity : 0);
  const max = (n) => n.reduce((a, b) => Math.max(a, b), n.length ? -Infinity : 0);
  const product = (n) => (n.length ? n.reduce((a, b) => a * b, 1) : 0);
  const find = (re) => (a, b, from = 1) => { const i = re(str(a), str(b), int(from) - 1); return i < 0 ? fail(VALOR) : i + 1; };

  // ---------- Funciones con los argumentos ya calculados ----------
  const FN = {
    SUM: (...a) => sum(nums(a)), AVERAGE: (...a) => avg(nums(a)), MIN: (...a) => min(nums(a)), MAX: (...a) => max(nums(a)),
    COUNT: (...a) => a.flatMap(flat).filter((v) => typeof v === 'number').length,
    COUNTA: (...a) => a.flatMap(flat).filter((v) => !empty(v)).length,
    COUNTBLANK: (r) => flat(r).filter(empty).length,
    PRODUCT: (...a) => product(nums(a)), MEDIAN: (...a) => median(nums(a)),
    STDEV: (...a) => Math.sqrt(variance(nums(a), 1)), STDEVP: (...a) => Math.sqrt(variance(nums(a), 0)),
    VAR: (...a) => variance(nums(a), 1), VARP: (...a) => variance(nums(a), 0),
    LARGE: (a, k) => nth(a, k, -1), SMALL: (a, k) => nth(a, k, 1),
    RANK: (x, r, o = 0) => { const n = toNum(x); const s = nums([r]); return s.includes(n) ? s.filter((v) => (toNum(o) ? v < n : v > n)).length + 1 : fail(NA); },
    SUBTOTAL: (k, ...a) => { const n = nums(a); const f = { 1: avg, 2: (x) => x.length, 4: max, 5: min, 6: product, 9: sum }[int(k) % 100]; return f ? f(n) : fail(UNSUP); },
    SUMPRODUCT: (...a) => { const l = a.map(flat); if (l.some((x) => x.length !== l[0].length)) fail(VALOR); return l[0].reduce((s, _, i) => s + l.reduce((p, x) => p * (typeof ok(x[i]) === 'number' ? x[i] : 0), 1), 0); },
    ROUND: round(Math.round), ROUNDDOWN: round(Math.floor), TRUNC: round(Math.floor),
    ROUNDUP: (x, d = 0) => { const p = 10 ** int(d); const n = toNum(x) * p; return finite(Math.ceil(Math.abs(n) * (1 - 1e-15)) * Math.sign(n) / p); },
    INT: (x) => Math.floor(toNum(x)), ABS: (x) => Math.abs(toNum(x)), SIGN: (x) => Math.sign(toNum(x)),
    MOD: (a, b) => { const n = toNum(a); const d = toNum(b); return d ? n - d * Math.floor(n / d) : fail(DIV0); },
    QUOTIENT: (a, b) => { const d = toNum(b); return d ? Math.trunc(toNum(a) / d) : fail(DIV0); },
    CEILING: (x, s = 1) => { const m = toNum(s); return m ? Math.ceil(toNum(x) / m) * m : 0; },
    FLOOR: (x, s = 1) => { const m = toNum(s); return m ? Math.floor(toNum(x) / m) * m : fail(DIV0); },
    POWER: (a, b) => finite(toNum(a) ** toNum(b)), SQRT: (x) => finite(Math.sqrt(toNum(x))), EXP: (x) => finite(Math.exp(toNum(x))),
    LN: (x) => finite(Math.log(toNum(x))), LOG10: (x) => finite(Math.log10(toNum(x))), LOG: (x, b = 10) => finite(Math.log(toNum(x)) / Math.log(toNum(b))), PI: () => Math.PI,
    PMT: (r, n, pv, fv = 0, type = 0) => { const i = toNum(r); const k = toNum(n); const p = toNum(pv); const f = toNum(fv); if (!k) fail(NUME); if (!i) return -(p + f) / k; const q = (1 + i) ** k; return finite(-(p * q + f) * i / ((q - 1) * (toNum(type) ? 1 + i : 1))); },
    AND: (...a) => a.flatMap(flat).filter((v) => !empty(v)).every(bool), OR: (...a) => a.flatMap(flat).filter((v) => !empty(v)).some(bool), NOT: (x) => !bool(x),
    TRUE: () => true, FALSE: () => false, NA: () => fail(NA),
    SUMIF: (r, c, s = r) => { const t = crit(c); const v = flat(s); return sum(flat(r).map((x, i) => (t(x) && typeof ok(v[i]) === 'number' ? v[i] : 0))); },
    AVERAGEIF: (r, c, s = r) => { const t = crit(c); return avg(pickNums(s, flat(r).map(t))); },
    COUNTIF: (r, c) => flat(r).filter(crit(c)).length,
    SUMIFS: (s, ...p) => sum(pickNums(s, where(p))), AVERAGEIFS: (s, ...p) => avg(pickNums(s, where(p))),
    MINIFS: (s, ...p) => min(pickNums(s, where(p))), MAXIFS: (s, ...p) => max(pickNums(s, where(p))), COUNTIFS: (...p) => where(p).filter(Boolean).length,
    CONCAT: (...a) => a.flatMap(flat).map(str).join(''), CONCATENATE: (...a) => a.map(str).join(''),
    TEXTJOIN: (sep, skip, ...a) => { const s = bool(skip); return a.flatMap(flat).map(str).filter((x) => x || !s).join(str(sep)); },
    UPPER: (s) => str(s).toUpperCase(), LOWER: (s) => str(s).toLowerCase(), PROPER: (s) => str(s).toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (_, a, b) => a + b.toUpperCase()),
    LEN: (s) => str(s).length, TRIM: (s) => str(s).replace(/ +/g, ' ').trim(), LEFT: (s, n = 1) => str(s).slice(0, Math.max(0, int(n))),
    RIGHT: (s, n = 1) => { const k = int(n); return k > 0 ? str(s).slice(-k) : ''; }, MID: (s, a, n) => str(s).slice(int(a) - 1, int(a) - 1 + int(n)),
    REPT: (s, n) => str(s).repeat(Math.min(32767, Math.max(0, int(n)))), EXACT: (a, b) => str(a) === str(b),
    REPLACE: (s, a, n, t) => { const x = str(s); const i = int(a) - 1; return x.slice(0, i) + str(t) + x.slice(i + int(n)); },
    SUBSTITUTE: (s, a, b, n) => { const x = str(s); const o = str(a); if (!o) return x; if (n === undefined) return x.split(o).join(str(b)); const p = x.split(o); const k = int(n); return k < 1 || k >= p.length ? x : p.slice(0, k).join(o) + str(b) + p.slice(k).join(o); },
    FIND: find((a, b, i) => b.indexOf(a, i)), SEARCH: find((a, b, i) => b.toLowerCase().indexOf(a.toLowerCase(), i)),
    TEXT: text, VALUE: toNum, T: (v) => { v = one(v); return typeof v === 'string' ? v : ''; }, N: (v) => { v = one(v); return typeof v === 'string' ? 0 : toNum(v); }, CHAR: (n) => String.fromCharCode(int(n)),
    TODAY: () => Math.floor(today), NOW: () => today, DATE: (y, m, d) => { const a = int(y); return toSerial(a < 1900 ? a + 1900 : a, int(m), int(d)); },
    YEAR: (n) => dateOf(n).y, MONTH: (n) => dateOf(n).m, DAY: (n) => dateOf(n).d,
    HOUR: (n) => Math.floor(((toNum(n) % 1) * 24) + 1e-9) % 24, MINUTE: (n) => Math.floor(((toNum(n) % 1) * 1440) + 1e-7) % 60, SECOND: (n) => Math.round((toNum(n) % 1) * 86400) % 60, TIME: (h, m, s) => ((toNum(h) * 3600 + toNum(m) * 60 + toNum(s)) / 86400) % 1,
    WEEKDAY: (n, t = 1) => { const w = dateOf(n).w; t = int(t); return t === 1 ? w + 1 : t === 2 ? (w + 6) % 7 + 1 : t === 3 ? (w + 6) % 7 : fail(UNSUP); },
    EDATE: addMonths, EOMONTH: (n, k) => { const { y, m } = dateOf(n); return toSerial(y, m + int(k) + 1, 0); }, DAYS: (a, b) => Math.floor(toNum(a)) - Math.floor(toNum(b)),
    DATEDIF: (a, b, u) => {
      const p = dateOf(a); const q = dateOf(b); if (toNum(b) < toNum(a)) fail(NUME);
      const months = (q.y - p.y) * 12 + q.m - p.m - (q.d < p.d ? 1 : 0);
      return { D: Math.floor(toNum(b)) - Math.floor(toNum(a)), M: months, Y: Math.floor(months / 12), YM: months % 12 }[str(u).toUpperCase()] ?? fail(UNSUP);
    },
    VLOOKUP: (x, t, c, near = true) => { const g = grid(t); const k = int(c); const r = locate(x, g.map((l) => l[0]), bool(near) ? 1 : 0); return k < 1 ? fail(VALOR) : k > g[0].length ? fail(REFE) : r < 0 ? fail(NA) : ok(g[r][k - 1]); },
    HLOOKUP: (x, t, c, near = true) => { const g = grid(t); const k = int(c); const r = locate(x, g[0], bool(near) ? 1 : 0); return k < 1 ? fail(VALOR) : k > g.length ? fail(REFE) : r < 0 ? fail(NA) : ok(g[k - 1][r]); },
    LOOKUP: (x, a, b = a) => { const r = locate(x, line(a), 1); return r < 0 ? fail(NA) : ok(line(b)[r]); },
    MATCH: (x, r, t = 1) => { const i = locate(x, line(r), Math.sign(toNum(t))); return i < 0 ? fail(NA) : i + 1; },
    INDEX: (r, a = 0, b) => {
      const g = grid(r);
      let y = int(a); let x = b === undefined ? 0 : int(b);
      if (b === undefined && g.length === 1) { x = y; y = 1; }
      if (y > g.length || x > g[0].length || y < 0 || x < 0) fail(REFE);
      const rows = y ? [g[y - 1]] : g;
      const out = x ? rows.map((l) => [l[x - 1]]) : rows;
      return out.length === 1 && out[0].length === 1 ? ok(out[0][0]) : out;
    },
    ROWS: (r) => grid(r).length, COLUMNS: (r) => grid(r)[0].length,
    ISBLANK: (v) => empty(v), ISNUMBER: (v) => typeof v === 'number', ISTEXT: (v) => typeof v === 'string' && v !== '', ISLOGICAL: (v) => typeof v === 'boolean',
    ISEVEN: (v) => int(v) % 2 === 0, ISODD: (v) => int(v) % 2 !== 0,
  };
  Object.assign(FN, { 'STDEV.S': FN.STDEV, 'STDEV.P': FN.STDEVP, 'VAR.S': FN.VAR, 'VAR.P': FN.VARP, 'RANK.EQ': FN.RANK });
  const pure = (f) => (e) => !!e && f(e);
  const attempt = (node, c) => { try { const v = node(c); return v?.err ? v : Array.isArray(v) ? v : { v }; } catch (e) { if (!e?.err || e.unsup) throw e; return e; } };
  const guard = (match) => (c, a, b) => { const r = attempt(a, c); if (r.err) { if (r.unsup) throw r; if (match(r)) return b ? b(c) : ''; throw r; } return Array.isArray(r) ? r : r.v; };
  // ---------- Funciones que reciben los argumentos sin calcular ----------
  const LAZY = {
    IF: (c, t, a, b) => (bool(t(c)) ? (a ? a(c) : true) : b ? b(c) : false),
    IFS: (c, ...a) => { for (let i = 0; i + 1 < a.length; i += 2) if (bool(a[i](c))) return a[i + 1](c); return fail(NA); },
    SWITCH: (c, x, ...a) => { const v = one(x(c)); let i = 0; for (; i + 1 < a.length; i += 2) if (cmp(one(a[i](c)), v) === 0) return a[i + 1](c); return i < a.length ? a[i](c) : fail(NA); },
    CHOOSE: (c, n, ...a) => { const k = int(n(c)); return a[k - 1] ? a[k - 1](c) : fail(VALOR); },
    IFERROR: guard(() => true), IFNA: guard((e) => e.err === NA.err),
    ISERROR: (c, a) => pure(() => true)(attempt(a, c).err), ISERR: (c, a) => pure((e) => e !== NA.err)(attempt(a, c).err), ISNA: (c, a) => pure((e) => e === NA.err)(attempt(a, c).err),
    XLOOKUP: (c, x, la, ra, none, mode) => {
      const m = mode ? int(mode(c)) : 0;
      if (m !== 0 && m !== 2) fail(UNSUP);
      const keys = grid(la(c)); const out = grid(ra(c));
      const i = locate(x(c), line(keys), 0);
      if (i < 0) return none ? none(c) : fail(NA);
      const r = keys.length === 1 && keys[0].length > 1 ? out.map((l) => [l[i]]) : [out[i]];
      return r.length === 1 && r[0].length === 1 ? ok(r[0][0]) : r;
    },
    ROW: (c, a) => (a ? (a.ref ? a.ref.s.r + 1 : fail(UNSUP)) : XLSX.utils.decode_cell(c.addr).r + 1),
    COLUMN: (c, a) => (a ? (a.ref ? a.ref.s.c + 1 : fail(UNSUP)) : XLSX.utils.decode_cell(c.addr).c + 1),
  };
  // SUMA, PROMEDIO… (Excel en español guarda las fórmulas en inglés, pero por si acaso)
  const ES = { SUMA: 'SUM', PROMEDIO: 'AVERAGE', CONTAR: 'COUNT', CONTARA: 'COUNTA', REDONDEAR: 'ROUND', SI: 'IF', 'SI.ERROR': 'IFERROR', 'SUMAR.SI': 'SUMIF', SUMAR_SI: 'SUMIF', 'CONTAR.SI': 'COUNTIF', CONTAR_SI: 'COUNTIF', BUSCARV: 'VLOOKUP', HOY: 'TODAY', AHORA: 'NOW', Y: 'AND', O: 'OR' };

  // ---------- Operadores (también entre rangos, celda a celda: SUMAPRODUCTO((A=1)*B)) ----------
  const OPS = {
    '+': (a, b) => toNum(a) + toNum(b), '-': (a, b) => toNum(a) - toNum(b), '*': (a, b) => toNum(a) * toNum(b),
    '/': (a, b) => { const d = toNum(b); const n = toNum(a); return d ? n / d : fail(DIV0); }, '^': (a, b) => finite(toNum(a) ** toNum(b)), '&': (a, b) => str(a) + str(b),
    '=': (a, b) => cmp(ok(a), ok(b)) === 0, '<>': (a, b) => cmp(ok(a), ok(b)) !== 0, '<': (a, b) => cmp(ok(a), ok(b)) < 0, '>': (a, b) => cmp(ok(a), ok(b)) > 0, '<=': (a, b) => cmp(ok(a), ok(b)) <= 0, '>=': (a, b) => cmp(ok(a), ok(b)) >= 0,
  };
  const each = (f) => (...a) => { try { return f(...a); } catch (e) { if (e?.err && !e.unsup) return e; throw e; } };
  const binary = (op, l, r) => (c) => {
    const a = l(c); const b = r(c);
    const f = OPS[op];
    if (!Array.isArray(a) && !Array.isArray(b)) return f(a, b);
    const x = grid(a); const y = grid(b); const g = each(f);
    const h = Math.max(x.length, y.length); const w = Math.max(x[0].length, y[0].length);
    const at = (m, i, j) => (m[m.length === 1 ? 0 : i] || [])[m[0].length === 1 ? 0 : j] ?? NA;
    return Array.from({ length: h }, (_, i) => Array.from({ length: w }, (__, j) => g(at(x, i, j), at(y, i, j))));
  };
  const map = (f, n) => (c) => { const v = n(c); return Array.isArray(v) ? v.map((r) => r.map(each(f))) : f(v); };

  // ---------- Celdas y rangos ----------
  const savedOf = (cell) => (cell.t === 'e' && cell.v !== undefined ? CODES[cell.v] || VALOR : cell.v);
  function cellValue(sheet, addr, depth) {
    const key = `${sheet}!${addr}`;
    if (memo.has(key)) return memo.get(key);
    const ws = wb.Sheets[sheet];
    if (!ws) return REFE;
    const cell = ws[addr];
    let v = '';
    if (cell) {
      const saved = savedOf(cell);
      if (cell.f && (saved === undefined || fresh)) {
        if (busy.has(key)) return VALOR; // referencia circular
        if (depth > MAX_DEPTH) throw { deep: [sheet, addr] };
        busy.add(key);
        try { v = calc(cell.f, sheet, addr, depth + 1); } finally { busy.delete(key); }
        if (v?.unsup && saved !== undefined) v = saved;
      } else v = saved ?? '';
    }
    memo.set(key, v);
    return v;
  }
  function rangeValue({ sheet, s, e }, depth) {
    const ws = wb.Sheets[sheet];
    if (!ws) return fail(REFE);
    // Hasta donde hay datos (A:A son un millón de filas), sin perder el ancho pedido
    const used = XLSX.utils.decode_range(ws['!ref'] || 'A1');
    const er = Math.max(s.r, Math.min(e.r, used.e.r));
    const ec = e.c >= 16383 ? Math.max(s.c, Math.min(e.c, used.e.c)) : e.c;
    const key = `${sheet}!${s.r},${s.c},${er},${ec}`;
    if (ranges.has(key)) return ranges.get(key);
    if ((er - s.r + 1) * (ec - s.c + 1) > MAX_CELLS) fail(UNSUP);
    const rows = [];
    for (let r = s.r; r <= er; r++) {
      const row = [];
      for (let c = s.c; c <= ec; c++) row.push(cellValue(sheet, XLSX.utils.encode_cell({ r, c }), depth));
      rows.push(row);
    }
    if (!busy.size || !rows.some((r) => r.some((v) => v === VALOR))) ranges.set(key, rows);
    return rows;
  }

  // ---------- De texto a funciones ----------
  const SHEET = "(?:(?:'((?:[^']|'')+)'|([\\p{L}_][\\p{L}\\d_.]*))!)?";
  const CELL = new RegExp(`^${SHEET}\\$?([A-Z]{1,3})\\$?(\\d+)(?::\\$?([A-Z]{1,3})\\$?(\\d+))?(?![\\p{L}\\d_.(\\[])`, 'iu');
  const COLS = new RegExp(`^${SHEET}\\$?([A-Z]{1,3}):\\$?([A-Z]{1,3})(?![\\p{L}\\d_.(])`, 'iu');
  const ROWS = new RegExp(`^${SHEET}\\$?(\\d+):\\$?(\\d+)(?![\\d.])`, 'u');
  const col = (s) => XLSX.utils.decode_col(s.toUpperCase());
  function compile(src, home) {
    let i = 0;
    const take = (re) => { while (/\s/.test(src[i] || '')) i++; const m = re.exec(src.slice(i)); if (m) i += m[0].length; return m; };
    const need = (re) => take(re) || fail(UNSUP);
    const range = (m, s, e) => {
      const sheet = m[1]?.replace(/''/g, "'") || m[2] || home;
      const ref = { sheet, s: { r: Math.min(s.r, e.r), c: Math.min(s.c, e.c) }, e: { r: Math.max(s.r, e.r), c: Math.max(s.c, e.c) } };
      return Object.assign((c) => rangeValue(ref, c.depth), { ref });
    };
    function primary() {
      let m;
      if (take(/^@/)) return primary();
      if (take(/^\(/)) { const v = expr(); need(/^\)/); return v; }
      if ((m = take(/^"((?:[^"]|"")*)"/))) { const s = m[1].replace(/""/g, '"'); return () => s; }
      if ((m = take(/^#(DIV\/0!|N\/A|REF!|VALUE!|NUM!|NAME\?|NULL!)/i))) { const e = LITERALS[m[0].toUpperCase()]; return () => fail(e); }
      if (take(/^\{/)) {
        const rows = [[]];
        for (;;) {
          rows.at(-1).push(unary()({ depth: 0 }));
          const s = need(/^[,;}]/)[0];
          if (s === '}') return () => rows;
          if (s === ';') rows.push([]);
        }
      }
      if ((m = take(ROWS))) return range(m, { r: m[3] - 1, c: 0 }, { r: m[4] - 1, c: 16383 });
      if ((m = take(/^(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?/i))) { const n = parseFloat(m[0]); return () => n; }
      if ((m = take(/^([\p{L}_][\p{L}\d_.]*)\(/u))) {
        let name = m[1].toUpperCase().replace(/^_XLFN\.(_XLWS\.)?/, '');
        name = ES[name] || name;
        const args = [];
        if (!take(/^\)/)) {
          do args.push(/^\s*[,;)]/.test(src.slice(i)) ? Object.assign(() => '', { none: true }) : expr()); while (take(/^[,;]/));
          need(/^\)/);
        }
        const lazy = LAZY[name];
        if (lazy) return (c) => lazy(c, ...args);
        const fn = Object.hasOwn(FN, name) ? FN[name] : null;
        return fn ? (c) => fn(...args.map((a) => a(c))) : () => fail(UNSUP);
      }
      if ((m = take(CELL))) {
        const s = { r: m[4] - 1, c: col(m[3]) };
        if (m[5]) return range(m, s, { r: m[6] - 1, c: col(m[5]) });
        const sheet = m[1]?.replace(/''/g, "'") || m[2] || home;
        const addr = `${m[3].toUpperCase()}${+m[4]}`;
        return Object.assign((c) => cellValue(sheet, addr, c.depth), { ref: { sheet, s, e: s } });
      }
      if ((m = take(COLS))) return range(m, { r: 0, c: col(m[3]) }, { r: 1048575, c: col(m[4]) });
      if ((m = take(/^(TRUE|FALSE|VERDADERO|FALSO)\b/i))) { const b = /^(T|V)/i.test(m[1]); return () => b; }
      if ((m = take(/^[\p{L}_][\p{L}\d_.]*(?![[!(])/u)) && names.has(m[0].toLowerCase())) return compile(names.get(m[0].toLowerCase()), home);
      return fail(UNSUP);
    }
    function postfix() { let v = primary(); while (take(/^%/)) { const n = v; v = map((x) => toNum(x) / 100, n); } return v; }
    function unary() { if (take(/^-/)) return map((x) => -toNum(x), unary()); if (take(/^\+/)) return unary(); return postfix(); }
    const level = (next, re) => () => { let v = next(); let m; while ((m = take(re))) v = binary(m[0], v, next()); return v; };
    const power = level(unary, /^\^/);
    const mul = level(power, /^[*/]/);
    const add = level(mul, /^[+-]/);
    const concat = level(add, /^&/);
    const expr = level(concat, /^(<=|>=|<>|<|>|=)/);
    const v = expr();
    if (src.slice(i).trim()) fail(UNSUP);
    return v;
  }
  function calc(f, sheet, addr, depth) {
    try {
      const v = compile(String(f).replace(/^=/, ''), sheet)({ depth, addr });
      return Array.isArray(v) ? flat(v)[0] ?? '' : v === '' || v == null ? '' : v;
    } catch (e) {
      if (e?.err) return e;
      if (e?.deep) throw e;
      return UNSUP;
    }
  }
  return (sheet, addr) => {
    const todo = [[sheet, addr]];
    for (let n = 0; todo.length && n < 20000; n++) {
      try {
        const v = cellValue(...todo.at(-1), 0);
        todo.pop();
        if (!todo.length) return v;
      } catch (e) { if (!e?.deep) return UNSUP; todo.push(e.deep); }
    }
    return UNSUP;
  };
}
