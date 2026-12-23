// Markdown de la vista previa del panel, como en GitHub: títulos con su enlace (#seccion), cabecera YAML
// en una tabla, código coloreado, fórmulas (KaTeX, ya pintadas aquí) y diagramas de Mermaid (los pinta la
// página). Devuelve las piezas de la página; docview.mjs la monta, la sirve y le pone la CSP.
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const lazy = (name) => { let m; return () => { if (m === undefined) { try { m = require(name); } catch { m = null; } } return m; }; };
const katexLib = lazy('katex');
const hljsLib = lazy('@highlightjs/cdn-assets/highlight.min.js');

const CSS = `
.page { overflow-wrap: break-word; }
.page :is(h1, h2, h3, h4, h5, h6) { scroll-margin-top: 16px; }
.page :is(h1, h2) { padding-bottom: .25em; border-bottom: 1px solid var(--line); }
.page table { display: block; max-width: 100%; width: max-content; overflow: auto; }
.page li:has(> input[type=checkbox]) { list-style: none; } .page li > input[type=checkbox] { margin: 0 .5em 0 -1.4em; vertical-align: middle; }
.page hr { border: 0; border-top: 1px solid var(--line); margin: 2em 0; }
.page .fm { font-size: 13px; margin: 0 0 2em; } .page .fm th { text-align: left; font-weight: 600; background: var(--head); }
.page .math { overflow-x: auto; overflow-y: hidden; margin: 1em 0; text-align: center; }
.page .mmd { margin: 1em 0; text-align: center; } .page .mmd svg { max-width: 100%; height: auto; } .page .mmd pre { text-align: left; }
.page .mmd-err { color: #a64b2a; font-size: 12.5px; text-align: left; }
.page pre code.hljs { background: none; padding: 0; }
`;

// El identificador de un título, como lo hace GitHub (para que valgan los índices)
export function slugger() {
  const seen = new Map();
  return (text) => {
    const base = text.toLowerCase().trim().replace(/<[^>]*>/g, '').replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '').replace(/ /g, '-');
    let id = base;
    while (seen.has(id)) { seen.set(base, seen.get(base) + 1); id = `${base}-${seen.get(base)}`; }
    seen.set(id, 0);
    return id;
  };
}

// Cabecera YAML (---): una tabla con sus claves; lo que no sea «clave: valor» se une a la de arriba
export function frontMatter(text) {
  const m = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { rows: [], body: text.replace(/^﻿/, '') };
  const rows = [];
  for (const l of m[1].split(/\r?\n/)) {
    const kv = /^([\w][\w .-]*):(?:\s+(.*)|)$/.exec(l);
    if (kv) rows.push([kv[1], (kv[2] || '').replace(/^(["'])(.*)\1$/, '$2')]);
    else if (l.trim() && !/^\s*#/.test(l)) {
      if (!rows.length) return { rows: [], body: text };
      const last = rows.at(-1);
      last[1] += (last[1] ? '\n' : '') + l.trim();
    }
  }
  return rows.length ? { rows, body: text.slice(m[0].length) } : { rows: [], body: text };
}

// Etiquetas que GitHub tampoco deja pasar (los scripts ya los para la CSP)
const RAW = /<(\/?)(script|style|iframe|meta|link|base|form|object|embed|title|textarea|xmp|noembed|noframes|plaintext)(?=[\s/>])/gi;

// file, root: para que un enlace a un documento de fuera de la raíz servida también se pueda abrir (ext(ruta))
export async function markdownParts(text, { file, root, base, ext }) {
  const { Marked } = await import('marked');
  const katex = katexLib();
  const hljs = hljsLib();
  const slug = slugger();
  const used = { math: false, code: false, mermaid: false };
  const tex = (src, displayMode) => { used.math = true; try { return katex.renderToString(src, { displayMode, throwOnError: false, output: 'html' }); } catch { return esc(src); } };
  // Las mismas reglas que el chat (app.js): sin confundir importes ni variables con fórmulas
  const math = [{
    name: 'mathBlock', level: 'block', start: (s) => s.match(/\$\$|\\\[/)?.index,
    tokenizer(s) {
      const m = /^\$\$([\s\S]+?)\$\$[^\S\n]*(?:\n|$)/.exec(s) || /^\\\[([\s\S]+?)\\\][^\S\n]*(?:\n|$)/.exec(s);
      return m ? { type: 'mathBlock', raw: m[0], text: m[1].trim() } : undefined;
    },
    renderer: (t) => `<div class="math">${tex(t.text, true)}</div>`,
  }, {
    name: 'mathInline', level: 'inline', start: (s) => s.match(/\$|\\\(/)?.index,
    tokenizer(s) {
      const m = /^\$\$([^$]+?)\$\$/.exec(s) || /^\$(?![\s$])([^$\n]+?)(?<!\s)\$(?![\w$])/.exec(s) || /^\\\(([^\n]+?)\\\)/.exec(s);
      return m ? { type: 'mathInline', raw: m[0], text: m[1].trim(), display: m[0].startsWith('$$') } : undefined;
    },
    renderer: (t) => tex(t.text, t.display),
  }];
  // Un enlace a un archivo que queda fuera de la raíz: con su ruta entera, para que lo abra el panel
  const link = (href) => {
    if (!href || /^(#|\/|[a-z][\w+.-]*:)/i.test(href)) return href;
    try {
      const [p, hash = ''] = href.split('#');
      const abs = path.resolve(path.dirname(file), decodeURIComponent(p.split('?')[0]));
      const rel = path.relative(root, abs);
      return rel.startsWith('..') || path.isAbsolute(rel) ? ext(abs) + (hash && `#${hash}`) : href;
    } catch { return href; }
  };
  const marked = new Marked({
    gfm: true,
    extensions: katex ? math : [],
    walkTokens(t) { if (t.type === 'link') t.href = link(t.href); },
    renderer: {
      heading({ tokens, depth }) {
        const html = this.parser.parseInline(tokens);
        return `<h${depth} id="${esc(slug(this.parser.parseInline(tokens, this.parser.textRenderer)))}">${html}</h${depth}>\n`;
      },
      html: ({ text: t }) => t.replace(RAW, '&lt;$1$2'),
      code({ text: t, lang }) {
        const l = (lang || '').trim().split(/[\s{]/)[0].toLowerCase();
        if (l === 'mermaid') { used.mermaid = true; return `<div class="mmd"><pre><code>${esc(t)}</code></pre></div>\n`; }
        if (l === 'math' && katex) return `<div class="math">${tex(t, true)}</div>\n`;
        const known = l && hljs?.getLanguage(l);
        if (known) used.code = true;
        return `<pre><code${known ? ' class="hljs"' : ''}>${known ? hljs.highlight(t, { language: l, ignoreIllegals: true }).value : esc(t)}</code></pre>\n`;
      },
    },
  });
  const fm = frontMatter(text);
  const html = marked.parse(fm.body);
  const table = fm.rows.length ? `<table class="fm"><tbody>${fm.rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v).replace(/\n/g, '<br>')}</td></tr>`).join('')}</tbody></table>` : '';
  return {
    body: `<article class="page">${table}${html || '<p class="note">El documento está vacío.</p>'}</article>`,
    css: CSS,
    head: `${used.math ? `<link rel="stylesheet" href="${base}katex/katex.min.css">` : ''}${used.code ? `<link rel="stylesheet" href="${base}hljs.css">` : ''}`,
    src: used.mermaid ? `${base}mermaid.min.js` : '',
    script: used.mermaid ? `
mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'default', fontFamily: 'system-ui, sans-serif', flowchart: { htmlLabels: false } });
for (const [i, el] of [...document.querySelectorAll('.mmd')].entries()) {
  try { el.innerHTML = (await mermaid.render('mmd-' + i, el.textContent)).svg; }
  catch (e) {
    document.getElementById('dmmd-' + i)?.remove();
    const p = document.createElement('p');
    p.className = 'mmd-err';
    p.textContent = 'El diagrama tiene un error: ' + String(e?.message || e).split('\\n')[0];
    el.append(p);
  }
}` : '',
  };
}

// Lo que cargan esas páginas (nada más de node_modules)
export function libFile(rel) {
  const at = (name) => { try { return require.resolve(name); } catch { return null; } };
  if (rel === 'mermaid.min.js') return at('mermaid/dist/mermaid.min.js');
  if (rel === 'hljs.css') return at('@highlightjs/cdn-assets/styles/github.min.css');
  if (rel === 'katex/katex.min.css') return at('katex/dist/katex.min.css');
  const font = /^katex\/fonts\/([\w-]+\.(?:woff2?|ttf))$/.exec(rel);
  return font ? at(`katex/dist/fonts/${font[1]}`) : null;
}
