// Recetas del navegador integrado: un recorrido que se repite (abrir, escribir, pulsar, sacar datos) guardado
// en <datos>/recetas/<nombre>.json para lanzarlo de una vez, con la herramienta navegador_receta o «ca receta».
// Los elementos se buscan por selector CSS o por su texto («texto=Buscar»): los números de navegador_leer
// cambian en cada lectura. Sin JavaScript propio y sin escribir en campos de contraseña.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PARAM = /\{\{\s*([\w-]+)\s*\}\}/g;
const en = z.string().min(1).max(500).describe('Selector CSS, o texto=… por lo que pone en él');
export const STEP = z.discriminatedUnion('accion', [
  z.object({ accion: z.literal('abrir'), url: z.string().max(2000) }),
  z.object({ accion: z.literal('esperar'), en: en.optional(), segundos: z.number().min(0).max(30).optional() }),
  z.object({ accion: z.literal('escribir'), en, valor: z.string().max(5000), enviar: z.boolean().optional() }),
  z.object({ accion: z.literal('clic'), en }),
  z.object({ accion: z.literal('tecla'), tecla: z.string().max(40) }),
  z.object({ accion: z.literal('extraer'), nombre: z.string().max(60), en, atributo: z.string().max(60).optional(), todos: z.boolean().optional(), campos: z.record(z.string(), z.string().max(300)).optional().describe('Con todos: por cada elemento, { campo: "selector" o "selector@atributo" }'), max: z.number().int().min(1).max(200).optional() }),
]);
const RECIPE = z.object({
  nombre: z.string().regex(NAME, 'minúsculas, números y guiones'),
  descripcion: z.string().max(200).default(''),
  parametros: z.record(z.string(), z.string().max(200)).default({}),
  pasos: z.array(STEP).min(1).max(40),
});

const BUILTIN = [{
  nombre: 'wikipedia',
  descripcion: 'Primeros párrafos del artículo de Wikipedia en español (ejemplo)',
  parametros: { tema: 'Qué buscar' },
  pasos: [
    { accion: 'abrir', url: 'https://es.wikipedia.org/w/index.php?search={{tema}}' },
    { accion: 'esperar', en: '#firstHeading' },
    { accion: 'extraer', nombre: 'titulo', en: '#firstHeading' },
    { accion: 'extraer', nombre: 'texto', en: '#mw-content-text p', todos: true, max: 4 },
  ],
}];

const paramsOf = (r) => [...new Set([...JSON.stringify(r.pasos).matchAll(PARAM)].map((m) => m[1]))];
export function cleanRecipe(r) {
  const p = RECIPE.safeParse(r);
  if (!p.success) throw new Error(`Receta no válida: ${p.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'receta'}: ${i.message}`).join('; ')}`);
  const out = p.data;
  if (out.pasos[0].accion !== 'abrir') throw new Error('Receta no válida: el primer paso tiene que ser «abrir».');
  for (const s of out.pasos) if (s.accion === 'abrir' && !/^https?:\/\/[^{]/i.test(s.url)) throw new Error('Receta no válida: las direcciones empiezan por http:// o https:// y el sitio no puede ser un parámetro.');
  for (const k of paramsOf(out)) out.parametros[k] ??= '';
  return out;
}
/** Pasos con los parámetros puestos (en las direcciones, codificados) */
export function fillSteps(r, values = {}) {
  const missing = paramsOf(r).filter((k) => values[k] == null || values[k] === '');
  if (missing.length) throw new Error(`Faltan parámetros: ${missing.map((k) => `${k}${r.parametros[k] ? ` (${r.parametros[k]})` : ''}`).join(', ')}.`);
  const put = (s, enc) => s.replace(PARAM, (_m, k) => (enc ? encodeURIComponent(values[k]) : String(values[k])));
  return r.pasos.map((s) => ({ ...s, ...(s.url ? { url: put(s.url, true) } : {}), ...(s.valor ? { valor: put(s.valor) } : {}), ...(s.en ? { en: put(s.en) } : {}) }));
}

export function createRecipes({ dir }) {
  const file = (n) => path.join(dir, `${n}.json`);
  const key = (n) => { n = String(n || '').trim().toLowerCase(); if (!NAME.test(n)) throw new Error('El nombre de una receta lleva solo minúsculas, números y guiones.'); return n; };
  function list() {
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch {}
    const own = names.map((f) => { try { return cleanRecipe(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); } catch { return null; } }).filter(Boolean);
    return [...own, ...BUILTIN.filter((b) => !own.some((r) => r.nombre === b.nombre)).map((b) => ({ ...b, incluida: true }))].sort((a, b) => a.nombre.localeCompare(b.nombre));
  }
  function get(n) {
    const r = list().find((x) => x.nombre === key(n));
    if (!r) throw new Error(`No hay ninguna receta «${n}». Hay: ${list().map((x) => x.nombre).join(', ')}.`);
    return r;
  }
  function save(r) {
    const c = cleanRecipe(r);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file(c.nombre), JSON.stringify(c, null, 2));
    return c;
  }
  function remove(n) {
    if (get(n).incluida) throw new Error(`«${n}» viene con la app: no se puede borrar.`);
    fs.unlinkSync(file(key(n)));
  }
  /** driver: { abrir, esperar, escribir, clic, tecla, extraer } (browser.mjs) */
  async function run(n, values, driver) {
    const r = get(n);
    const data = {};
    const steps = fillSteps(r, values);
    for (const [i, s] of steps.entries()) {
      try {
        const v = await driver[s.accion](s);
        if (s.accion === 'extraer') data[s.nombre] = v;
      } catch (e) {
        throw new Error(`La receta «${r.nombre}» ha fallado en el paso ${i + 1} (${s.accion}${s.en ? ` ${s.en}` : ''}): ${e.message}${e.known ? '' : ' Puede que la web haya cambiado: mírala con navegador_leer y corrige la receta.'}${Object.keys(data).length ? ` Hasta ahí: ${JSON.stringify(data).slice(0, 2000)}` : ''}`);
      }
    }
    return data;
  }
  return { list, get, save, remove, run };
}
