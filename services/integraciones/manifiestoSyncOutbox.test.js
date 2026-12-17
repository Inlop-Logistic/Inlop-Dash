/**
 * Unit tests for manifiestoSyncOutbox.js
 * Run: node --test services/integraciones/manifiestoSyncOutbox.test.js
 *
 * sbFetch fake: una sola tabla (manifiesto_sync_outbox), con upsert real por
 * PK (manifiesto) cuando el POST lleva Prefer: resolution=merge-duplicates —
 * mismo comportamiento que Postgrest sobre la migración real (PK = manifiesto),
 * necesario para probar que encolarPendiente() nunca duplica filas.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  calcularHashPayload,
  obtenerPorManifiesto,
  encolarPendiente,
  listarListasParaEnvio,
  marcarEnviado,
  marcarConfirmado,
  marcarFallido,
  listarEstancadas,
  reabrirParaReintento,
} from './manifiestoSyncOutbox.js';

function crearAlmacenOutbox(filasIniciales = []) {
  let filas = filasIniciales.map(f => ({ ...f }));

  function parseFiltros(query) {
    const params = new URLSearchParams(query ?? '');
    return [...params.entries()].filter(([k]) => !['select', 'order', 'limit'].includes(k));
  }

  function coincideFiltro(fila, campo, condicion) {
    const valor = fila[campo];
    if (condicion.startsWith('eq.')) return String(valor) === decodeURIComponent(condicion.slice(3));
    if (condicion.startsWith('lte.')) return valor != null && new Date(valor).getTime() <= new Date(decodeURIComponent(condicion.slice(4))).getTime();
    if (condicion.startsWith('gte.')) return valor != null && new Date(valor).getTime() >= new Date(decodeURIComponent(condicion.slice(4))).getTime();
    if (condicion.startsWith('in.(') && condicion.endsWith(')')) {
      const lista = condicion.slice(4, -1).split(',').map(decodeURIComponent);
      return lista.includes(String(valor));
    }
    return true;
  }

  async function sbFetch(qs, method = 'GET', body = null, extraHeaders = null) {
    const [, query] = qs.split('?');
    const filtros = parseFiltros(query);

    if (method === 'POST') {
      const esUpsert = extraHeaders?.Prefer?.includes('merge-duplicates');
      if (esUpsert) {
        const existente = filas.find(f => f.manifiesto === body.manifiesto);
        if (existente) {
          Object.assign(existente, body);
          return [existente];
        }
      }
      const nueva = { ...body };
      filas.push(nueva);
      return [nueva];
    }

    if (method === 'PATCH') {
      const afectadas = filas.filter(f => filtros.every(([c, cond]) => coincideFiltro(f, c, cond)));
      afectadas.forEach(f => Object.assign(f, body));
      return afectadas;
    }

    // GET
    let resultado = filas.filter(f => filtros.every(([c, cond]) => coincideFiltro(f, c, cond)));
    const params = new URLSearchParams(query ?? '');
    const order = params.get('order');
    if (order) {
      const [campo, dir] = order.split('.');
      resultado = [...resultado].sort((a, b) => {
        const cmp = a[campo] < b[campo] ? -1 : a[campo] > b[campo] ? 1 : 0;
        return dir === 'desc' ? -cmp : cmp;
      });
    }
    const limit = params.get('limit');
    if (limit) resultado = resultado.slice(0, Number(limit));
    return resultado;
  }

  sbFetch._filas = () => filas;
  return sbFetch;
}

// ── calcularHashPayload ─────────────────────────────────────────────────────

test('calcularHashPayload: mismo contenido con distinto orden de claves → mismo hash', () => {
  const h1 = calcularHashPayload({ a: 1, b: { c: 2, d: 3 } });
  const h2 = calcularHashPayload({ b: { d: 3, c: 2 }, a: 1 });
  assert.equal(h1, h2);
});

test('calcularHashPayload: contenido distinto → hash distinto', () => {
  const h1 = calcularHashPayload({ a: 1 });
  const h2 = calcularHashPayload({ a: 2 });
  assert.notEqual(h1, h2);
});

// ── encolarPendiente / obtenerPorManifiesto ─────────────────────────────────

test('encolarPendiente: crea una fila nueva con estado pendiente e intentos=0', async () => {
  const sbFetch = crearAlmacenOutbox();
  await encolarPendiente('IN018108', { estadoViaje: 'activo', payload: { x: 1 }, payloadHash: 'hash-1' }, { sbFetch });

  const fila = await obtenerPorManifiesto('IN018108', { sbFetch });
  assert.equal(fila.estado_entrega, 'pendiente');
  assert.equal(fila.intentos, 0);
  assert.equal(fila.payload_hash, 'hash-1');
});

test('encolarPendiente: reencolar el mismo manifiesto actualiza la fila existente, nunca duplica', async () => {
  const sbFetch = crearAlmacenOutbox();
  await encolarPendiente('IN018108', { estadoViaje: 'activo', payload: { x: 1 }, payloadHash: 'hash-1' }, { sbFetch });
  await encolarPendiente('IN018108', { estadoViaje: 'activo', payload: { x: 2 }, payloadHash: 'hash-2' }, { sbFetch });

  assert.equal(sbFetch._filas().length, 1, 'no debe haber una segunda fila para el mismo manifiesto');
  const fila = await obtenerPorManifiesto('IN018108', { sbFetch });
  assert.equal(fila.payload_hash, 'hash-2');
});

test('encolarPendiente: resetea estado_entrega e intentos aunque la fila anterior estuviera fallida', async () => {
  const sbFetch = crearAlmacenOutbox([{
    manifiesto: 'IN018108', estado_entrega: 'fallido', intentos: 7, payload_hash: 'hash-vieja',
  }]);
  await encolarPendiente('IN018108', { estadoViaje: 'activo', payload: { x: 9 }, payloadHash: 'hash-nueva' }, { sbFetch });

  const fila = await obtenerPorManifiesto('IN018108', { sbFetch });
  assert.equal(fila.estado_entrega, 'pendiente');
  assert.equal(fila.intentos, 0);
});

// ── listarListasParaEnvio ────────────────────────────────────────────────────

test('listarListasParaEnvio: solo pendiente/fallido con backoff ya vencido', async () => {
  const pasado = new Date(Date.now() - 1000).toISOString();
  const futuro = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const sbFetch = crearAlmacenOutbox([
    { manifiesto: 'A', estado_entrega: 'pendiente', proximo_intento_en: pasado },
    { manifiesto: 'B', estado_entrega: 'fallido', proximo_intento_en: pasado },
    { manifiesto: 'C', estado_entrega: 'fallido', proximo_intento_en: futuro }, // backoff aún no vence
    { manifiesto: 'D', estado_entrega: 'confirmado', proximo_intento_en: pasado },
  ]);

  const listas = await listarListasParaEnvio({ limite: 10 }, { sbFetch });
  const manifiestos = listas.map(f => f.manifiesto).sort();
  assert.deepEqual(manifiestos, ['A', 'B']);
});

// ── marcarEnviado / marcarConfirmado / marcarFallido ───────────────────────

test('marcarConfirmado: pone estado_entrega=confirmado y limpia ultimo_error', async () => {
  const sbFetch = crearAlmacenOutbox([{ manifiesto: 'A', estado_entrega: 'enviado', ultimo_error: 'algo' }]);
  await marcarConfirmado('A', { enlacePublico: null, insId: null }, { sbFetch });
  const fila = await obtenerPorManifiesto('A', { sbFetch });
  assert.equal(fila.estado_entrega, 'confirmado');
  assert.equal(fila.ultimo_error, null);
});

test('marcarConfirmado: persiste enlace_publico e ins_id cuando Portal V2 los devuelve', async () => {
  const sbFetch = crearAlmacenOutbox([{ manifiesto: 'A', estado_entrega: 'enviado' }]);
  await marcarConfirmado('A', { enlacePublico: 'https://portal/tri/xyz', insId: 42 }, { sbFetch });
  const fila = await obtenerPorManifiesto('A', { sbFetch });
  assert.equal(fila.enlace_publico, 'https://portal/tri/xyz');
  assert.equal(fila.ins_id, 42);
});

test('marcarConfirmado: enlace_publico/ins_id quedan en null para un manifiesto finalizado (sin enlace)', async () => {
  const sbFetch = crearAlmacenOutbox([{ manifiesto: 'B', estado_entrega: 'enviado' }]);
  await marcarConfirmado('B', { enlacePublico: null, insId: null }, { sbFetch });
  const fila = await obtenerPorManifiesto('B', { sbFetch });
  assert.equal(fila.enlace_publico, null);
  assert.equal(fila.ins_id, null);
});

test('marcarFallido: incrementa intentos y calcula backoff exponencial creciente', async () => {
  const sbFetch = crearAlmacenOutbox([{ manifiesto: 'A', estado_entrega: 'enviado', intentos: 0 }]);
  const antes = Date.now();

  await marcarFallido('A', { error: 'timeout', intentosActuales: 0, intentosMax: 20 }, { sbFetch });
  const fila1 = await obtenerPorManifiesto('A', { sbFetch });
  assert.equal(fila1.estado_entrega, 'fallido');
  assert.equal(fila1.intentos, 1);
  const retraso1 = new Date(fila1.proximo_intento_en).getTime() - antes;
  assert.ok(retraso1 >= 55_000 && retraso1 <= 65_000, `primer backoff ~60s, fue ${retraso1}ms`);

  await marcarFallido('A', { error: 'timeout', intentosActuales: 1, intentosMax: 20 }, { sbFetch });
  const fila2 = await obtenerPorManifiesto('A', { sbFetch });
  assert.equal(fila2.intentos, 2);
  const retraso2 = new Date(fila2.proximo_intento_en).getTime() - antes;
  assert.ok(retraso2 > retraso1, 'el backoff debe crecer con cada intento');
});

test('marcarFallido: al alcanzar intentosMax pasa a fallido_permanente y deja de reintentarse solo', async () => {
  const sbFetch = crearAlmacenOutbox([{ manifiesto: 'A', estado_entrega: 'fallido', intentos: 2 }]);
  await marcarFallido('A', { error: 'timeout', intentosActuales: 2, intentosMax: 3 }, { sbFetch });
  const fila = await obtenerPorManifiesto('A', { sbFetch });
  assert.equal(fila.estado_entrega, 'fallido_permanente');
  assert.equal(fila.intentos, 3);
});

// ── listarEstancadas / reabrirParaReintento ─────────────────────────────────

test('listarEstancadas: solo filas enviado con actualizado_en más viejo que el umbral', async () => {
  const viejo = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const reciente = new Date().toISOString();
  const sbFetch = crearAlmacenOutbox([
    { manifiesto: 'A', estado_entrega: 'enviado', actualizado_en: viejo },
    { manifiesto: 'B', estado_entrega: 'enviado', actualizado_en: reciente },
    { manifiesto: 'C', estado_entrega: 'confirmado', actualizado_en: viejo },
  ]);

  const estancadas = await listarEstancadas({ umbralMs: 10 * 60 * 1000 }, { sbFetch });
  assert.deepEqual(estancadas.map(f => f.manifiesto), ['A']);
});

test('reabrirParaReintento: vuelve la fila a pendiente con proximo_intento_en inmediato', async () => {
  const sbFetch = crearAlmacenOutbox([{ manifiesto: 'A', estado_entrega: 'enviado' }]);
  await reabrirParaReintento('A', { sbFetch });
  const fila = await obtenerPorManifiesto('A', { sbFetch });
  assert.equal(fila.estado_entrega, 'pendiente');
  assert.ok(new Date(fila.proximo_intento_en).getTime() <= Date.now());
});


// ── Persistencia verificable de marcarConfirmado ────────────────────────────

test('marcarConfirmado: no confirma si Supabase devuelve error detallado', async () => {
  const sbFetchDetallado = async () => ({
    ok: false, status: 500, data: null, error: 'fallo simulado', tipo: 'servidor',
  });
  await assert.rejects(
    marcarConfirmado('A', { enlacePublico: null, insId: 7 }, { sbFetch: async () => [], sbFetchDetallado }),
    /fallo simulado/
  );
});

test('marcarConfirmado: exige exactamente una fila persistida', async () => {
  const sbFetchDetallado = async () => ({ ok: true, status: 200, data: [], error: null, tipo: 'ninguno' });
  await assert.rejects(
    marcarConfirmado('A', { enlacePublico: null, insId: 7 }, { sbFetch: async () => [], sbFetchDetallado }),
    /exactamente 1 fila/
  );
});

test('marcarConfirmado: acepta una fila representada por Supabase', async () => {
  let llamada;
  const sbFetchDetallado = async (...args) => {
    llamada = args;
    return { ok: true, status: 200, data: [{ manifiesto: 'A', estado_entrega: 'confirmado' }], error: null, tipo: 'ninguno' };
  };
  const fila = await marcarConfirmado('A', { enlacePublico: null, insId: 7 }, { sbFetch: async () => [], sbFetchDetallado });
  assert.equal(fila.estado_entrega, 'confirmado');
  assert.equal(llamada[3].Prefer, 'return=representation');
});
