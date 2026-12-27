// Crea runtime\Claude Assistant.exe: una copia del runtime de Electron con su propio nombre e icono,
// para que en la barra de tareas, Alt+Tab y el Administrador de tareas no salga «Electron».
// Uso, con la app cerrada: node tools/make-exe.cjs   (repetir tras actualizar Electron o cambiar el icono)
// La carpeta nueva se prepara aparte y solo al final sustituye a la de antes: si algo falla, la app sigue como estaba.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'node_modules', 'electron', 'dist');
const runtime = path.join(root, 'runtime');
const exe = path.join(runtime, 'Claude Assistant.exe');
// Dentro de node_modules: mismo disco (el cambio es un renombrado) y fuera de git
const fresh = path.join(root, 'node_modules', '.runtime-nuevo');
const old = path.join(root, 'node_modules', '.runtime-anterior');
const freshExe = path.join(fresh, 'Claude Assistant.exe');

(async () => {
  const mod = require('rcedit');
  const rcedit = typeof mod === 'function' ? mod : mod.rcedit || mod.default;
  // Electron ya no se descarga con npm install
  const want = require(path.join(root, 'node_modules', 'electron', 'package.json')).version;
  const have = () => { try { return fs.readFileSync(path.join(dist, 'version'), 'utf8').trim(); } catch { return ''; } };
  if (have() !== want) execFileSync(process.execPath, [path.join(root, 'node_modules', 'electron', 'install.js')], { stdio: 'inherit' });
  if (have() !== want) throw new Error(`Falta Electron ${want} en ${dist}`);
  fs.rmSync(fresh, { recursive: true, force: true });
  fs.cpSync(dist, fresh, { recursive: true });
  fs.renameSync(path.join(fresh, 'electron.exe'), freshExe);
  const version = require(path.join(root, 'package.json')).version;
  await rcedit(freshExe, {
    icon: path.join(root, 'assets', 'icon.ico'),
    'file-version': version,
    'product-version': version,
    'version-string': {
      FileDescription: 'Claude Assistant',
      ProductName: 'Claude Assistant',
      InternalName: 'Claude Assistant',
      OriginalFilename: 'Claude Assistant.exe',
      CompanyName: '',
      LegalCopyright: '',
    },
  });
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.existsSync(runtime)) {
    try { fs.renameSync(runtime, old); }
    catch (e) { throw new Error(`No se puede cambiar ${runtime}: cierra antes la app (también en la bandeja). ${e.message}`); }
  }
  try { fs.renameSync(fresh, runtime); }
  catch (e) { if (fs.existsSync(old)) fs.renameSync(old, runtime); throw e; }
  try { fs.rmSync(old, { recursive: true, force: true }); } catch {}
  console.log(`creado ${exe} (Electron ${want})`);
})().catch((e) => { console.error(e.message || e); process.exit(1); });
