// Lee un diálogo cualquiera de Claude Code en las líneas de su pantalla, para enseñarlo como tarjeta en el
// chat (terminal.js, watchDialog). No depende de qué diálogo sea: así sirven también los que aún no existen.
// Se reconoce por su forma: no está el campo de texto (una línea ❯ entre rayas) y hay una lista con una
// opción marcada (❯) o un pie que dice qué teclas pulsar («Enter to confirm · Esc to cancel»).
const DIALOG = {
  rule: /^\s*[╭╰┌└]?[─━▔═]{10,}/,
  box: /^(\s*)[│┃](.*?)[│┃]?\s*$/,
  mark: /^(\s*)[❯›]\s+(\S.*?)\s*$/,
  check: /^[✔✓●○◉◯]\s+/, // la opción en uso lleva una marca delante, que la mete hacia dentro
  number: /^(\d+)\.\s+(.*)$/,
  foot: /\b(enter|return|esc|escape|space|tab|any key|[yn]\/[yn])\b.{0,24}\b(to|continue)\b|press .{0,20}\b(key|enter)\b|↑\/?↓/i,
  ignore: /esc to interrupt|shift\+tab to cycle/i,
};

function readDialog(raw) {
  const lines = raw.map((l) => { const m = DIALOG.box.exec(l); return (m ? `${m[1]} ${m[2]}` : l).replace(/\s+$/, ''); });
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  if (!lines.length) return null;
  // El campo de texto (tras una raya) a la vista: no hay diálogo
  for (let i = lines.length - 1; i > 0; i--) if (/^\s?[❯>!]\s/.test(`${lines[i]} `) && DIALOG.rule.test(lines[i - 1]) && (!lines[i + 1] || DIALOG.rule.test(lines[i + 1]) || !DIALOG.number.test(lines[i].replace(/^\s?[❯>!]\s+/, '')))) return null;
  const tail = Math.max(0, lines.length - 6);
  let footAt = lines.findLastIndex((l, i) => i >= tail && DIALOG.foot.test(l) && !DIALOG.ignore.test(l));
  const markAt = lines.findLastIndex((l) => DIALOG.mark.test(l));
  // Opciones: las líneas alineadas con la marcada; las más metidas son su explicación
  let options = [], first = -1;
  if (markAt >= 0 && (footAt < 0 || markAt < footAt)) {
    const m = DIALOG.mark.exec(lines[markAt]);
    const markCol = lines[markAt].indexOf(m[2], m[1].length + 1);
    const col = markCol + (DIALOG.check.exec(m[2])?.[0].length || 0);
    const numbered = DIALOG.number.test(m[2]);
    const indent = (l) => { const s = l.trimStart(); return l.length - s.length + (DIALOG.check.exec(s)?.[0].length || 0); };
    const text = (i) => lines[i].slice(i === markAt ? markCol : 0).trim().replace(/^[↑↓]\s+(?=\d+\.)/, '');
    const isOpt = (i) => i === markAt || (numbered
      ? DIALOG.number.test(text(i)) && Math.abs((/^\s*(?:[↑↓]\s+)?/.exec(lines[i])[0].length) - col) <= 1
      : indent(lines[i]) === col);
    const more = (i) => lines[i].trim() && indent(lines[i]) > col;
    const end = footAt >= 0 ? footAt : lines.length;
    let a = markAt, b = markAt;
    for (let i = markAt - 1; i >= 0 && !DIALOG.rule.test(lines[i]); i--) {
      if (isOpt(i)) a = i;
      else if (!(more(i) || (numbered && !lines[i].trim()))) break;
    }
    for (let i = markAt + 1; i < end && !DIALOG.rule.test(lines[i]); i++) {
      if (isOpt(i) || more(i)) b = i;
      else if (!(numbered && !lines[i].trim())) break;
    }
    for (let i = a; i <= b; i++) {
      if (isOpt(i)) {
        const n = DIALOG.number.exec(text(i));
        const [label, ...desc] = (n ? n[2] : text(i)).split(/\s{2,}/); // la explicación, en otra columna
        options.push({ label: label.trim(), desc: desc.join(' ').trim(), on: i === markAt });
      } else if (lines[i].trim() && options.length) {
        const o = options.at(-1);
        o.desc = `${o.desc} ${lines[i].trim()}`.trim();
      }
    }
    first = a;
    // Una sola línea «❯ …» sin pie es un mensaje del historial, no una lista
    if (footAt < 0 && (options.length < 2 || !numbered)) { options = []; first = -1; }
  }
  if (!options.length && footAt < 0) return null;
  // Texto: desde la última raya (o, sin ella, el bloque de justo encima) hasta las opciones
  const stop = first >= 0 ? first : footAt;
  let top = stop - 1;
  while (top >= 0 && stop - top < 30 && !DIALOG.rule.test(lines[top])) top--;
  const body = lines.slice(top + 1, stop).map((l) => l.trim());
  while (body.length && !body[0]) body.shift();
  while (body.length && !body.at(-1)) body.pop();
  const title = body.shift() || '';
  while (body.length && !body[0]) body.shift();
  const foot = footAt >= 0 ? lines[footAt].trim() : '';
  return {
    title, text: body.join('\n').replace(/\n{3,}/g, '\n\n'), options, foot,
    multi: options.length > 0 && /\bspace\b.{0,12}\bto\b/i.test(foot), // Espacio marca y Enter confirma
    esc: !foot || /\besc/i.test(foot),
    key: JSON.stringify([title, body.join('\n').slice(0, 400), options.map((o) => o.label)]),
  };
}
if (typeof module !== 'undefined') module.exports = { readDialog };
