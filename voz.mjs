// Dictado por voz: Whisper en local (sin clave ni coste), en un proceso aparte. onnxruntime es síncrono al
// cargar y al transcribir aunque devuelva promesas: en el proceso principal congelaba todas las pestañas.
// El proceso nace con el primer dictado y se cierra tras un rato sin uso, que devuelve su memoria (~560 MB).
// Este mismo archivo es las dos partes: createVoice (proceso principal) y, con --voz, el proceso de voz.
import { fileURLToPath } from 'node:url';

export const VOICE_MODEL = 'onnx-community/whisper-small';
const IDLE = 10 * 60 * 1000;
export const VOICE_FILE = fileURLToPath(import.meta.url);

// fork(archivo, argumentos): abre el proceso ({ postMessage, on('message' | 'exit'), kill }); dir: caché del modelo
export function createVoice({ fork, dir, onProgress = () => {}, log = () => {}, idle = IDLE }) {
  let child = null;
  let seq = 0;
  let timer = null;
  const jobs = new Map(); // id -> { resolve, reject }

  function drop(err) {
    const c = child;
    child = null;
    clearTimeout(timer);
    for (const j of jobs.values()) j.reject(err);
    jobs.clear();
    c?.kill();
  }
  function start() {
    const c = child = fork(VOICE_FILE, ['--voz', dir]);
    c.on('message', ({ id, out, error, progress }) => {
      if (c !== child) return;
      if (progress) { onProgress(progress); return; }
      const j = jobs.get(id);
      if (!j) return;
      jobs.delete(id);
      if (!jobs.size) { timer = setTimeout(drop, idle); timer.unref?.(); }
      if (error) j.reject(new Error(error)); else j.resolve(out);
    });
    c.on('exit', (code) => {
      if (c !== child) return; // lo hemos cerrado nosotros
      log(new Error(`el proceso de voz se ha cerrado solo (código ${code})`));
      drop(new Error('el dictado se ha interrumpido; vuelve a intentarlo'));
    });
  }
  function ask(job, audio) {
    clearTimeout(timer);
    return new Promise((resolve, reject) => {
      if (!child) start();
      const id = ++seq;
      jobs.set(id, { resolve, reject });
      child.postMessage({ id, job, audio });
    });
  }
  return {
    prepare: () => ask('prepare'),
    transcribe: (audio) => ask('transcribe', audio),
    close: () => drop(new Error('la app se está cerrando')),
  };
}

// ---------- El proceso de voz ----------
function serve(port, dir) {
  let whisper = null;
  const load = () => {
    whisper ??= (async () => {
      const { pipeline, env } = await import('@huggingface/transformers');
      env.cacheDir = dir;
      const files = new Map();
      return pipeline('automatic-speech-recognition', VOICE_MODEL, {
        dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
        progress_callback: (p) => {
          if (p.status !== 'progress' || !p.total) return;
          files.set(p.file, p);
          let loaded = 0, total = 0;
          for (const f of files.values()) { loaded += f.loaded; total += f.total; }
          port.postMessage({ progress: { loaded, total } });
        },
      });
    })().catch((e) => { whisper = null; throw e; });
    return whisper;
  };
  // De una en una: la ventana principal y la del asistente comparten el modelo
  let queue = Promise.resolve();
  port.on('message', ({ data: { id, job, audio } }) => {
    queue = queue.then(async () => {
      const asr = await load();
      if (job === 'prepare') return true;
      const r = await asr(audio, { language: 'spanish', task: 'transcribe', chunk_length_s: 30, stride_length_s: 5 });
      return (r.text || '').trim();
    }).then((out) => port.postMessage({ id, out }), (e) => port.postMessage({ id, error: e?.message || String(e) }));
  });
}
if (process.parentPort && process.argv.includes('--voz')) serve(process.parentPort, process.argv[process.argv.indexOf('--voz') + 1]);
