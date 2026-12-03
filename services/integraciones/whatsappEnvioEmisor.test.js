/**
 * Unit tests for whatsappEnvioEmisor.js
 * Run: node --test services/integraciones/whatsappEnvioEmisor.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encolarEnviosIniciales,
  procesarRenovaciones,
  enviarPendientesWhatsapp,
  reconciliar,
  _resetMutexParaTests,
} from './whatsappEnvioEmisor.js';
import { calcularHashEnlace } from './whatsappEnvioOutbox.js';

const VARS_WHATSAPP = ['WHATSAPP_API_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_TEMPLATE_INSPECCION', 'WHATSAPP_TEMPLATE_RENOVACION'];

function conWhatsappConfigurado(fn) {
  const anteriores = {};
  for (const k of VARS_WHATSAPP) anteriores[k] = process.env[k];
  process.env.WHATSAPP_API_TOKEN = 'token-test';
  process.env.WHATSAPP_PHONE_NUMBER_ID = 'phone-test';
  process.env.WHATSAPP_TEMPLATE_INSPECCION = 'tmpl-inicial';
  process.env.WHATSAPP_TEMPLATE_RENOVACION = 'tmpl-renovacion';
  return Promise.resolve(fn()).finally(() => {
    for (const k of VARS_WHATSAPP) {
      if (anteriores[k] === undefined) delete process.env[k];
      else process.env[k] = anteriores[k];
    }
  });
}

// ── Almacén combinado: manifiesto_sync_outbox (fuente de candidatos, ya
// confirmado por Portal V2 con enlace_publico) + whatsapp_envios_outbox. ──

function crearAlmacen({ syncOutbox = [], whatsappOutbox = [] } = {}) {
  const tablas = {
    manifiesto_sync_outbox: syncOutbox.map(f => ({ ...f })),
    whatsapp_envios_outbox: whatsappOutbox.map((f, i) => ({ id: f.id ?? i + 1, ...f })),
  };
  let siguienteId = tablas.whatsapp_envios_outbox.length + 1;
  let forzarSiguienteError = null;
  let forzarSiguienteErrorOpts = null;

  function parseFiltros(query) {
    const params = new URLSearchParams(query ?? '');
    return [...params.entries()].filter(([k]) => !['select', 'order', 'limit'].includes(k));
  }
  function coincideFiltro(fila, campo, condicion) {
    const valor = fila[campo];
    if (condicion === 'not.is.null') return valor !== null && valor !== undefined;
    if (condicion === 'is.null') return valor === null || valor === undefined;
    if (condicion.startsWith('eq.')) return String(valor) === decodeURIComponent(condicion.slice(3));
    if (condicion.startsWith('lte.')) return valor != null && new Date(valor).getTime() <= new Date(decodeURIComponent(condicion.slice(4))).getTime();
    if (condicion.startsWith('gte.')) return valor != null && new Date(valor).getTime() >= new Date(decodeURIComponent(condicion.slice(4))).getTime();
    if (condicion.startsWith('in.(') && condicion.endsWith(')')) {
      return condicion.slice(4, -1).split(',').map(decodeURIComponent).includes(String(valor));
    }
    return true;
  }

  async function sbFetch(qs, method = 'GET', body = null) {
    const [ruta, query] = qs.split('?');
    const tabla = ruta.slice(1);
    if (!tablas[tabla]) tablas[tabla] = [];
    const filtros = parseFiltros(query);

    if (method === 'POST') {
      const nuevas = (Array.isArray(body) ? body : [body]).map(f => (
        tabla === 'whatsapp_envios_outbox' ? { id: siguienteId++, ...f } : { ...f }
      ));
      tablas[tabla].push(...nuevas);
      return nuevas;
    }
    if (method === 'PATCH') {
      const afectadas = tablas[tabla].filter(f => filtros.every(([c, cond]) => coincideFiltro(f, c, cond)));
      afectadas.forEach(f => Object.assign(f, body));
      return afectadas;
    }
    let resultado = tablas[tabla].filter(f => filtros.every(([c, cond]) => coincideFiltro(f, c, cond)));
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

  /** Simula el contrato de sbFetchDetallado() real de index.js, solo para whatsapp_envios_outbox (la única tabla donde encolarPendiente() la usa). */
  async function sbFetchDetallado(qs, method = 'GET', body = null) {
    const [ruta, query] = qs.split('?');
    const tabla = ruta.slice(1);
    if (!tablas[tabla]) tablas[tabla] = [];

    if (forzarSiguienteError) {
      const error = forzarSiguienteError;
      const opts = forzarSiguienteErrorOpts;
      forzarSiguienteError = null;
      forzarSiguienteErrorOpts = null;
      // Simula que, justo entre el chequeo previo del llamador y este
      // INSERT, la fila de otro proceso se volvió visible — por eso la
      // recuperación posterior al 409 (obtenerPorManifiestoYEnlace) debe
      // encontrarla igual que en Supabase real.
      if (opts?.aparecerConflicto && method === 'POST') {
        const nuevasFilas = Array.isArray(body) ? body : [body];
        tablas[tabla].push(...nuevasFilas.map(f => ({ id: siguienteId++, ...f })));
      }
      return error;
    }

    if (method === 'POST') {
      const nuevasFilas = Array.isArray(body) ? body : [body];
      // Mismo punto de intercalado que whatsappEnvioOutbox.test.js — ver su
      // docblock: dos llamadas concurrentes se suspenden aquí antes de que
      // cualquiera evalúe la restricción UNIQUE.
      await new Promise(resolve => setImmediate(resolve));

      if (tabla === 'whatsapp_envios_outbox') {
        for (const nueva of nuevasFilas) {
          const colisiona = tablas[tabla].some(f => f.manifiesto === nueva.manifiesto && f.enlace_hash === nueva.enlace_hash);
          if (colisiona) {
            return {
              ok: false, status: 409, data: null,
              error: 'duplicate key value violates unique constraint "whatsapp_envios_outbox_manifiesto_enlace_unique"',
              tipo: 'conflicto',
            };
          }
        }
      }
      const nuevas = nuevasFilas.map(f => (tabla === 'whatsapp_envios_outbox' ? { id: siguienteId++, ...f } : { ...f }));
      tablas[tabla].push(...nuevas);
      return { ok: true, status: 201, data: nuevas, error: null, tipo: 'ninguno' };
    }

    let resultado = tablas[tabla].filter(f => parseFiltros(query).every(([c, cond]) => coincideFiltro(f, c, cond)));
    return { ok: true, status: 200, data: resultado, error: null, tipo: 'ninguno' };
  }

  sbFetch._tablas = tablas;
  sbFetch.sbFetchDetallado = sbFetchDetallado;
  sbFetch._forzarSiguienteError = (resultado, opts = null) => { forzarSiguienteError = resultado; forzarSiguienteErrorOpts = opts; };
  return sbFetch;
}

function filaSyncConfirmada({ manifiesto, enlace, telefono = '3001234567', estadoViaje = 'activo' }) {
  return {
    manifiesto, estado_entrega: 'confirmado', estado_viaje: estadoViaje,
    enlace_publico: enlace, ins_id: 1,
    payload: { conductor: { telefono } },
  };
}

// ── encolarEnviosIniciales ───────────────────────────────────────────────────

test('encolarEnviosIniciales: encola el envío inicial para un manifiesto activo con teléfono y enlace válidos', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/abc' })],
  });
  const r = await encolarEnviosIniciales({ sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });

  assert.deepEqual(r.encolados, ['IN1']);
  const [fila] = sbFetch._tablas.whatsapp_envios_outbox;
  assert.equal(fila.tipo_evento, 'envio_inicial');
  assert.equal(fila.bloque_numero, null);
  assert.equal(fila.telefono, '3001234567');
  assert.equal(fila.estado_entrega, 'pendiente');
});

test('encolarEnviosIniciales: omite un manifiesto sin teléfono válido, nunca inventa uno', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/abc', telefono: null })],
  });
  const r = await encolarEnviosIniciales({ sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });

  assert.deepEqual(r.encolados, []);
  assert.equal(r.omitidos[0].motivo, 'sin_telefono_valido');
  assert.equal(sbFetch._tablas.whatsapp_envios_outbox.length, 0);
});

test('encolarEnviosIniciales: nunca duplica el mismo enlace exacto ya encolado (idempotente)', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/abc' })],
  });
  await encolarEnviosIniciales({ sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });
  _resetMutexParaTests();
  const r2 = await encolarEnviosIniciales({ sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });

  assert.deepEqual(r2.encolados, []);
  assert.equal(r2.omitidos[0].motivo, 'enlace_ya_encolado');
  assert.equal(sbFetch._tablas.whatsapp_envios_outbox.length, 1);
});

test('encolarEnviosIniciales: un manifiesto finalizado nunca aparece como candidato', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/abc', estadoViaje: 'finalizado' })],
  });
  const r = await encolarEnviosIniciales({ sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });
  assert.equal(r.candidatos, 0);
});

test('encolarEnviosIniciales: colisión UNIQUE concurrente (409) al encolar → se reporta como omitido, NUNCA como encolado ni como error', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/abc' })],
  });
  // El chequeo previo (obtenerPorManifiestoYEnlace) no ve nada todavía —
  // "aparecerConflicto: true" simula que, justo entre ese chequeo y el
  // INSERT de este proceso, otro proceso ganó la carrera y su fila ya es
  // visible (consistente con que la recuperación posterior al 409 SÍ la
  // encuentre — ver sbFetchDetallado en crearAlmacen()).
  sbFetch._forzarSiguienteError({
    ok: false, status: 409, data: null,
    error: 'duplicate key value violates unique constraint "whatsapp_envios_outbox_manifiesto_enlace_unique"',
    tipo: 'conflicto',
  }, { aparecerConflicto: true });

  const r = await encolarEnviosIniciales({ sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });

  assert.deepEqual(r.encolados, [], 'un 409 reconocido como duplicado nunca debe contar como "encolado por este tick"');
  assert.deepEqual(r.errores, [], 'un 409 reconocido como duplicado nunca debe contar como error');
  assert.equal(r.omitidos[0].motivo, 'enlace_ya_encolado_concurrente');
});

test('encolarEnviosIniciales: un error real de Supabase (500) al encolar se reporta en "errores", NUNCA como encolado', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/abc' })],
  });
  sbFetch._forzarSiguienteError({
    ok: false, status: 500, data: null, error: 'internal server error', tipo: 'servidor',
  });

  const r = await encolarEnviosIniciales({ sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });

  assert.deepEqual(r.encolados, [], 'un error real nunca debe reportarse como encolado');
  assert.equal(r.errores.length, 1);
  assert.equal(r.errores[0].manifiesto, 'IN1');
  assert.equal(r.errores[0].tipo, 'servidor');
  assert.equal(sbFetch._tablas.whatsapp_envios_outbox.length, 0, 'un error real nunca debe dejar una fila a medias');
});

// ── procesarRenovaciones ─────────────────────────────────────────────────────

test('procesarRenovaciones: Portal V2 confirma renovación → encola un envío tipo renovacion con el nuevo enlace', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/bloque1' })],
  });
  const fetchFn = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ renovado: true, motivo: null, enlace: 'https://portal/tri/bloque2', bloque_numero: 2 }),
  });

  const r = await procesarRenovaciones({ sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.deepEqual(r.renovados, [{ manifiesto: 'IN1', bloque_numero: 2 }]);
  const encolada = sbFetch._tablas.whatsapp_envios_outbox.find(f => f.manifiesto === 'IN1');
  assert.equal(encolada.tipo_evento, 'renovacion');
  assert.equal(encolada.bloque_numero, 2);
  assert.equal(encolada.enlace, 'https://portal/tri/bloque2');
});

test('procesarRenovaciones: Portal V2 responde vigencia_no_cumplida → no encola nada', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/bloque1' })],
  });
  const fetchFn = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ renovado: false, motivo: 'vigencia_no_cumplida', enlace: 'https://portal/tri/bloque1', bloque_numero: 1 }),
  });

  const r = await procesarRenovaciones({ sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.deepEqual(r.sinRenovar, [{ manifiesto: 'IN1', motivo: 'vigencia_no_cumplida' }]);
  assert.equal(sbFetch._tablas.whatsapp_envios_outbox.length, 0);
});

test('procesarRenovaciones: Portal V2 inalcanzable → registra el error, nunca lanza, nunca encola', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/bloque1' })],
  });
  const fetchFn = async () => { throw new Error('ECONNRESET'); };

  const r = await procesarRenovaciones({ sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.equal(r.ok, true, 'un fallo puntual no debe tumbar el tick completo');
  assert.equal(r.errores.length, 1);
  assert.match(r.errores[0].error, /inalcanzable/);
  assert.equal(sbFetch._tablas.whatsapp_envios_outbox.length, 0);
});

test('procesarRenovaciones: nunca llama a Portal V2 por un manifiesto finalizado', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/bloque1', estadoViaje: 'finalizado' })],
  });
  let llamadas = 0;
  const fetchFn = async () => { llamadas++; return { ok: true, status: 200, text: async () => '{}' }; };

  const r = await procesarRenovaciones({ sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.equal(llamadas, 0);
  assert.equal(r.candidatos, 0);
});

test('procesarRenovaciones: colisión UNIQUE concurrente (409) al encolar el nuevo enlace → se reporta en "sinRenovar", NUNCA como renovado ni como error', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/bloque1' })],
  });
  const fetchFn = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ renovado: true, motivo: null, enlace: 'https://portal/tri/bloque2', bloque_numero: 2 }),
  });
  sbFetch._forzarSiguienteError({
    ok: false, status: 409, data: null,
    error: 'duplicate key value violates unique constraint "whatsapp_envios_outbox_manifiesto_enlace_unique"',
    tipo: 'conflicto',
  }, { aparecerConflicto: true });

  const r = await procesarRenovaciones({ sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.deepEqual(r.renovados, [], 'un 409 reconocido como duplicado nunca debe contar como renovación nueva');
  assert.deepEqual(r.errores, []);
  assert.equal(r.sinRenovar[0].motivo, 'enlace_ya_encolado_concurrente');
});

test('procesarRenovaciones: un error real de Supabase (500) al encolar el nuevo enlace se reporta en "errores", NUNCA como renovado', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/bloque1' })],
  });
  const fetchFn = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ renovado: true, motivo: null, enlace: 'https://portal/tri/bloque2', bloque_numero: 2 }),
  });
  sbFetch._forzarSiguienteError({
    ok: false, status: 500, data: null, error: 'internal server error', tipo: 'servidor',
  });

  const r = await procesarRenovaciones({ sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.deepEqual(r.renovados, [], 'un error real nunca debe reportarse como renovado');
  assert.equal(r.errores.length, 1);
  assert.equal(r.errores[0].manifiesto, 'IN1');
  assert.equal(sbFetch._tablas.whatsapp_envios_outbox.length, 0);
});

// ── enviarPendientesWhatsapp ─────────────────────────────────────────────────

test('enviarPendientesWhatsapp: envío exitoso marca confirmado con el id del proveedor', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    whatsappOutbox: [{ manifiesto: 'IN1', tipo_evento: 'envio_inicial', enlace: 'https://x', telefono: '3001234567', estado_entrega: 'pendiente', proximo_intento_en: ahora, intentos: 0 }],
  });

  await conWhatsappConfigurado(async () => {
    const fetchFn = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ messages: [{ id: 'wamid.XYZ' }] }) });
    const r = await enviarPendientesWhatsapp({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

    assert.deepEqual(r.confirmados, ['IN1']);
    const [fila] = sbFetch._tablas.whatsapp_envios_outbox;
    assert.equal(fila.estado_entrega, 'confirmado');
    assert.equal(fila.proveedor_message_id, 'wamid.XYZ');
  });
});

test('enviarPendientesWhatsapp: el proveedor no está configurado → fallido con backoff, nunca confirmado', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    whatsappOutbox: [{ manifiesto: 'IN1', tipo_evento: 'envio_inicial', enlace: 'https://x', telefono: '3001234567', estado_entrega: 'pendiente', proximo_intento_en: ahora, intentos: 0 }],
  });

  const r = await enviarPendientesWhatsapp({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto' });

  assert.equal(r.confirmados.length, 0);
  assert.equal(r.fallidos.length, 1);
  assert.match(r.fallidos[0].error, /WHATSAPP_NO_CONFIGURADO/);
  const [fila] = sbFetch._tablas.whatsapp_envios_outbox;
  assert.equal(fila.estado_entrega, 'fallido');
  assert.equal(fila.intentos, 1);
});

test('enviarPendientesWhatsapp: al agotar intentosMax pasa a fallido_permanente y reporta el fallo a Portal V2', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    whatsappOutbox: [{ manifiesto: 'IN1', tipo_evento: 'envio_inicial', enlace: 'https://x', telefono: '3001234567', estado_entrega: 'fallido', proximo_intento_en: ahora, intentos: 2 }],
  });

  const llamadasPorUrl = [];
  const fetchFn = async (url, opts) => {
    llamadasPorUrl.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };

  const r = await enviarPendientesWhatsapp({
    sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn, intentosMax: 3,
  });

  const [fila] = sbFetch._tablas.whatsapp_envios_outbox;
  assert.equal(fila.estado_entrega, 'fallido_permanente');
  assert.equal(r.fallosReportados.length, 1);
  assert.equal(r.fallosReportados[0].manifiesto, 'IN1');
  assert.equal(r.fallosReportados[0].reportadoOk, true);
  assert.ok(llamadasPorUrl.some(u => u.includes('/api/integraciones/whatsapp/fallos')));
});

test('enviarPendientesWhatsapp: si Portal V2 no confirma el reporte de fallo, el estado fallido_permanente en Dash no se revierte', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    whatsappOutbox: [{ manifiesto: 'IN1', tipo_evento: 'envio_inicial', enlace: 'https://x', telefono: '3001234567', estado_entrega: 'fallido', proximo_intento_en: ahora, intentos: 2 }],
  });
  const fetchFn = async () => { throw new Error('ECONNRESET'); };

  const r = await enviarPendientesWhatsapp({
    sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn, intentosMax: 3,
  });

  const [fila] = sbFetch._tablas.whatsapp_envios_outbox;
  assert.equal(fila.estado_entrega, 'fallido_permanente');
  assert.equal(r.fallosReportados[0].reportadoOk, false);
});

// ── reconciliar ──────────────────────────────────────────────────────────────

test('reconciliar: reabre una fila estancada en enviado', async () => {
  _resetMutexParaTests();
  const viejo = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const sbFetch = crearAlmacen({
    whatsappOutbox: [{ manifiesto: 'IN1', estado_entrega: 'enviado', actualizado_en: viejo }],
  });

  const r = await reconciliar({ sbFetch, estancadoUmbralMs: 10 * 60 * 1000 });

  assert.deepEqual(r.reabiertas, ['IN1']);
  const [fila] = sbFetch._tablas.whatsapp_envios_outbox;
  assert.equal(fila.estado_entrega, 'pendiente');
});
