/**
 * Unit tests for manifiestoSyncEmisor.js
 * Run: node --test services/integraciones/manifiestoSyncEmisor.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encolarCandidatos,
  enviarPendientes,
  reconciliar,
  _resetMutexParaTests,
} from './manifiestoSyncEmisor.js';
import { obtenerPorManifiesto } from './manifiestoSyncOutbox.js';

// ── Almacén outbox + cumplidos combinado (mismo estilo que
// manifiestoSyncOutbox.test.js, extendido con una tabla cumplidos de solo
// lectura para listarCandidatos) ───────────────────────────────────────────

function crearAlmacen({ outbox = [], cumplidos = [] } = {}) {
  const tablas = { manifiesto_sync_outbox: outbox.map(f => ({ ...f })), cumplidos: cumplidos.map(f => ({ ...f })) };

  function parseFiltros(query) {
    const params = new URLSearchParams(query ?? '');
    return [...params.entries()].filter(([k]) => !['select', 'order', 'limit'].includes(k));
  }
  function coincideFiltro(fila, campo, condicion) {
    const valor = fila[campo];
    if (condicion.startsWith('eq.')) return String(valor) === decodeURIComponent(condicion.slice(3));
    if (condicion.startsWith('gte.')) return valor != null && new Date(valor).getTime() >= new Date(decodeURIComponent(condicion.slice(4))).getTime();
    if (condicion.startsWith('lte.')) return valor != null && new Date(valor).getTime() <= new Date(decodeURIComponent(condicion.slice(4))).getTime();
    if (condicion.startsWith('in.(') && condicion.endsWith(')')) {
      return condicion.slice(4, -1).split(',').map(decodeURIComponent).includes(String(valor));
    }
    return true;
  }

  async function sbFetch(qs, method = 'GET', body = null, extraHeaders = null) {
    const [ruta, query] = qs.split('?');
    const tabla = ruta.slice(1);
    if (!tablas[tabla]) tablas[tabla] = [];
    const filtros = parseFiltros(query);

    if (method === 'POST') {
      const esUpsert = extraHeaders?.Prefer?.includes('merge-duplicates');
      if (esUpsert) {
        const existente = tablas[tabla].find(f => f.manifiesto === body.manifiesto);
        if (existente) { Object.assign(existente, body); return [existente]; }
      }
      const nueva = { ...body };
      tablas[tabla].push(nueva);
      return [nueva];
    }
    if (method === 'PATCH') {
      const afectadas = tablas[tabla].filter(f => filtros.every(([c, cond]) => coincideFiltro(f, c, cond)));
      afectadas.forEach(f => Object.assign(f, body));
      return afectadas;
    }
    let resultado = tablas[tabla].filter(f => filtros.every(([c, cond]) => coincideFiltro(f, c, cond)));
    const params = new URLSearchParams(query ?? '');
    const limit = params.get('limit');
    if (limit) resultado = resultado.slice(0, Number(limit));
    return resultado;
  }

  sbFetch._tablas = tablas;
  return sbFetch;
}

function depsConsolidacion() {
  return {
    getTripDetail: async () => ({ conductor_cedula: null, conductor_nombre: null, planificado_por: null, paradas: [] }),
    controltSbFetch: async () => ({ data: null }),
    extraerTelefono: (tel) => tel || null,
  };
}

// ── encolarCandidatos ────────────────────────────────────────────────────────

test('encolarCandidatos: manifiesto activo nuevo (no estaba en el outbox) se encola', async () => {
  _resetMutexParaTests();
  const cache = { viajes: { data: [{ trip_number: 'IN018108', license_plate: 'ABC123', driver_name: 'Juan', city_origin: 'Bogotá', city_destination: 'Medellín' }] } };
  const sbFetch = crearAlmacen({});

  const r = await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });

  assert.equal(r.ok, true);
  assert.deepEqual(r.encolados, ['IN018108']);
  const fila = await obtenerPorManifiesto('IN018108', { sbFetch });
  assert.equal(fila.estado_viaje, 'activo');
  assert.equal(fila.estado_entrega, 'pendiente');
});

test('encolarCandidatos: manifiesto finalizado reciente (solo en cumplidos) se encola', async () => {
  _resetMutexParaTests();
  const cache = { viajes: { data: [] } };
  const fechaReciente = new Date(Date.now() - 60 * 60 * 1000).toISOString(); // 1h atrás
  const sbFetch = crearAlmacen({
    cumplidos: [{ id: 'IN099999', manifiesto: 'ORD-1', placa: 'XYZ', conductor: 'Pedro', origen: 'Cali', destino: 'Bogotá', fecha_finalizacion: fechaReciente }],
  });

  const r = await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });

  assert.deepEqual(r.encolados, ['IN099999']);
  const fila = await obtenerPorManifiesto('IN099999', { sbFetch });
  assert.equal(fila.estado_viaje, 'finalizado');
});

test('encolarCandidatos: manifiesto ya existente y SIN cambios no se reencola (evita envíos innecesarios)', async () => {
  _resetMutexParaTests();
  const cache = { viajes: { data: [{ trip_number: 'IN018108', license_plate: 'ABC123', driver_name: 'Juan', city_origin: 'Bogotá', city_destination: 'Medellín' }] } };
  const sbFetch = crearAlmacen({});

  const r1 = await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });
  assert.deepEqual(r1.encolados, ['IN018108']);

  _resetMutexParaTests();
  const r2 = await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });
  assert.deepEqual(r2.encolados, []);
  assert.deepEqual(r2.sinCambios, ['IN018108']);
});

test('encolarCandidatos: manifiesto modificado (cambia placa) se reencola con el nuevo payload', async () => {
  _resetMutexParaTests();
  const cache = { viajes: { data: [{ trip_number: 'IN018108', license_plate: 'ABC123', driver_name: 'Juan', city_origin: 'Bogotá', city_destination: 'Medellín' }] } };
  const sbFetch = crearAlmacen({});
  await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });

  cache.viajes.data[0].license_plate = 'NUEVA99';
  _resetMutexParaTests();
  const r2 = await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });

  assert.deepEqual(r2.encolados, ['IN018108']);
  const fila = await obtenerPorManifiesto('IN018108', { sbFetch });
  assert.equal(fila.payload.vehiculo.placa, 'NUEVA99');
});

// ── enviarPendientes ─────────────────────────────────────────────────────────

test('enviarPendientes: lote con resultados mixtos marca cada manifiesto según SU propio resultado', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    outbox: [
      { manifiesto: 'A', estado_entrega: 'pendiente', proximo_intento_en: ahora, payload: { trip_number: 'A' }, intentos: 0 },
      { manifiesto: 'B', estado_entrega: 'pendiente', proximo_intento_en: ahora, payload: { trip_number: 'B' }, intentos: 0 },
    ],
  });
  const fetchFn = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ resultados: [
      { manifiesto: 'A', estado: 'ok', estado_ciclo: 'ciclo_cerrado', enlace_publico: null, ins_id: 77 },
      { manifiesto: 'B', estado: 'error', detalle: 'dato inválido' },
    ] }),
  });

  const r = await enviarPendientes({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.equal(r.ok, true);
  assert.deepEqual(r.confirmados, ['A']);
  assert.equal(r.fallidos.length, 1);
  assert.equal(r.fallidos[0].manifiesto, 'B');

  const filaA = await obtenerPorManifiesto('A', { sbFetch });
  const filaB = await obtenerPorManifiesto('B', { sbFetch });
  assert.equal(filaA.estado_entrega, 'confirmado');
  assert.equal(filaB.estado_entrega, 'fallido');
});

test('enviarPendientes: persiste enlace_publico/ins_id del resultado de Portal V2 en el outbox (para whatsappEnvioEmisor)', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    outbox: [{ manifiesto: 'A', estado_entrega: 'pendiente', proximo_intento_en: ahora, payload: { trip_number: 'A' }, intentos: 0 }],
  });
  const fetchFn = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ resultados: [
      { manifiesto: 'A', estado: 'ok', estado_ciclo: 'ciclo_activo', enlace_publico: 'https://portal/tri/xyz', ins_id: 77 },
    ] }),
  });

  await enviarPendientes({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  const filaA = await obtenerPorManifiesto('A', { sbFetch });
  assert.equal(filaA.enlace_publico, 'https://portal/tri/xyz');
  assert.equal(filaA.ins_id, 77);
});

test('enviarPendientes: reenvío del mismo lote confirmado ya no aparece (idempotente, no se reenvía lo confirmado)', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    outbox: [{ manifiesto: 'A', estado_entrega: 'pendiente', proximo_intento_en: ahora, payload: { trip_number: 'A' }, intentos: 0 }],
  });
  const fetchFn = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ resultados: [{ manifiesto: 'A', estado: 'ok', estado_ciclo: 'ciclo_cerrado', enlace_publico: null, ins_id: null }] }) });

  await enviarPendientes({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });
  _resetMutexParaTests();
  const r2 = await enviarPendientes({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.equal(r2.enviados, 0, 'una fila ya confirmada no debe volver a enviarse');
});

test('enviarPendientes: Portal V2 no disponible → todo el lote vuelve a fallido con backoff, nunca se marca confirmado', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    outbox: [{ manifiesto: 'A', estado_entrega: 'pendiente', proximo_intento_en: ahora, payload: { trip_number: 'A' }, intentos: 0 }],
  });
  const fetchFn = async () => { throw new Error('ECONNREFUSED'); };

  const r = await enviarPendientes({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.equal(r.ok, false);
  const fila = await obtenerPorManifiesto('A', { sbFetch });
  assert.equal(fila.estado_entrega, 'fallido');
  assert.equal(fila.intentos, 1);
  assert.ok(new Date(fila.proximo_intento_en).getTime() > Date.now(), 'debe programar un reintento futuro, no inmediato');
});

test('enviarPendientes: credenciales inválidas (401) → fallido, nunca confirmado', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    outbox: [{ manifiesto: 'A', estado_entrega: 'pendiente', proximo_intento_en: ahora, payload: { trip_number: 'A' }, intentos: 0 }],
  });
  const fetchFn = async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: 'Credenciales de servicio inválidas' }) });

  const r = await enviarPendientes({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto-malo', fetchFn });

  assert.equal(r.ok, false);
  const fila = await obtenerPorManifiesto('A', { sbFetch });
  assert.equal(fila.estado_entrega, 'fallido');
});

// ── reconciliar ──────────────────────────────────────────────────────────────

test('reconciliar: reabre entregas estancadas (enviado, sin confirmar, viejas) para reintento', async () => {
  _resetMutexParaTests();
  const viejo = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const sbFetch = crearAlmacen({
    outbox: [{ manifiesto: 'A', estado_entrega: 'enviado', actualizado_en: viejo, payload: { trip_number: 'A' } }],
  });
  const cache = { viajes: { data: [] } };

  const r = await reconciliar({ cache, sbFetch, estancadoUmbralMs: 10 * 60 * 1000, ...depsConsolidacion() });

  assert.deepEqual(r.reabiertas, ['A']);
  const fila = await obtenerPorManifiesto('A', { sbFetch });
  assert.equal(fila.estado_entrega, 'pendiente');
});

test('reconciliar: no crea una segunda fila para un manifiesto que ya tiene outbox (evita duplicar)', async () => {
  _resetMutexParaTests();
  const cache = { viajes: { data: [{ trip_number: 'IN018108', license_plate: 'ABC123', driver_name: 'Juan', city_origin: 'Bogotá', city_destination: 'Medellín' }] } };
  const sbFetch = crearAlmacen({});
  await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });

  _resetMutexParaTests();
  await reconciliar({ cache, sbFetch, ...depsConsolidacion() });

  assert.equal(sbFetch._tablas.manifiesto_sync_outbox.length, 1);
});


test('enviarPendientes: un PATCH de confirmación fallido nunca agrega el manifiesto a confirmados', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    outbox: [{ manifiesto: 'A', estado_entrega: 'pendiente', proximo_intento_en: ahora, payload: { trip_number: 'A' }, intentos: 0 }],
  });
  const fetchFn = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ resultados: [{
      manifiesto: 'A', estado: 'ok', estado_ciclo: 'ciclo_cerrado', enlace_publico: null, ins_id: 42,
    }] }),
  });
  const sbFetchDetallado = async () => ({
    ok: false, status: 503, data: null, error: 'Supabase no disponible', tipo: 'servidor',
  });
  const r = await enviarPendientes({
    sbFetch, sbFetchDetallado, baseUrl: 'https://portal.example',
    servicioKey: 'secreto', fetchFn,
  });
  assert.deepEqual(r.confirmados, []);
  assert.equal(r.fallidos[0].manifiesto, 'A');
  assert.match(r.fallidos[0].error, /persistencia_confirmacion_fallida/);
  assert.equal((await obtenerPorManifiesto('A', { sbFetch })).estado_entrega, 'fallido');
});

test('enviarPendientes: no confirma respuesta ok con contrato incompleto', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    outbox: [{ manifiesto: 'A', estado_entrega: 'pendiente', proximo_intento_en: ahora, payload: { trip_number: 'A' }, intentos: 0 }],
  });
  const fetchFn = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ resultados: [{ manifiesto: 'A', estado: 'ok' }] }),
  });
  const r = await enviarPendientes({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });
  assert.deepEqual(r.confirmados, []);
  assert.equal(r.fallidos[0].error, 'contrato_respuesta_incompleto_o_inconsistente');
  assert.equal((await obtenerPorManifiesto('A', { sbFetch })).estado_entrega, 'fallido');
});
