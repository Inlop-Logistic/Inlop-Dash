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
 *   positivo, se usa un único lote con todos los elementos (equivalente a
 *   no paginar).
 * @returns {Array<Array<any>>}
 */
export function chunk(items, tamano) {
  const lista = Array.isArray(items) ? items : [];
  if (lista.length === 0) return [];

  const n = Number(tamano) > 0 ? Math.floor(Number(tamano)) : lista.length;
  const lotes = [];
  for (let i = 0; i < lista.length; i += n) {
    lotes.push(lista.slice(i, i + n));
  }
  return lotes;
}
