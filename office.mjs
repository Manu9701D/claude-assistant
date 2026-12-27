// LibreOffice en segundo plano (opcional, si está instalado): Word, Excel, PowerPoint y OpenDocument a PDF, para
// verlos como al imprimir y para «ca pdf». De uno en uno, con perfil propio (no choca con el LibreOffice abierto)
// y con lo ya convertido guardado mientras el archivo no cambie.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const OFFICE_EXT = /\.(docx?|docm|dotx|odt|rtf|xlsx?|xlsm|ods|csv|pptx?|ppsx|odp)$/i;
const KEEP_MS = 30 * 86400000;

export function findSoffice(env = process.env, platform = process.platform) {
  const win = platform === 'win32';
  const list = win
    ? [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')].filter(Boolean).map((d) => path.join(d, 'LibreOffice', 'program', 'soffice.com'))
    : platform === 'darwin' ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice']
      : ['/usr/bin/soffice', '/usr/bin/libreoffice', '/usr/local/bin/soffice', '/snap/bin/libreoffice', '/opt/libreoffice/program/soffice'];
  const inPath = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, win ? 'soffice.com' : 'soffice'));
  return [...list, ...inPath].find((f) => fs.existsSync(f)) || null;
}

export function createOffice({ dir, find = findSoffice, timeout = 90000 }) {
  let exe; // undefined: aún sin mirar
  let queue = Promise.resolve();
  const running = new Map(); // destino -> promesa
  const bin = () => { if (!exe) exe = find(); return exe; };

  function clean(now = Date.now()) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (n === 'perfil') continue;
      const d = path.join(dir, n);
      try { if (!fs.lstatSync(d).isSymbolicLink() && now - fs.statSync(d).mtimeMs > KEEP_MS) fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  }
  async function convert(file, folder, out) {
    // Copia: así no molesta que esté abierto en otro programa ni deja su .~lock junto al original
    const src = path.join(folder, `origen${path.extname(file).toLowerCase()}`);
    await fs.promises.mkdir(folder, { recursive: true });
    await fs.promises.copyFile(file, src);
    try {
      await new Promise((resolve, reject) => execFile(bin(), [
        `-env:UserInstallation=${pathToFileURL(path.join(dir, 'perfil')).href}`,
        '--headless', '--norestore', '--nolockcheck', '--convert-to', 'pdf', '--outdir', folder, src,
      ], { windowsHide: true, timeout }, (e, _o, err) => (e ? reject(new Error(e.killed ? 'LibreOffice ha tardado demasiado.' : `LibreOffice no ha podido convertirlo. ${String(err || '').trim().slice(0, 300)}`)) : resolve())));
      const made = path.join(folder, 'origen.pdf');
      if (!fs.existsSync(made)) throw new Error('LibreOffice no ha podido convertirlo (¿tiene contraseña o está dañado?).');
      await fs.promises.rename(made, out);
    } finally { await fs.promises.unlink(src).catch(() => {}); }
    return out;
  }
  /** Ruta del PDF */
  async function toPdf(file) {
    file = path.resolve(String(file));
    if (!OFFICE_EXT.test(file)) throw new Error('Solo convierte documentos de Word, Excel, PowerPoint u OpenDocument.');
    if (!bin()) throw new Error('LibreOffice no está instalado.');
    const st = await fs.promises.stat(file).catch(() => null);
    if (!st?.isFile()) throw new Error(`No existe: ${file}`);
    const key = crypto.createHash('sha1').update(`${file}|${st.mtimeMs}|${st.size}`).digest('hex').slice(0, 16);
    const folder = path.join(dir, key);
    const out = path.join(folder, `${path.basename(file, path.extname(file))}.pdf`);
    if (fs.existsSync(out)) return out;
    if (!running.has(out)) {
      const job = queue.then(() => convert(file, folder, out));
      queue = job.catch(() => {});
      running.set(out, job);
      job.catch(() => {}).finally(() => running.delete(out));
    }
    return running.get(out);
  }
  return { toPdf, clean, available: () => !!bin() };
}
