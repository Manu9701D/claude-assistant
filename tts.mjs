// Leer en voz alta con la voz del sistema (modo conversación del asistente por voz). En Electron,
// speechSynthesis no trae voces, así que se usa la del sistema operativo: SAPI en Windows (System.Speech,
// con la primera voz en español), `say` en macOS y spd-say o espeak-ng en Linux. Sin red y sin coste.
import { spawn } from 'node:child_process';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

const WIN_SCRIPT = [
  '[Console]::InputEncoding = [Text.Encoding]::UTF8',
  'Add-Type -AssemblyName System.Speech',
  '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
  "$v = $s.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -like 'es*' } | Select-Object -First 1",
  'if ($v) { $s.SelectVoice($v.VoiceInfo.Name) }',
  '$s.Rate = 1',
  '$s.Speak([Console]::In.ReadToEnd())',
].join('; ');

// Programas por plataforma: [orden, args, el texto va por stdin]
function commands(text) {
  if (IS_WIN) return [['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_SCRIPT], true]];
  if (IS_MAC) return [['say', ['-f', '-'], true]];
  return [['spd-say', ['-w', '-l', 'es', '--', text], false], ['espeak-ng', ['-v', 'es', '--stdin'], true], ['espeak', ['-v', 'es', '--stdin'], true]];
}

export function createTts({ log = () => {} } = {}) {
  let cur = null; // { child, resolve }
  function stop() {
    const c = cur;
    cur = null;
    if (!c) return;
    try { c.child.kill(); } catch {}
    c.resolve({ cancelled: true });
  }
  // Devuelve { ok } al terminar, { cancelled } si se corta y { error } si no hay con qué hablar
  function speak(text) {
    stop();
    text = String(text || '').trim().slice(0, 6000);
    if (!text) return Promise.resolve({ ok: true });
    const list = commands(text);
    return new Promise((resolve) => {
      const me = { child: null, resolve };
      const tryAt = (i) => {
        if (cur !== me) return;
        if (i >= list.length) { cur = null; return resolve({ error: 'No hay voz del sistema para leer en voz alta.' }); }
        const [cmd, args, stdin] = list[i];
        let child;
        try { child = spawn(cmd, args, { windowsHide: true, stdio: [stdin ? 'pipe' : 'ignore', 'ignore', 'pipe'] }); } catch { return tryAt(i + 1); }
        me.child = child;
        let err = '';
        child.stderr.on('data', (d) => { err += d; });
        child.on('error', () => tryAt(i + 1)); // no está instalado: el siguiente
        child.on('exit', (code, signal) => {
          if (cur !== me || me.child !== child) return;
          if (code === 0) { cur = null; return resolve({ ok: true }); }
          if (signal) return;
          if (err) log(`${cmd}: ${err.trim().slice(0, 300)}`);
          cur = null;
          resolve({ error: 'No se ha podido leer en voz alta.' });
        });
        if (stdin) { child.stdin.on('error', () => {}); child.stdin.end(text, 'utf8'); }
      };
      cur = me;
      tryAt(0);
    });
  }
  return { speak, stop };
}
