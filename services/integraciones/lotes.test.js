/**
 * Unit tests for lotes.js
 * Run: node --test services/integraciones/lotes.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunk } from './lotes.js';

test('chunk: arreglo vacío devuelve ningún lote', () => {
  assert.deepEqual(chunk([], 10), []);
});

test('chunk: arreglo exactamente múltiplo del tamaño produce lotes completos', () => {
  const lotes = chunk([1, 2, 3, 4], 2);
  assert.deepEqual(lotes, [[1, 2], [3, 4]]);
});

test('chunk: arreglo con residuo produce un último lote más chico, sin perder elementos', () => {
  const lotes = chunk([1, 2, 3, 4, 5], 2);
  assert.deepEqual(lotes, [[1, 2], [3, 4], [5]]);
  assert.equal(lotes.flat().length, 5, 'ningún elemento debe perderse al particionar');
});

test('chunk: tamaño mayor que el arreglo produce un solo lote con todo', () => {
  const lotes = chunk([1, 2, 3], 100);
  assert.deepEqual(lotes, [[1, 2, 3]]);
});

test('chunk: tamaño inválido (0, negativo o ausente) no pierde elementos — cae a un solo lote', () => {
  assert.deepEqual(chunk([1, 2, 3], 0), [[1, 2, 3]]);
  assert.deepEqual(chunk([1, 2, 3], -5), [[1, 2, 3]]);
  assert.deepEqual(chunk([1, 2, 3], undefined), [[1, 2, 3]]);
});

test('chunk: no es destructivo sobre el arreglo original', () => {
  const original = [1, 2, 3, 4];
  chunk(original, 2);
  assert.deepEqual(original, [1, 2, 3, 4]);
});

// ── tamaño decimal / inválido: nunca bucle infinito ─────────────────────────
// Math.floor(0.5) === 0, y un `for` con `i += 0` jamás avanza. Cualquier
// tamano positivo pero menor que 1 debe caer a un mínimo de 1 lote por
// elemento, nunca a 0. Cada prueba de este bloque usa un timeout corto
// como salvaguarda: si el bug reapareciera, la prueba falla por timeout en
// vez de colgar la suite completa para siempre.

test('chunk: tamaño decimal menor que 1 (0.5) nunca produce un bucle infinito — usa 1 como mínimo', { timeout: 2000 }, () => {
  const lotes = chunk([1, 2, 3], 0.5);
  assert.deepEqual(lotes, [[1], [2], [3]]);
});

test('chunk: tamaño decimal menor que 1 arbitrariamente pequeño (0.0001) tampoco cuelga', { timeout: 2000 }, () => {
  const lotes = chunk([1, 2, 3], 0.0001);
  assert.deepEqual(lotes, [[1], [2], [3]]);
});

test('chunk: tamaño decimal mayor que 1 se trunca hacia abajo (2.9 → lotes de 2)', () => {
  const lotes = chunk([1, 2, 3, 4, 5], 2.9);
  assert.deepEqual(lotes, [[1, 2], [3, 4], [5]]);
  assert.equal(lotes.flat().length, 5);
});

test('chunk: tamaño NaN cae al lote único, no al bucle infinito', { timeout: 2000 }, () => {
  const lotes = chunk([1, 2, 3], NaN);
  assert.deepEqual(lotes, [[1, 2, 3]]);
});

test('chunk: tamaño Infinity cae al lote único (tratado como inválido, no como "sin tope")', { timeout: 2000 }, () => {
  const lotes = chunk([1, 2, 3], Infinity);
  assert.deepEqual(lotes, [[1, 2, 3]]);
});

test('chunk: tamaño como texto no numérico cae al lote único', { timeout: 2000 }, () => {
  const lotes = chunk([1, 2, 3], 'no-es-un-numero');
  assert.deepEqual(lotes, [[1, 2, 3]]);
});

test('chunk: tamaño como texto numérico decimal (string) se interpreta igual que el número', () => {
  const lotes = chunk([1, 2, 3, 4], '2');
  assert.deepEqual(lotes, [[1, 2], [3, 4]]);
});
