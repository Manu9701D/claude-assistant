// Fórmulas de la vista de Excel: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { evaluator, formatValue, toSerial, showValue } from '../formulas.mjs';

const book = (cells, more = {}, Names = []) => {
  const sheet = (c) => {
    const ws = {};
    const at = [];
    for (const [a, v] of Object.entries(c)) {
      ws[a] = typeof v === 'string' && v.startsWith('=') ? { t: 'n', f: v.slice(1) } : { t: typeof v === 'number' ? 'n' : typeof v === 'boolean' ? 'b' : 's', v };
      at.push(XLSX.utils.decode_cell(a));
    }
    ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(...at.map((p) => p.r)), c: Math.max(...at.map((p) => p.c)) } });
    return ws;
  };
  const Sheets = { Hoja1: sheet(cells) };
  for (const [n, c] of Object.entries(more)) Sheets[n] = sheet(c);
  return { SheetNames: Object.keys(Sheets), Sheets, Workbook: { Names } };
};
const DATA = { A1: 'Pan', B1: 2, C1: 1.5, A2: 'Leche', B2: 3, C2: 0.9, A3: 'Pan', B3: 5, C3: 1.4, A4: 'Té', B4: 0, C4: 4 };
const calc = (f, extra = {}, more, names) => { const v = evaluator(XLSX, book({ ...DATA, ...extra, Z1: `=${f}` }, more, names))('Hoja1', 'Z1'); return v?.err || v; };

test('operadores, prioridad, porcentajes y texto', () => {
  assert.equal(calc('1+2*3'), 7);
  assert.equal(calc('-2^2'), 4);
  assert.equal(calc('B1*21%'), 0.42);
  assert.equal(calc('A1&" "&B1'), 'Pan 2');
  assert.equal(calc('"a"="A"'), true);
  assert.equal(calc('5="5"'), false);
  assert.equal(calc('D9=0'), true);
  assert.equal(calc('A1+1'), '#¡VALOR!');
});
test('división por cero y SI/SI.ERROR solo calculan lo que hace falta', () => {
  assert.equal(calc('1/B4'), '#¡DIV/0!');
  assert.equal(calc('IF(B4=0,"no",1/B4)'), 'no');
  assert.equal(calc('IFERROR(1/B4,"-")'), '-');
  assert.equal(calc('IFERROR(B1/B1,"-")'), 1);
  assert.equal(calc('ISERROR(1/0)'), true);
  assert.equal(calc('IFERROR(RARA(1),0)'), '#¿NOMBRE?'); // lo que no se sabe calcular no se tapa
});
test('búsquedas', () => {
  assert.equal(calc('VLOOKUP("leche",A1:C4,3,FALSE)'), 0.9);
  assert.equal(calc('VLOOKUP("nada",A1:C4,3,FALSE)'), '#N/D');
  assert.equal(calc('VLOOKUP("pan",A1:C4,9,0)'), '#¡REF!');
  assert.equal(calc('VLOOKUP(4,B1:C3,2)'), 0.9);
  assert.equal(calc('INDEX(C1:C4,MATCH("Té",A1:A4,0))'), 4);
  assert.equal(calc('_xlfn.XLOOKUP("Leche",A:A,B:B)'), 3);
  assert.equal(calc('_xlfn.XLOOKUP("x",A:A,B:B,"sin")'), 'sin');
});
test('sumas con condiciones, rangos enteros y matrices', () => {
  assert.equal(calc('SUM(B:B)'), 10);
  assert.equal(calc('SUM(2:2)', {}), 3.9);
  assert.equal(calc('SUMIF(A1:A4,"pan",B1:B4)'), 7);
  assert.equal(calc('SUMIFS(B1:B4,A1:A4,"P*",B1:B4,">2")'), 5);
  assert.equal(calc('COUNTIF(B1:B4,">=2")'), 3);
  assert.equal(calc('COUNTIF(A1:A9,"<>")'), 4);
  assert.equal(calc('SUMPRODUCT(B1:B3,C1:C3)'), 2 * 1.5 + 3 * 0.9 + 5 * 1.4);
  assert.equal(calc('SUMPRODUCT((A1:A4="Pan")*B1:B4)'), 7);
  assert.equal(calc('AVERAGEIF(A1:A4,"Pan",B1:B4)'), 3.5);
});
test('redondeos', () => {
  assert.equal(calc('ROUND(1.005,2)'), 1.01);
  assert.equal(calc('ROUND(-2.5,0)'), -3);
  assert.equal(calc('ROUNDUP(1.201,2)'), 1.21);
  assert.equal(calc('ROUNDUP(1.1*3,1)'), 3.3);
  assert.equal(calc('ROUNDDOWN(-1.29,1)'), -1.2);
  assert.equal(calc('MOD(-3,5)'), 2);
});
test('fechas y texto', () => {
  assert.equal(calc('DATE(2024,3,4)'), 45355);
  assert.equal(calc('EOMONTH(DATE(2024,1,31),1)'), toSerial(2024, 2, 29));
  assert.equal(calc('EDATE(DATE(2024,1,31),1)'), toSerial(2024, 2, 29));
  assert.equal(calc('YEAR(DATE(2024,12,31))'), 2024);
  assert.equal(calc('WEEKDAY(DATE(2024,3,4),2)'), 1);
  assert.equal(calc('TEXT(DATE(2024,3,4),"dd/mm/aaaa")'), '04/03/2024');
  assert.equal(calc('TEXT(0.256,"0.0%")'), '25.6%');
  const d = new Date();
  assert.equal(calc('TODAY()'), toSerial(d.getFullYear(), d.getMonth() + 1, d.getDate()));
  assert.equal(calc('LEFT("hola",2)&MID("hola",3,1)&RIGHT("hola",1)&LEN(TRIM("  a  b "))'), 'hola3');
  assert.equal(calc('SUBSTITUTE("a-b-c","-","+",2)'), 'a-b+c');
});
test('otras hojas, nombres definidos y referencias rotas o circulares', () => {
  const more = { 'Año 2024': { A1: 7 }, Datos: { A1: 1, A2: 2 } };
  assert.equal(calc("'Año 2024'!A1+SUM(Datos!A1:A2)", {}, more), 10);
  assert.equal(calc('IVA*2', {}, more, [{ Name: 'IVA', Ref: 'Datos!$A$2' }]), 4);
  assert.equal(calc('Nada!A1'), '#¡REF!');
  assert.equal(calc('Z1+1'), '#¡VALOR!');
  assert.equal(calc('Tabla[Precio]'), '#¿NOMBRE?');
});
test('una cadena de miles de celdas (saldo acumulado) se calcula entera', () => {
  const c = { A1: 1 };
  for (let i = 2; i <= 5000; i++) c[`A${i}`] = `=A${i - 1}+1`;
  c.B1 = '=A5000';
  assert.equal(evaluator(XLSX, book(c))('Hoja1', 'B1'), 5000);
});
test('fresh: recalcula lo guardado y, si no sabe, deja lo guardado', () => {
  const wb = book(DATA);
  wb.Sheets.Hoja1.D1 = { t: 'n', f: 'B1+1', v: 99 };
  wb.Sheets.Hoja1.D2 = { t: 'n', f: 'RARA(1)', v: 5 };
  wb.Sheets.Hoja1.D3 = { t: 'e', f: 'RARA(1)', v: 42 };
  const v = evaluator(XLSX, wb, true);
  assert.equal(v('Hoja1', 'D1'), 3);
  assert.equal(v('Hoja1', 'D2'), 5);
  assert.equal(showValue(v('Hoja1', 'D3')), '#N/D');
  assert.equal(evaluator(XLSX, wb)('Hoja1', 'D1'), 99);
});
test('formato de los resultados', () => {
  assert.equal(formatValue(XLSX, 0.75, '0%'), '75%');
  assert.equal(formatValue(XLSX, 1234.5, '#,##0.00 "€"'), '1,234.50 €');
  assert.equal(formatValue(XLSX, 45355, 'm/d/yy'), '04/03/2024');
  assert.equal(formatValue(XLSX, 45355, 'General', 'TODAY()'), '04/03/2024');
  assert.equal(formatValue(XLSX, 0.1 + 0.2, 'General'), '0.3');
  assert.equal(formatValue(XLSX, { err: '#N/D' }, '0%'), '#N/D');
});
