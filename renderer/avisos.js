// Los avisos de Claude Code que se leen de su pantalla (dialog.js), contados en español: qué se pide, por encima,
// y qué significa cada respuesta. Lo que no se conoce se enseña tal cual, con sus propias opciones.
// Devuelve { title, about, path, labels, buttons, known }: `labels` va a la par que d.options (el texto original sigue
// siendo el que se busca en la pantalla al contestar) y `buttons`, solo lo que no se contesta eligiendo una opción.
const AVISOS = [
  { is: /adding a new directory/i, title: 'Claude quiere usar también esta carpeta', path: true,
    about: 'Esta conversación aún no ha trabajado en ella. Si la añades, podrá leer, cambiar y ejecutar archivos ahí, y cargará sus skills, comandos y agentes. Vale solo para esta conversación.' },
  { is: /accessing workspace|do you trust the files|trust this (folder|repository)/i, title: '¿Te fías de esta carpeta?', path: true,
    about: 'Si dices que sí, Claude podrá leer, cambiar y ejecutar archivos aquí, y se aplicará la configuración que traiga la carpeta. Di que sí solo si es tuya o conoces su origen.' },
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

function explainDialog(d) {
  const foot = d.foot || '';
  const a = d.stuck ? null : AVISOS.find((x) => x.is.test(d.title)) || AVISOS.find((x) => x.is.test(d.text));
  const path = a?.path ? (d.text || '').split('\n').map((l) => l.trim()).find((l) => /^([A-Za-z]:[\\/]|[~/])\S?/.test(l)) || '' : '';
  const buttons = [];
  if (d.multi) {
    if (d.esc) buttons.push({ key: 'esc', label: /reject all/i.test(foot) ? 'Rechazar todos' : 'Cancelar' });
    buttons.push({ key: 'enter', label: 'Confirmar', primary: true });
  } else if (!d.options.length) {
    if (d.esc && foot) buttons.push({ key: 'esc', label: /esc\w* to (exit|quit)/i.test(foot) ? 'Cerrar Claude Code' : 'Cancelar' });
    buttons.push({ key: 'enter', label: 'Continuar', primary: true });
  } else if (!a && /esc\w* to (cancel|close|go back|dismiss|skip)/i.test(foot) && !d.options.some((o) => /^(no|cancel|never)\b/i.test(o.label))) {
    buttons.push({ key: 'esc', label: 'Cancelar' });
  }
  return {
    known: !!a, title: a?.title || d.title || 'Claude Code pregunta', about: a?.about || '', path,
    // Con `keep`, el aviso nombra cosas que hay que ver para decidir (qué servidor, qué error)
    open: !!a?.keep, labels: d.options.map((o) => answerLabel(o.label)), buttons,
  };
}
if (typeof module !== 'undefined') module.exports = { explainDialog, answerLabel };
