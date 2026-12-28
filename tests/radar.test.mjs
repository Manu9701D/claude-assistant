// Pruebas de los datos del repaso diario (tools/radar.cjs): npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import radar from '../tools/radar.cjs';

test('tendencias de GitHub', () => {
  const html = `<article class="Box-row"><a href="/login?return_to=%2Fa%2Fb">Star</a>
    <h2 class="h3 lh-condensed"><a data-x="1" href="/a/b" class="Link">a / b</a></h2>
    <p class="col-9 color-fg-muted my-1 pr-4"> Uno &amp; <b>dos</b> </p>
    <span itemprop="programmingLanguage">Rust</span> 1,234 stars this week</article>
    <article class="Box-row"><h2><a href="/c/d">c / d</a></h2></article>`;
  assert.deepEqual(radar.parseTrending(html), [
    { name: 'a/b', desc: 'Uno & dos', lang: 'Rust', stars: '1234' },
    { name: 'c/d', desc: '', lang: '', stars: '' },
  ]);
  assert.deepEqual(radar.parseTrending('<html></html>'), []);
});

test('Hacker News: por votos y, sin enlace, el de la propia historia', () => {
  assert.deepEqual(radar.hnStories([{ objectID: '1', title: 'A', points: 200, url: 'https://a.example' }, { objectID: '2', title: 'B', points: 300 }]), [
    { id: '2', title: 'B', points: 300, url: 'https://news.ycombinator.com/item?id=2' },
    { id: '1', title: 'A', points: 200, url: 'https://a.example' },
  ]);
});

test('novedades desde la última versión vista', () => {
  const md = '# Changelog\n\n## 2.0.3\n\n- c\n\n## 2.0.2\n\n- b\n\n## 2.0.1\n\n- a\n';
  assert.deepEqual(radar.changesSince(md, '2.0.1'), [{ v: '2.0.3', body: '- c' }, { v: '2.0.2', body: '- b' }]);
  assert.deepEqual(radar.changesSince(md, '2.0.3'), []);
  assert.equal(radar.changesSince(md, null).length, 3); // la primera vez, las últimas
});

test('registros agrupados, sin títulos de pestañas ni pilas', () => {
  const log = ['2026-01-01T10:00:00.000Z viejo', '2026-02-01T10:00:00.000Z proceso principal bloqueado 1500 ms · pestaña «Privada», 3 mensajes',
    '2026-02-02T10:00:00.000Z proceso principal bloqueado 2500 ms', '2026-02-02T10:00:00.000Z proceso principal, pila:', '  f :1:2'].join('\n');
  assert.deepEqual(radar.groupLog(log, '2026-01-15'), [{ text: 'proceso principal bloqueado N ms', times: 2, last: '2026-02-02', max: 2500 }]);
});

test('ideas para el asistente móvil: solo las propuestas', () => {
  const md = '# Ideas\n\n### R-001 · Una\nEstado: propuesta · Desde: 2026-01-01\nValor: alto\nMóvil: Frase corta.\nTexto.\n\n### R-002 · Dos\nEstado: hecha\nMóvil: No.\n\n### R-003 · Tres\nEstado: propuesta\n\n## Cerradas\n### R-004 · Cuatro\nEstado: propuesta\n';
  assert.deepEqual(radar.parseIdeas(md), [{ id: 'R-001', texto: 'Frase corta.' }, { id: 'R-003', texto: 'Tres' }]);
});
