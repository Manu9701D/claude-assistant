// Datos para el repaso diario de mejoras (instrucciones en tools/radar.md): lo que se puede saber sin gastar
// del plan. Solo lee; no instala nada ni toca la app.
//   node tools/radar.cjs            deja el resumen del día en <datos>/radar/datos.md
//   node tools/radar.cjs enviar     manda las ideas propuestas al servidor del asistente móvil, para su resumen de la mañana
// Lo ya enseñado otros días no se repite (<datos>/radar/visto.json); en el mismo día, la salida es la misma.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { DEV_DIR, PROD_DATA, readJson, git } = require('./common.cjs');

const DIR = path.join(PROD_DATA, 'radar');
const SEEN = path.join(DIR, 'visto.json');
// Lo que se busca en GitHub además de las tendencias generales (la API sin cuenta admite 10 búsquedas por minuto)
const SEARCHES = [
  ['Claude Code', 'topic:claude-code', 90],
  ['Agentes de código', 'topic:coding-agent', 180],
  ['Electron', 'topic:electron', 365],
  ['Tauri (Rust)', 'topic:tauri', 365],
  ['Terminales', 'topic:terminal-emulator', 730],
];

const pad = (n) => String(n).padStart(2, '0');
const day = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const daysAgo = (n) => day(new Date(Date.now() - n * 86400000));

async function get(url, json) {
  const r = await fetch(url, { headers: { 'user-agent': 'radar' }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return json ? r.json() : r.text();
}
// La salida de un programa, también si acaba con error (npm audit sale con 1 cuando encuentra algo)
const run = (cmd, args, opts) => new Promise((resolve, reject) => execFile(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 40000, maxBuffer: 1 << 25, ...opts }, (e, stdout) => (stdout ? resolve(stdout) : reject(e || new Error('sin respuesta')))));
const decode = (s) => s.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

// Los repositorios de una página de tendencias de GitHub (no tiene API)
function parseTrending(html) {
  return html.split('<article').slice(1).map((a) => {
    const name = /<h2[\s\S]*?href="\/([^"/]+\/[^"/]+)"/.exec(a)?.[1];
    return name && {
      name,
      desc: decode(/<p class="col-9[^>]*>([\s\S]*?)<\/p>/.exec(a)?.[1] || ''),
      lang: decode(/itemprop="programmingLanguage">([^<]*)/.exec(a)?.[1] || ''),
      stars: /([\d,]+) stars (?:today|this week)/.exec(a)?.[1]?.replace(/,/g, '') || '',
    };
  }).filter(Boolean);
}

// Historias de Hacker News, de más a menos votos
const hnStories = (hits) => hits.map((h) => ({ id: h.objectID, title: String(h.title || '').slice(0, 160), points: h.points || 0, url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}` }))
  .sort((a, b) => b.points - a.points).slice(0, 25);

// Las versiones del registro de cambios de Claude Code posteriores a «since»
function changesSince(md, since) {
  const parts = md.split(/^## (?=\d)/m).slice(1).map((p) => ({ v: p.slice(0, p.indexOf('\n')).trim(), body: p.slice(p.indexOf('\n')).trim() }));
  const at = parts.findIndex((p) => p.v === since);
  return parts.slice(0, at < 0 ? 5 : at);
}

// Líneas repetidas de un registro, agrupadas: { texto, veces, última }
function groupLog(text, sinceDay) {
  const groups = new Map();
  for (const l of text.split(/\r?\n/)) {
    const m = /^(\d{4}-\d\d-\d\d)T\S+ (.*)$/.exec(l);
    if (!m || m[1] < sinceDay || /, pila:$| pila:$|vuelve a responder/.test(m[2])) continue;
    const key = m[2].split(' · ')[0].replace(/\d+ ms/, 'N ms').slice(0, 200);
    const g = groups.get(key) || { text: key, times: 0, last: '', max: 0 };
    g.times++; g.last = m[1]; g.max = Math.max(g.max, Number(/(\d+) ms/.exec(m[2])?.[1]) || 0);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.times - a.times);
}

async function main() {
  fs.mkdirSync(DIR, { recursive: true });
  const today = day();
  const seen = readJson(SEEN) || { repos: {}, cc: {} }; // repos: nombre -> día en que salió; cc: { dia, desde, ultima }
  seen.hn ||= {}; // historias de Hacker News: id -> día en que salió
  for (const id of Object.keys(seen.hn)) if (seen.hn[id] < daysAgo(10)) delete seen.hn[id];
  const out = [`# Datos del ${today}`];
  const jobs = []; // las secciones se consultan a la vez y salen en este orden
  const section = (title, fn) => jobs.push((async () => {
    let body;
    try { body = await fn(); } catch (e) { body = `No se ha podido consultar: ${e.message}`; } // sin red, el resto sigue valiendo
    return `\n## ${title}\n${body || 'Nada nuevo.'}`;
  })());
  const fresh = (list) => list.filter((r) => (seen.repos[r.name] ||= today) === today)
    .map((r) => `- ${r.name}${r.lang ? ` [${r.lang}]` : ''}${r.stars ? ` ★${r.stars}` : ''}: ${r.desc.slice(0, 220)}`).join('\n');

  section('Fallos y bloqueos de la app en uso (30 días)', () => ['errores.log', 'cuelgues.log'].map((f) => {
    const file = path.join(PROD_DATA, f);
    const list = fs.existsSync(file) ? groupLog(fs.readFileSync(file, 'utf8'), daysAgo(30)).slice(0, 12) : [];
    return `${f}:\n${list.map((g) => `- ${g.times}× ${g.text}${g.max ? ` (máx. ${g.max} ms)` : ''} · última ${g.last}`).join('\n') || '- nada'}`;
  }).join('\n'));

  // Memoria privada (la del Administrador de tareas cuenta varias veces la compartida entre procesos)
  section('Memoria privada, ahora', async () => {
    if (process.platform !== 'win32') return '';
    const ps = "$ProgressPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Filter \"Name='Claude Assistant.exe' or Name='claude.exe'\" | Select-Object Name,ProcessId,ParentProcessId,CommandLine,PrivatePageCount | ConvertTo-Json -Compress";
    const all = [].concat(JSON.parse(await run('powershell', ['-NoProfile', '-Command', ps]) || '[]'));
    const mb = (list) => Math.round(list.reduce((n, p) => n + Number(p.PrivatePageCount), 0) / 1048576);
    const type = (p) => /--type=([\w-]+)/.exec(p.CommandLine || '')?.[1] || 'principal';
    const lines = all.filter((p) => p.Name !== 'claude.exe' && type(p) === 'principal' && !/watchdog/.test(p.CommandLine || '')).map((m) => {
      const own = [m, ...all.filter((p) => p.ParentProcessId === m.ProcessId && p.Name === m.Name)];
      return `- ${/claude-assistant-dev/.test(m.CommandLine || '') ? 'App de pruebas' : 'App en uso'}: ${mb(own)} MB (${own.map((p) => `${type(p)} ${mb([p])}`).join(', ')})`;
    });
    const cc = all.filter((p) => p.Name === 'claude.exe');
    return [...lines, `- Claude Code: ${mb(cc)} MB en ${cc.length} procesos`].join('\n');
  });

  section('Código', () => {
    const files = git(DEV_DIR, 'ls-files', '*.mjs', '*.js', '*.cjs', '*.css').split('\n').filter((f) => fs.existsSync(path.join(DEV_DIR, f)));
    const lines = files.map((f) => [f, fs.readFileSync(path.join(DEV_DIR, f), 'utf8').split('\n').length]).sort((a, b) => b[1] - a[1]);
    return `Mayores: ${lines.slice(0, 6).map(([f, n]) => `${f} (${n})`).join(', ')}. Total: ${lines.reduce((s, l) => s + l[1], 0)} líneas.\nÚltimos cambios:\n${git(DEV_DIR, 'log', '-8', '--format=- %cs %s')}`;
  });

  section('Dependencias con versión nueva', async () => {
    const pkg = readJson(path.join(DEV_DIR, 'package.json'));
    const lock = readJson(path.join(DEV_DIR, 'package-lock.json'));
    const deps = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies }).filter(([, v]) => !/^https?:/.test(v)).map(([n]) => n);
    const rows = await Promise.all(deps.map(async (n) => {
      const have = lock.packages[`node_modules/${n}`]?.version;
      try {
        const last = (await get(`https://registry.npmjs.org/${n}/latest`, true)).version;
        return last === have ? '' : `- ${n}: ${have} → ${last}${last.split('.')[0] !== have?.split('.')[0] ? ' (cambio mayor)' : ''}`;
      } catch (e) { return `- ${n}: sin consultar (${e.message})`; }
    }));
    return rows.filter(Boolean).join('\n');
  });

  section('Electron', async () => {
    const have = readJson(path.join(DEV_DIR, 'package-lock.json')).packages['node_modules/electron'].version;
    const tags = await get('https://registry.npmjs.org/-/package/electron/dist-tags', true);
    const major = have.split('.')[0];
    return `En uso ${have}; último parche de la ${major}: ${tags[`${major}-x-y`] || '¿?'}; última estable: ${tags.latest}. Pinta webs ajenas: los parches son de seguridad.`;
  });

  section('Vulnerabilidades conocidas (npm audit)', async () => {
    const r = JSON.parse(await run('npm audit --omit=dev --json', [], { cwd: DEV_DIR, shell: true }));
    if (!r.vulnerabilities) throw new Error(r.message || 'npm audit no ha respondido');
    const order = ['critical', 'high', 'moderate', 'low'];
    return Object.values(r.vulnerabilities).sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity))
      .map((v) => `- ${v.severity} · ${v.name}${v.isDirect ? ' (directa)' : ''}: ${v.via.filter((x) => x.title).map((x) => x.title).slice(0, 2).join(' / ').slice(0, 260) || `por ${v.via.join(', ')}`}`).join('\n');
  });

  section('Claude Code: novedades desde el último repaso', async () => {
    const md = await get('https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md');
    const last = changesSince(md, null)[0]?.v;
    if (seen.cc.dia !== today) seen.cc = { dia: today, desde: seen.cc.ultima || null };
    seen.cc.ultima = last;
    return changesSince(md, seen.cc.desde).map((c) => `### ${c.v}\n${c.body.slice(0, 5000)}`).join('\n');
  });

  for (const [title, q] of [['hoy', 'daily'], ['esta semana', 'weekly']]) {
    section(`Tendencias de GitHub: ${title}`, async () => {
      const list = parseTrending(await get(`https://github.com/trending?since=${q}`));
      if (!list.length) throw new Error('la página ha cambiado y no se entiende (parseTrending)');
      return fresh(list);
    });
  }
  // Rust aparte: es donde salen antes las piezas nativas que podrían sustituir a algo de la app
  section('Tendencias de GitHub: Rust, esta semana', async () => fresh(parseTrending(await get('https://github.com/trending/rust?since=weekly'))));
  // Lo que se hace viral fuera de GitHub (API pública de Hacker News, sin cuenta)
  section('Hacker News: lo más votado de los últimos 3 días', async () => {
    const r = await get(`https://hn.algolia.com/api/v1/search?tags=story&hitsPerPage=40&numericFilters=points%3E150,created_at_i%3E${Math.floor(Date.now() / 1000) - 3 * 86400}`, true);
    return hnStories(r.hits).filter((h) => (seen.hn[h.id] ||= today) === today).map((h) => `- ▲${h.points} ${h.title} · ${h.url}`).join('\n');
  });
  for (const [title, q, age] of SEARCHES) {
    section(`Repositorios nuevos: ${title} (creados en los últimos ${age} días)`, async () => {
      const r = await get(`https://api.github.com/search/repositories?q=${encodeURIComponent(`${q} created:>${daysAgo(age)}`)}&sort=stars&per_page=12`, true);
      return fresh(r.items.map((i) => ({ name: i.full_name, desc: i.description || '', lang: i.language, stars: i.stargazers_count })));
    });
  }

  out.push(...await Promise.all(jobs));
  const text = out.join('\n') + '\n';
  fs.writeFileSync(path.join(DIR, 'datos.md'), text);
  fs.writeFileSync(SEEN, JSON.stringify(seen, null, 1));
  // Solo la ruta: por la terminal, la propia app recortaría una salida tan larga (trim.mjs)
  console.log(`Datos del ${today}: ${path.join(DIR, 'datos.md')} (léelo con Read)\nInformes e ideas: ${DIR}`);
}

// Las ideas propuestas de ideas.md: { id, texto }, con su frase «Móvil:» (o el título)
function parseIdeas(md) {
  return md.split(/^## Cerradas/m)[0].split(/^### (?=R-\d+)/m).slice(1).map((b) => {
    const [, id, title] = /^(R-\d+)\s*·\s*(.+)/.exec(b) || [];
    if (!id || !/^Estado:\s*propuesta/m.test(b)) return null;
    return { id, texto: (/^Móvil:\s*(.+)/m.exec(b)?.[1] || title).trim() };
  }).filter(Boolean);
}

// Van todas las propuestas cada vez (si un día falla, no se pierde nada); el servidor recuerda las ya contadas
function send() {
  const file = path.join(os.homedir(), 'Documents', 'asistente-movil', 'tools', 'servidor.env');
  const env = Object.fromEntries([...fs.readFileSync(file, 'utf8').matchAll(/^(\w+)="?([^"\r\n]*)"?/gm)].map((m) => [m[1], m[2]]));
  const ideas = parseIdeas(fs.readFileSync(path.join(DIR, 'ideas.md'), 'utf8'));
  const dest = '/home/asistente/datos/mejoras.json';
  execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-i', env.KEY, env.SSH, `sudo -u asistente sh -c 'umask 077; cat > ${dest}.tmp && mv ${dest}.tmp ${dest}'`],
    { input: JSON.stringify({ fecha: day(), ideas }), timeout: 40000, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  console.log(`Enviadas al asistente móvil: ${ideas.map((i) => i.id).join(', ') || 'ninguna idea abierta'}.`);
}

module.exports = { parseTrending, hnStories, changesSince, groupLog, parseIdeas };
if (require.main === module) (process.argv[2] === 'enviar' ? (async () => send())() : main()).catch((e) => { console.error(e.message); process.exit(1); });
