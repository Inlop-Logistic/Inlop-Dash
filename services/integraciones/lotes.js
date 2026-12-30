/**
 * services/integraciones/lotes.js
 *
 * Partición de arreglos en lotes de tamaño fijo. Usado por las consultas
 * batch de manifiestoSyncOutbox.js e inspeccionConsolidada.js para no
 * construir un filtro `in.(...)` con un número ilimitado de candidatos de
 * una sola vez (límite práctico de longitud de URL) y para recorrer listas
 * grandes sin perder elementos.
 *
 * Sin dependencias de red/DB — función pura, fácil de probar aislada.
 */

/**
 * @param {Array<any>} items
 * @param {number} tamano — tamaño máximo de cada lote. Si no es un número
 *   finito y positivo, se usa un único lote con todos los elementos
 *   (equivalente a no paginar). Un valor decimal se trunca hacia abajo
 *   (p. ej. 2.9 → 2); un valor positivo menor que 1 (p. ej. 0.5) NUNCA
 *   trunca a 0 — se usa 1 como mínimo, para no caer en un bucle que jamás
 *   avanza (`i += 0`).
 * @returns {Array<Array<any>>}
 */
export function chunk(items, tamano) {
  const lista = Array.isArray(items) ? items : [];
  if (lista.length === 0) return [];

  const numero = Number(tamano);
  const esValido = Number.isFinite(numero) && numero > 0;
  // Math.max(1, ...) es la salvaguarda clave: sin ella, un `tamano`
  // positivo pero menor que 1 (p. ej. 0.5) produce Math.floor(0.5) === 0,
  // y `i += 0` nunca avanza — bucle infinito. Un `tamano` no finito o no
  // positivo (0, negativo, NaN, Infinity, undefined, texto no numérico) ya
  // no entra a este cálculo: cae directo al lote único (lista.length).
  const n = esValido ? Math.max(1, Math.floor(numero)) : lista.length;

  const lotes = [];
  for (let i = 0; i < lista.length; i += n) {
    lotes.push(lista.slice(i, i + n));
  }
  return lotes;
}
