// Errores de la interfaz que nadie recoge (excepciones y promesas rechazadas): van a errores.log de la carpeta
// de datos, como los del proceso principal. Se carga antes que los demás scripts, para ver también los suyos.
// Sin repetidos y con tope por carga: un fallo en bucle no debe llenar el registro.
function errorReporter(log, max = 20) {
  const seen = new Set();
  return (kind, err, where = '') => {
    try {
      const head = String(err?.message ?? err);
      if (/^ResizeObserver loop/.test(head)) return; // aviso inofensivo de Chromium
      const name = err?.name || '';
      // De la pila, solo los pasos y sin la ruta de la instalación; del mensaje, el principio
      const steps = String(err?.stack || '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 8)
        .map((l) => l.trim().replace(/(?:file|node):\S*\/((?:renderer|node_modules)\/)/g, '$1'));
      const text = `${kind}: ${name && !head.startsWith(name) ? `${name}: ` : ''}${head.replace(/\s+/g, ' ').slice(0, 300)}`;
      const at = steps.length ? steps : [where].filter(Boolean);
      const key = `${text}|${at[0] || ''}`;
      if (seen.has(key) || seen.size >= max) return;
      seen.add(key);
      log('interfaz', [text, ...at.map((s) => `    ${s}`)].join('\n'));
    } catch {} // apuntar un error nunca debe dar otro
  };
}

if (typeof window !== 'undefined') {
  const report = errorReporter((kind, text) => (window.api || window.assist)?.logError(kind, text));
  window.addEventListener('error', (e) => report('error', e.error ?? e.message, `${String(e.filename).split('/').slice(-2).join('/')}:${e.lineno}:${e.colno}`));
  window.addEventListener('unhandledrejection', (e) => report('promesa', e.reason));
}
if (typeof module !== 'undefined') module.exports = { errorReporter };
