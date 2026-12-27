// El formato de las celdas de un Excel (xlsx/xlsm) para la vista previa: letra, colores, bordes, relleno,
// alineación y ajuste de texto. SheetJS (la versión gratuita) solo da el color de fondo, así que se lee
// del propio archivo: xl/styles.xml, el tema y el estilo de cada celda, fila y columna.
// Sale como clases CSS, una por combinación distinta y solo con lo que se aparta de lo normal.
import path from 'node:path';
import { decodeXml } from './docedit.mjs';

const attr = (attrs, name) => { const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs || ''); return m ? decodeXml(m[1]) : null; };
const on = (v) => v === '1' || v === 'true';
// Sin prefijos de espacio de nombres (<x:font>, <a:srgbClr>)
const bare = (xml) => xml.replace(/<(\/?)[\w.-]+:/g, '<$1');
// Cada <tag>: { attrs, body }
const items = (xml, tag) => [...(xml || '').matchAll(new RegExp(`<${tag}(?=[\\s/>])([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, 'g'))].map((m) => ({ attrs: m[1], body: m[2] || '' }));
const first = (xml, tag) => items(xml, tag)[0];

const INDEXED = ('000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF '
  + '800000 008000 000080 808000 800080 008080 C0C0C0 808080 9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF '
  + '000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF 00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 '
  + '3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 003366 339966 003300 333300 993300 993366 333399 333333').split(' ');

// Aclarar u oscurecer un color como Excel: sobre la luminosidad (HSL)
export function tinted(hex, tint) {
  if (!tint) return hex;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let l = (max + min) / 2;
  const s = d ? d / (1 - Math.abs(2 * l - 1)) : 0;
  const h = !d ? 0 : max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  l = Math.min(1, Math.max(0, tint < 0 ? l * (1 + tint) : l + (1 - l) * tint));
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h % 2) - 1)), m = l - c / 2;
  const rgb = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(h) % 6];
  return rgb.map((v) => Math.round((v + m) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
}

const LINES = {
  thin: '1px solid', hair: '1px dotted', dotted: '1px dotted', dashed: '1px dashed', dashDot: '1px dashed', dashDotDot: '1px dashed',
  medium: '2px solid', mediumDashed: '2px dashed', mediumDashDot: '2px dashed', mediumDashDotDot: '2px dashed', slantDashDot: '2px dashed',
  thick: '3px solid', double: '3px double',
};
const ALIGN = { left: 'left', center: 'center', right: 'right', justify: 'justify', distributed: 'justify', centerContinuous: 'center' };
const FONT_PX = 13; // el tamaño normal en la vista; los demás, en proporción al del libro

export function parseStyles(stylesXml, themeXml) {
  const xml = bare(stylesXml || '');
  // El tema guarda oscuro/claro y las celdas los cuentan al revés (0 = claro 1, 1 = oscuro 1…)
  const scheme = /<clrScheme[^>]*>([\s\S]*?)<\/clrScheme>/.exec(bare(themeXml || ''))?.[1] || '';
  const theme = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'].map((n) => {
    const b = first(scheme, n)?.body || '';
    return (/<sysClr[^>]*\slastClr="([\da-f]{6})"/i.exec(b) || /<srgbClr[^>]*\sval="([\da-f]{6})"/i.exec(b))?.[1] || null;
  });
  const own = items(first(xml, 'indexedColors')?.body, 'rgbColor').map((c) => attr(c.attrs, 'rgb')?.slice(-6));
  const color = (el) => {
    if (!el) return null;
    const rgb = attr(el.attrs, 'rgb'), th = attr(el.attrs, 'theme'), ix = attr(el.attrs, 'indexed');
    const hex = rgb ? rgb.slice(-6) : th !== null ? theme[+th] : ix !== null ? own[+ix] || INDEXED[+ix] : null;
    return hex && /^[\da-f]{6}$/i.test(hex) ? tinted(hex.toUpperCase(), +(attr(el.attrs, 'tint') || 0)) : null;
  };
  const flag = (body, tag) => { const e = first(body, tag); return !!e && !/^(0|false)$/.test(attr(e.attrs, 'val') || '1'); };
  const fonts = items(first(xml, 'fonts')?.body, 'font').map(({ body }) => {
    const u = first(body, 'u');
    return {
      name: (attr(first(body, 'name')?.attrs, 'val') || '').replace(/[^\p{L}\p{N} _-]/gu, ''),
      size: +(attr(first(body, 'sz')?.attrs, 'val') || 0),
      color: color(first(body, 'color')),
      bold: flag(body, 'b'), italic: flag(body, 'i'), strike: flag(body, 'strike'), under: !!u && attr(u.attrs, 'val') !== 'none',
    };
  });
  const fills = items(first(xml, 'fills')?.body, 'fill').map(({ body }) => {
    const p = first(body, 'patternFill');
    if (p) return attr(p.attrs, 'patternType') === 'solid' ? color(first(p.body, 'fgColor')) : null;
    const stops = items(first(body, 'gradientFill')?.body, 'stop').map((s) => color(first(s.body, 'color')));
    return stops.find(Boolean) || null;
  });
  const borders = items(first(xml, 'borders')?.body, 'border').map(({ body }) => Object.fromEntries(['left', 'right', 'top', 'bottom'].map((side) => {
    const e = first(body, side) || (side === 'left' ? first(body, 'start') : side === 'right' ? first(body, 'end') : null);
    const line = LINES[attr(e?.attrs, 'style')];
    return [side, line ? `${line} #${color(first(e.body, 'color')) || '000000'}` : ''];
  })));
  const base = fonts[0] || {};
  const xfs = items(first(xml, 'cellXfs')?.body, 'xf').map(({ attrs, body }) => {
    const f = fonts[+attr(attrs, 'fontId')] || base;
    const a = first(body, 'alignment')?.attrs;
    const fill = fills[+attr(attrs, 'fillId')] || null;
    const h = ALIGN[attr(a, 'horizontal')];
    const v = attr(a, 'vertical');
    const wrap = on(attr(a, 'wrapText'));
    const indent = Math.min(+(attr(a, 'indent') || 0), 15);
    const lines = [f.under && 'underline', f.strike && 'line-through'].filter(Boolean).join(' ');
    const css = [
      f.bold && 'font-weight:600', f.italic && 'font-style:italic', lines && `text-decoration:${lines}`,
      f.color && f.color !== '000000' && f.color !== theme[1]?.toUpperCase() && `color:#${f.color}`,
      f.color && fill && (f.color === '000000' || f.color === theme[1]?.toUpperCase()) && `color:#${f.color}`,
      f.size && base.size && f.size !== base.size && `font-size:${Math.round(Math.min(f.size / base.size, 6) * FONT_PX * 10) / 10}px`,
      f.name && f.name !== base.name && `font-family:"${f.name}","Segoe UI",system-ui,sans-serif`,
      fill && `background:#${fill}`,
      h && `text-align:${h}`,
      v === 'top' ? 'vertical-align:top' : v === 'center' || v === 'distributed' || v === 'justify' ? 'vertical-align:middle' : '',
      wrap && 'white-space:pre-wrap;overflow-wrap:break-word',
      indent && `padding-${h === 'right' ? 'right' : 'left'}:${7 + indent * 9}px`,
    ].filter(Boolean).join(';');
    const px = f.size && base.size ? f.size / base.size * FONT_PX : FONT_PX;
    return { css, fill, wrap, px, spills: !wrap && (!h || h === 'left'), border: borders[+attr(attrs, 'borderId')] || {} };
  });
  return { xfs };
}

// Los estilos de una hoja: el de cada celda, el de las filas y columnas enteras y el alto de las filas
export function sheetCells(xml, lastRow) {
  const cells = new Map(); // fila -> [estilo por columna]
  const rows = new Map(); // fila -> { s, px }
  const cols = [];
  const view = /<(?:[\w.-]+:)?sheetView\s([^>]*)>/.exec(xml);
  const end = xml.search(/<(?:[\w.-]+:)?sheetData[\s/>]/);
  for (const m of xml.slice(0, Math.max(end, 0)).matchAll(/<(?:[\w.-]+:)?col\s([^>]*)>/g)) {
    const s = +(attr(m[1], 'style') || 0);
    if (s) for (let c = +attr(m[1], 'min') - 1, to = Math.min(+attr(m[1], 'max'), 1000); c < to; c++) cols[c] = s;
  }
  const re = /<(?:[\w.-]+:)?(row|c)(?=[\s/>])([^>]*)>/g;
  re.lastIndex = Math.max(end, 0);
  let y = -1, x = -1, line = null, m;
  while ((m = re.exec(xml))) {
    const a = m[2];
    if (m[1] === 'row') {
      const r = attr(a, 'r');
      y = r ? r - 1 : y + 1;
      if (y > lastRow) break;
      x = -1;
      cells.set(y, line = []);
      const s = on(attr(a, 'customFormat')) ? +(attr(a, 's') || 0) : 0;
      const px = on(attr(a, 'customHeight')) ? Math.min(Math.round(+(attr(a, 'ht') || 0) * 96 / 72), 546) : 0;
      if (s || px) rows.set(y, { s, px });
      continue;
    }
    if (!line) continue;
    const ref = /(?:^|\s)r="([A-Z]+)/.exec(a);
    if (ref) { x = 0; for (const ch of ref[1]) x = x * 26 + ch.charCodeAt(0) - 64; x--; } else x++;
    line[x] = +(/(?:^|\s)s="(\d+)"/.exec(a)?.[1] || 0);
  }
  return {
    grid: !/^(0|false)$/.test(attr(view?.[1], 'showGridLines') || '1'),
    height: (r) => rows.get(r)?.px || 0,
    at: (r, c) => cells.get(r)?.[c] ?? (rows.get(r)?.s || cols[c] || 0),
  };
}

// Lee el libro: { sheet(nombre, últimaFila), css() }
export async function sheetStyles(buf) {
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(buf);
  const read = async (n) => (n && zip.file(n) ? zip.file(n).async('string') : '');
  const rels = (xml) => items(bare(xml), 'Relationship').map((r) => ({ id: attr(r.attrs, 'Id'), type: attr(r.attrs, 'Type') || '', target: attr(r.attrs, 'Target') || '' }));
  const bookFile = rels(await read('_rels/.rels')).find((r) => r.type.endsWith('/officeDocument'))?.target.replace(/^\//, '') || 'xl/workbook.xml';
  const dir = path.posix.dirname(bookFile);
  const full = (t) => (t.startsWith('/') ? t.slice(1) : path.posix.join(dir, t));
  const links = rels(await read(`${dir}/_rels/${path.posix.basename(bookFile)}.rels`));
  const part = (kind) => { const r = links.find((l) => l.type.endsWith(`/${kind}`)); return r && full(r.target); };
  const { xfs } = parseStyles(await read(part('styles')), await read(part('theme')));
  // r:id lleva prefijo: se busca con el que tenga
  const files = new Map([...(await read(bookFile)).matchAll(/<(?:[\w.-]+:)?sheet\s([^>]*)>/g)].map((m) => {
    const id = /\s[\w.-]+:id="([^"]*)"/.exec(` ${m[1]}`)?.[1];
    const l = links.find((r) => r.id === id);
    return [attr(m[1], 'name'), l && full(l.target)];
  }));
  const classes = new Map(); // css -> clase
  const byKey = new Map();
  const none = { css: '', border: {} };
  return {
    async sheet(name, lastRow) {
      const s = sheetCells(await read(files.get(name)), lastRow + 1);
      const xf = (r, c) => xfs[s.at(r, c)] || none;
      return {
        grid: s.grid,
        height: s.height,
        wrap: (r, c) => !!xf(r, c).wrap,
        // Lo que ocuparía un texto que puede salirse por la derecha (a ojo, por lo alto); 0 si no puede
        spill: (r, c, text) => (xf(r, c).spills === false || /\n/.test(text) ? 0 : Math.ceil(text.length * (xf(r, c).px || FONT_PX) * 0.6) + 14),
        // La clase de una celda (r2 y c2: hasta dónde llega si está combinada). Cada raya es de una sola
        // celda: la de la derecha y la de abajo, también las que Excel apunta en la vecina
        cls(r, c, r2 = r, c2 = c) {
          const a = s.at(r, c);
          const right = xf(r, c2).border.right || xf(r, c2 + 1).border.left || '';
          const bottom = xf(r2, c).border.bottom || xf(r2 + 1, c).border.top || '';
          if (!a && !right && !bottom) return '';
          const key = `${a}|${right}|${bottom}`;
          let k = byKey.get(key);
          if (k === undefined) {
            const x = xfs[a] || none;
            const line = (side, v) => (v ? `border-${side}:${v}` : x.fill ? `border-${side}-color:#${x.fill}` : '');
            const css = [x.css, line('right', right), line('bottom', bottom)].filter(Boolean).join(';');
            if (css && !classes.has(css)) classes.set(css, `x${classes.size}`);
            byKey.set(key, k = css ? classes.get(css) : '');
          }
          return k;
        },
      };
    },
    css: () => [...classes].map(([css, k]) => `td.${k}{${css}}`).join('\n'),
  };
}
