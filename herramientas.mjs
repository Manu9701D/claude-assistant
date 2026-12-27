// «Convertir en herramienta»: lo que Claude ya ha resuelto en una conversación se guarda como script probado con
// su skill, en <datos>/herramientas/<preset o comun>/.claude/skills/<nombre>/. Las pestañas de ese preset la
// cargan con --add-dir (sin tocar ~/.claude). Solo se crea cuando el usuario lo pide.
import fs from 'node:fs';
import path from 'node:path';

export const COMMON = 'comun';
const ID = /^[\w-]{1,64}$/;

export function createToolbox({ dir }) {
  const home = (preset) => path.join(dir, ID.test(preset || '') ? preset : COMMON);
  const skills = (preset) => path.join(home(preset), '.claude', 'skills');
  function read(preset) {
    let names = [];
    try { names = fs.readdirSync(skills(preset), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch {}
    return names.map((name) => {
      const folder = path.join(skills(preset), name);
      let md;
      try { md = fs.readFileSync(path.join(folder, 'SKILL.md'), 'utf8'); } catch { return null; }
      const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)?.[1] || '';
      const d = /^description:\s*(.+)$/m.exec(head)?.[1]?.trim().replace(/^(["'])(.*)\1$/, '$2') || '';
      return { name, description: d.slice(0, 300), dir: folder, common: home(preset) === home(null) };
    }).filter(Boolean);
  }
  /** Las del preset y las comunes */
  const list = (preset) => [...(ID.test(preset || '') ? read(preset) : []), ...read(null)];
  /** Carpetas para --add-dir: solo si tienen alguna */
  const dirsFor = (preset) => [...new Set([home(preset), home(null)])].filter((d) => read(path.basename(d)).length);
  /** La carpeta de una, comprobada, para mandarla a la papelera */
  function folderOf(preset, name) {
    return list(preset).find((t) => t.name === name)?.dir || null;
  }
  function prompt(preset, presetName) {
    const where = skills(preset);
    return `Convierte en una herramienta reutilizable lo que has resuelto en esta conversación, para no tener que volver a averiguarlo la próxima vez.

1. Elige lo que de verdad se vaya a repetir. Si no hay nada que merezca la pena, dímelo y no crees nada. Si hay varias opciones, pregúntame.
2. Crea la carpeta \`${path.join(where, '<nombre>')}\` (nombre corto, en minúsculas y con guiones) con:
   - un script que lo haga de una vez, con argumentos en vez de valores fijos, salida corta (y \`--json\` si devuelve datos), errores claros y código de salida distinto de 0 si falla;
   - \`SKILL.md\`, con cabecera YAML (\`name\` y \`description\`: qué hace y cuándo usarla, en una frase) y unas pocas líneas con la orden exacta (ruta absoluta del script), sus argumentos y un ejemplo.
3. Pruébalo de verdad. Si hace cambios (envía, borra, publica…), que tenga \`--simular\` y prueba solo eso.
4. No escribas contraseñas, tokens ni claves: que los lea de donde ya estén (variables de entorno, ~/.ssh/config, el gestor de credenciales).

Al terminar, dime en pocas líneas qué hace, cómo se usa y qué has comprobado. ${presetName ? `La usarán las pestañas nuevas de «${presetName}».` : 'La usarán todas las pestañas nuevas.'}`;
  }
  return { list, dirsFor, folderOf, prompt };
}
