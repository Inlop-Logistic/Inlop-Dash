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
