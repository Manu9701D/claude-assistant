// Pruebas de las rutinas en la nube (rutinas.mjs), sin red: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCron, buildCron, describeCron, toZone, slim, buildPatch, createRoutines } from '../rutinas.mjs';

const MAD = 'Europe/Madrid';
const routine = (o = {}) => ({
  id: 'trig_1', name: 'Diaria', enabled: true, cron_expression: 'CRON_TZ=Europe/Madrid 0 9 * * *', next_run_at: '2026-12-28T08:00:00Z',
  mcp_connections: [{ name: 'Gmail' }],
  job_config: { ccr: { environment_id: 'env_1', events: [{ data: { message: { content: 'Hola', role: 'user' }, uuid: 'u' } }], session_context: { allowed_tools: ['Bash'], model: 'claude-sonnet-5', sources: [{ url: 'x' }] } } },
  ...o,
});

test('cron: ida y vuelta de lo que cabe en el formulario', () => {
  for (const c of ['CRON_TZ=Europe/Madrid 0 9 * * *', 'CRON_TZ=Europe/Madrid 30 7 * * 1,2,3,4,5', 'CRON_TZ=Europe/Madrid 0 */3 * * *', 'CRON_TZ=Europe/Madrid 0 * * * *']) assert.equal(buildCron(parseCron(c), MAD), c);
  assert.deepEqual(parseCron('0 9 * * 1-5').days, [1, 2, 3, 4, 5]);
  assert.deepEqual(parseCron('0 9 * * 7').days, [0]);
  for (const c of ['15 10 */2 * *', '0 9 1 * *', '0 9,18 * * *', '*/30 * * * *', '0 */5 * * *', '0 9 * * MON', '', null]) assert.equal(parseCron(c), null, String(c));
  assert.throws(() => buildCron({ every: 90 }, MAD), /intervalo/);
  assert.throws(() => buildCron({ every: 0, days: [], time: '09:00' }, MAD), /día/);
});

test('cron: en palabras', () => {
  assert.equal(describeCron('CRON_TZ=Europe/Madrid 0 9 * * *', MAD), 'Todos los días a las 09:00');
  assert.equal(describeCron('CRON_TZ=Europe/Madrid 15 10 */2 * *', MAD), 'Cada 2 días a las 10:15');
  assert.equal(describeCron('0 21 * * *', MAD), 'Todos los días a las 21:00 (UTC)');
  assert.equal(describeCron('0 9 1 * *', 'UTC'), 'El día 1 de cada mes a las 09:00');
  assert.match(describeCron('0 9,18 * * *', 'UTC'), /^Horario especial/);
});

test('cambio de zona, con el día que toque', () => {
  const winter = Date.UTC(2026, 11, 28);
  assert.deepEqual(toZone({ every: 0, days: [1], time: '23:30' }, 'UTC', MAD, winter), { every: 0, days: [2], time: '00:30' });
  assert.deepEqual(toZone({ every: 0, days: [0], time: '00:30' }, MAD, 'UTC', winter), { every: 0, days: [6], time: '23:30' });
  assert.equal(toZone({ every: 0, days: [1], time: '09:00' }, 'UTC', MAD, Date.UTC(2026, 6, 1)).time, '11:00');
});

test('solo se manda lo que cambia, y lo demás se conserva', () => {
  assert.deepEqual(buildPatch(routine(), { enabled: false }), { enabled: false });
  assert.deepEqual(buildPatch(routine(), { schedule: { every: 0, days: [1], time: '08:05' } }, {}, MAD), { cron_expression: 'CRON_TZ=Europe/Madrid 5 8 * * 1' });
  const r = routine();
  const { job_config: job, ...rest } = buildPatch(r, { prompt: 'Adiós', model: 'claude-opus-5-6' }, { prompt: 'Hola' });
  assert.deepEqual(rest, {});
  const want = structuredClone(r.job_config);
  want.ccr.events[0].data.message.content = 'Adiós';
  want.ccr.session_context.model = 'claude-opus-5-6';
  assert.deepEqual(job, want);
  assert.equal(r.job_config.ccr.events[0].data.message.content, 'Hola');
  // Cada 3 h a y cuarto, al pasar a 6 sigue a y cuarto
  assert.equal(buildPatch(routine({ cron_expression: '15 */3 * * *' }), { schedule: { every: 360 } }, {}, MAD).cron_expression, 'CRON_TZ=Europe/Madrid 15 */6 * * *');
});

test('no pisa lo cambiado en claude.ai ni los prompts que no entiende', () => {
  assert.throws(() => buildPatch(routine(), { prompt: 'x' }, { prompt: 'otro' }), /ha cambiado/);
  const odd = routine({ job_config: { ccr: { events: [{ data: { message: { content: [{ type: 'text' }] } } }] } } });
  assert.equal(slim(odd).prompt, null);
  assert.throws(() => buildPatch(odd, { prompt: 'x' }), /claude\.ai/);
  assert.equal(slim(routine({ enabled: false })).nextRun, 0);
});

test('sesión caducada: pide que se renueve una vez y repite', async () => {
  let token = 'viejo';
  let renewals = 0;
  const seen = [];
  const api = createRoutines({
    credentials: () => ({ token, org: 'o', expiresAt: 0 }),
    renew: async () => { renewals++; token = 'nuevo'; },
    request: async (url, o) => { seen.push(o.headers.authorization); return o.headers.authorization === 'Bearer nuevo' ? Response.json({ data: [routine()] }) : Response.json({ error: {} }, { status: 401 }); },
  });
  assert.equal((await api.list(null)).list[0].name, 'Diaria');
  assert.deepEqual(seen, ['Bearer viejo', 'Bearer nuevo']);
  const dead = createRoutines({ credentials: () => ({ token: 'x', org: 'o' }), renew: async () => { renewals++; }, request: async () => Response.json({}, { status: 401 }) });
  await assert.rejects(dead.list(null), /caducado/);
  assert.equal(renewals, 2);
  await assert.rejects(dead.run(null, '../x'), /desconocida/);
});

test('lanzar: POST a /run', async () => {
  let got;
  const api = createRoutines({ credentials: () => ({ token: 't', org: 'o' }), renew: async () => {}, request: async (url, o) => { got = [url, o.method]; return Response.json({}); } });
  await api.run(null, 'trig_1');
  assert.deepEqual(got, ['https://api.anthropic.com/v1/code/triggers/trig_1/run', 'POST']);
});
