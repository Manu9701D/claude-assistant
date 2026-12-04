// Pestañas de incógnito: Claude Code no tiene un modo sin guardar en las sesiones interactivas
// (--no-session-persistence solo vale con --print), así que al cerrar la pestaña se borra de verdad
// lo que guardó de cada una de sus sesiones (también las de /clear): la transcripción y su carpeta de
// subagentes, las copias de los archivos editados, su entorno y sus líneas del historial de mensajes.
// Las sesiones pendientes se apuntan en incognito.json: si la app se cierra de golpe, se borran al volver.
import fs from 'node:fs';
import path from 'node:path';

const SID = /^[\w-]{8,}$/;

export function createIncognito({ home, dataDir, log = () => {} }) {
  const file = path.join(dataDir, 'incognito.json');
  const claudeDir = path.join(home, '.claude');
  const load = () => { try { return new Set(JSON.parse(fs.readFileSync(file, 'utf8')).sessions || []); } catch { return new Set(); } };
  const pending = load();
  const save = () => {
    try {
      if (pending.size) fs.writeFileSync(file, JSON.stringify({ sessions: [...pending] }));
      else fs.rmSync(file, { force: true });
    } catch (e) { log(`incógnito: ${e.message}`); }
  };

  // Solo rutas reales dentro de ~/.claude (los perfiles de cuenta llegan a ellas por junctions: nunca se borra un enlace con recursive)
  function remove(p) {
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) { fs.unlinkSync(p); return; }
      fs.rmSync(p, { recursive: st.isDirectory(), force: true });
    } catch (e) { if (e.code !== 'ENOENT') log(`incógnito: ${p}: ${e.message}`); }
  }

  // Quita del historial de mensajes (flecha arriba de Claude Code) las líneas de esas sesiones. El de los
  // perfiles de cuenta es un enlace duro a este: se reescribe en el sitio (writeFileSync trunca, no lo sustituye)
  function cleanHistory(dir, sids) {
    const h = path.join(dir, 'history.jsonl');
    let text;
    try { text = fs.readFileSync(h, 'utf8'); } catch { return; }
    const lines = text.split('\n');
    const keep = lines.filter((l) => ![...sids].some((s) => l.includes(`"sessionId":"${s}"`)));
    if (keep.length !== lines.length) try { fs.writeFileSync(h, keep.join('\n')); } catch (e) { log(`incógnito: ${e.message}`); }
  }

  function purge(sids) {
    sids = [...new Set(sids)].filter((s) => SID.test(s));
    if (!sids.length) return;
    const projects = path.join(claudeDir, 'projects');
    let dirs = [];
    try { dirs = fs.readdirSync(projects); } catch {}
    for (const sid of sids) {
      for (const d of dirs) {
        remove(path.join(projects, d, `${sid}.jsonl`));
        remove(path.join(projects, d, sid));
      }
      remove(path.join(claudeDir, 'file-history', sid));
      remove(path.join(claudeDir, 'session-env', sid));
      remove(path.join(claudeDir, 'debug', `${sid}.txt`));
    }
    cleanHistory(claudeDir, new Set(sids));
    for (const s of sids) pending.delete(s);
    save();
  }

  return {
    has: (sid) => pending.has(sid),
    // Cada sesión de una pestaña de incógnito, en cuanto existe
    track(sid) {
      if (!SID.test(sid || '') || pending.has(sid)) return;
      pending.add(sid);
      save();
    },
    purge,
    // Al arrancar: las que quedaron de una pestaña que no llegó a cerrarse (salvo las que se reabren)
    leftovers(keep = new Set()) {
      purge([...pending].filter((s) => !keep.has(s)));
    },
  };
}
