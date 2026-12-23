// Los avisos de Claude Code que se leen de su pantalla (dialog.js), contados en español: qué se pide, por encima,
// y qué significa cada respuesta. Lo que no se conoce se enseña tal cual, con sus propias opciones.
// Devuelve { title, about, path, labels, buttons, known }: `labels` va a la par que d.options (el texto original sigue
// siendo el que se busca en la pantalla al contestar) y `buttons`, solo lo que no se contesta eligiendo una opción.
const AVISOS = [
  { is: /adding a new directory|hasn't worked here before/i, title: '¿Dejas que Claude use también esta carpeta?', path: true,
    about: 'No es un error: además de la carpeta principal, el preset puede trabajar en esta, y Claude Code pide permiso antes. Tu respuesta vale solo para esta conversación.',
    answers: [['No, start without it', 'La conversación empieza igual, pero sin acceso a esa carpeta'], ['Yes, add it', 'Podrá leer, cambiar y ejecutar archivos ahí, y cargará sus skills, comandos y agentes']] },
  { is: /accessing workspace|do you trust the files|trust this (folder|repository)/i, title: '¿Te fías de esta carpeta?', path: true,
    about: 'No es un error: Claude Code lo pregunta la primera vez que se abre en una carpeta. Di que sí solo si es tuya o conoces su origen.',
    answers: [['Yes, I trust this folder', 'Podrá leer, cambiar y ejecutar archivos aquí, y se aplicará la configuración que traiga'], ['No, exit', 'Claude Code se cierra sin tocar nada']] },
  { is: /new mcp servers? found|\d+ new mcp servers/i, title: 'Este proyecto trae conectores nuevos (MCP)', keep: true,
    about: 'Son programas que dan herramientas a Claude y pueden ejecutar código en tu equipo. Actívalos solo si conoces el proyecto.' },
  { is: /allow external claude\.md|external imports/i, title: 'Las instrucciones del proyecto leen archivos de fuera', keep: true,
    about: 'Su CLAUDE.md incluye archivos que están en otras carpetas. Permítelo si el proyecto es tuyo; no lo hagas con proyectos de otras personas.' },
  { is: /resum\w+ (this conversation|session|the full session|from (a )?summary)/i, title: 'Esta conversación es larga: ¿cómo la retomo?', keep: true,
    about: 'Entera gasta más plan. Con un resumen gasta menos, pero se pierden detalles.' },
  { is: /custom api key/i, title: 'Hay una clave de API en tu equipo', keep: true,
    about: 'Si la usas, el gasto se cobra en la cuenta de esa clave en vez de salir de tu plan de Claude.' },
  { is: /settings (error|warning)/i, title: 'Hay un error en la configuración de Claude Code', keep: true,
    about: 'Una parte no es válida. Puedes seguir sin ella o salir para corregirla.' },
  { is: /bypass permissions mode/i, title: 'Vas a dar acceso total a Claude',
    about: 'Con el acceso total, Claude actúa en tu equipo sin pedirte permiso, y lo que haga queda bajo tu responsabilidad.' },
  { is: /managed settings require/i, title: 'Tu organización ha cambiado la configuración', keep: true,
    about: 'Claude Code pide que la apruebes antes de aplicarla. Acéptala solo si la esperabas.' },
];
// Respuestas que se repiten; el orden importa (de lo concreto a lo general)
const RESPUESTAS = [
  [/^no, start without it$/i, 'No, empezar sin ella'],
  [/^yes, add it$/i, 'Sí, añadirla'],
  [/^yes, i trust this folder( and its repository)?$/i, 'Sí, me fío'],
  [/^yes, i trust these settings$/i, 'Sí, aceptarla'],
  [/^yes, i accept$/i, 'Sí, lo acepto'],
  [/^no, exit$/i, 'No, cerrar Claude Code'],
  [/^exit and fix manually$/i, 'Salir y corregirla a mano'],
  [/^continue without these settings$/i, 'Seguir sin esa parte'],
  [/^fix with claude$/i, 'Que la corrija Claude'],
  [/^use this and all future mcp servers in this project$/i, 'Usar este y los que se añadan después en este proyecto'],
  [/^use this mcp server$/i, 'Usar este conector'],
  [/^continue without using this mcp server$/i, 'Seguir sin él'],
  [/^yes, allow external imports$/i, 'Sí, permitir que los lea'],
  [/^no, disable external imports$/i, 'No, sin esos archivos'],
  [/^resume from summary\b.*$/i, 'Con un resumen (gasta menos)'],
  [/^resume full session as-is$/i, 'Entera, tal como está'],
  [/^don'?t ask me again$/i, 'No volver a preguntar'],
  [/^yes$/i, 'Sí'],
  [/^no( \(recommended\))?$/i, (m) => (m[1] ? 'No (recomendado)' : 'No')],
  [/^cancel$/i, 'Cancelar'],
  [/^continue$/i, 'Continuar'],
];
function answerLabel(s) {
  for (const [re, to] of RESPUESTAS) {
    const m = re.exec(s);
    if (m) return typeof to === 'function' ? to(m) : to;
  }
  return s;
}

// «Adding a new directory» de una carpeta que ya está en el preset (`dirs`): no hay nada que preguntar.
// Devuelve la posición de «Yes, add it», o -1 si es otra carpeta u otro aviso
function presetDir(d, dirs, win) {
  if (!dirs?.length || !/^adding a new directory:?$/i.test(d.title.trim())) return -1;
  // La ruta va la primera; si es larga, partida en varias líneas (y sin línea en blanco detrás si hay poca altura)
  const flat = (s) => { const x = s.replace(/\s+/g, '').replace(/(.)[\\/]+$/, '$1'); return win ? x.replace(/\//g, '\\').toLowerCase() : x; };
  const lines = d.text.trim().split('\n').slice(0, 5);
  if (!lines.some((_, i) => { const shown = flat(lines.slice(0, i + 1).join('')); return shown && dirs.some((x) => flat(x) === shown); })) return -1;
  return d.options.findIndex((o) => /^yes, add it$/i.test(o.label));
}

const findAviso = (d) => (d.stuck ? null : AVISOS.find((x) => x.is.test(d.title)) || AVISOS.find((x) => x.is.test(d.text)));

// Si de un aviso conocido no se leen todas sus respuestas (pantalla baja o a medio pintar), se ponen las que tiene
// siempre: nunca se queda en un «Continuar» que contestaría la marcada sin decir cuál es
function completeDialog(d) {
  const want = d && findAviso(d)?.answers;
  if (!want || d.multi || d.options.length >= want.length) return d;
  const options = want.map(([label]) => d.options.find((o) => o.label === label) || { label, desc: '', on: false });
  return { ...d, options, key: JSON.stringify([d.title, d.text.slice(0, 400), options.map((o) => o.label)]) };
}

function explainDialog(d) {
  const foot = d.foot || '';
  const a = findAviso(d);
  // Hay algo que elegir y no se ha podido leer qué: Enter contestaría a ciegas
  const blind = !d.options.length && /\benter\b.{0,8}\b(confirm|select)\b/i.test(foot);
  const path = a?.path ? (d.text || '').split('\n').map((l) => l.trim()).find((l) => /^([A-Za-z]:[\\/]|[~/])\S?/.test(l)) || '' : '';
  const buttons = [];
  if (d.multi) {
    if (d.esc) buttons.push({ key: 'esc', label: /reject all/i.test(foot) ? 'Rechazar todos' : 'Cancelar' });
    buttons.push({ key: 'enter', label: 'Confirmar', primary: true });
  } else if (!d.options.length) {
    if (d.esc && foot) buttons.push({ key: 'esc', label: /esc\w* to (exit|quit)/i.test(foot) ? 'Cerrar Claude Code' : 'Cancelar' });
    if (!blind) buttons.push({ key: 'enter', label: 'Continuar', primary: true });
  } else if (!a && /esc\w* to (cancel|close|go back|dismiss|skip)/i.test(foot) && !d.options.some((o) => /^(no|cancel|never)\b/i.test(o.label))) {
    buttons.push({ key: 'esc', label: 'Cancelar' });
  }
  return {
    blind, descs: d.options.map((o) => a?.answers?.find(([l]) => l === o.label)?.[1] || o.desc || ''),
    known: !!a, title: a?.title || d.title || 'Claude Code pregunta', about: a?.about || '', path,
    // Con `keep`, el aviso nombra cosas que hay que ver para decidir (qué servidor, qué error)
    open: !!a?.keep, labels: d.options.map((o) => answerLabel(o.label)), buttons,
  };
}
if (typeof module !== 'undefined') module.exports = { explainDialog, completeDialog, presetDir, answerLabel };
