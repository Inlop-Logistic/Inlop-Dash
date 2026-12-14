/**
 * Unit tests for whatsappEnvioEmisor.js
 * Run: node --test services/integraciones/whatsappEnvioEmisor.test.js
 *
 * Corrección Fase 2 (hallazgo H-1): encolarEnviosIniciales() y
 * enviarPendientesWhatsapp() quedaron deshabilitadas (Portal V2 es ahora el
 * único emisor); procesarRenovaciones() sigue llamando a renovarBloque()
 * pero ya no encola su propio envío de WhatsApp. reconciliar() no cambió.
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

  sbFetch._tablas = tablas;
  return sbFetch;
}

function filaSyncConfirmada({ manifiesto, enlace, telefono = '3001234567', estadoViaje = 'activo' }) {
  return {
    manifiesto, estado_entrega: 'confirmado', estado_viaje: estadoViaje,
    enlace_publico: enlace, ins_id: 1,
    payload: { conductor: { telefono } },
  };
}

// ── encolarEnviosIniciales: deshabilitada (corrección Fase 2, H-1) ─────────

test('encolarEnviosIniciales: no encola nada, no lee manifiesto_sync_outbox, aunque haya candidatos reales', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/abc' })],
  });
  const r = await encolarEnviosIniciales({ sbFetch });

  assert.equal(r.ok, false);
  assert.equal(r.motivo, 'emisor_centralizado_en_portal_v2');
  assert.deepEqual(r.encolados, []);
  assert.equal(r.candidatos, 0);
  assert.equal(sbFetch._tablas.whatsapp_envios_outbox.length, 0, 'nunca debe escribir en el outbox');
});

test('encolarEnviosIniciales: sigue sin encolar incluso con credenciales Meta completas y válidas configuradas', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/abc' })],
  });
  await conWhatsappConfigurado(async () => {
    const r = await encolarEnviosIniciales({ sbFetch });
    assert.equal(r.motivo, 'emisor_centralizado_en_portal_v2');
    assert.equal(sbFetch._tablas.whatsapp_envios_outbox.length, 0);
  });
});

// ── procesarRenovaciones: sigue llamando a renovarBloque(), ya no envía ────

test('procesarRenovaciones: Portal V2 confirma renovación → se registra en "renovados", pero YA NO encola ningún envío propio (corrección H-1)', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/bloque1' })],
  });
  const fetchFn = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ renovado: true, motivo: null, enlace: 'https://portal/tri/bloque2', bloque_numero: 2 }),
  });

  const r = await procesarRenovaciones({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.deepEqual(r.renovados, [{ manifiesto: 'IN1', bloque_numero: 2 }]);
  assert.equal(sbFetch._tablas.whatsapp_envios_outbox.length, 0, 'Portal V2 ya envía su propio WhatsApp de renovación — Dash no debe duplicarlo');
});

test('procesarRenovaciones: Portal V2 responde vigencia_no_cumplida → no renueva, no encola nada', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/bloque1' })],
  });
  const fetchFn = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ renovado: false, motivo: 'vigencia_no_cumplida', enlace: 'https://portal/tri/bloque1', bloque_numero: 1 }),
  });

  const r = await procesarRenovaciones({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.deepEqual(r.sinRenovar, [{ manifiesto: 'IN1', motivo: 'vigencia_no_cumplida' }]);
  assert.equal(sbFetch._tablas.whatsapp_envios_outbox.length, 0);
});

test('procesarRenovaciones: Portal V2 inalcanzable → registra el error, nunca lanza', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/bloque1' })],
  });
  const fetchFn = async () => { throw new Error('ECONNRESET'); };

  const r = await procesarRenovaciones({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.equal(r.ok, true, 'un fallo puntual no debe tumbar el tick completo');
  assert.equal(r.errores.length, 1);
  assert.match(r.errores[0].error, /inalcanzable/);
});

test('procesarRenovaciones: nunca llama a Portal V2 por un manifiesto finalizado', async () => {
  _resetMutexParaTests();
  const sbFetch = crearAlmacen({
    syncOutbox: [filaSyncConfirmada({ manifiesto: 'IN1', enlace: 'https://portal/tri/bloque1', estadoViaje: 'finalizado' })],
  });
  let llamadas = 0;
  const fetchFn = async () => { llamadas++; return { ok: true, status: 200, text: async () => '{}' }; };

  const r = await procesarRenovaciones({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.equal(llamadas, 0);
  assert.equal(r.candidatos, 0);
});

// ── enviarPendientesWhatsapp: deshabilitada (corrección Fase 2, H-1) ───────

test('enviarPendientesWhatsapp: no envía nada y no toca el outbox, aunque haya filas pendientes reales', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    whatsappOutbox: [{ manifiesto: 'IN1', tipo_evento: 'envio_inicial', enlace: 'https://x', telefono: '3001234567', estado_entrega: 'pendiente', proximo_intento_en: ahora, intentos: 0 }],
  });

  const r = await enviarPendientesWhatsapp({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto' });

  assert.equal(r.ok, false);
  assert.equal(r.motivo, 'emisor_centralizado_en_portal_v2');
  assert.deepEqual(r.enviados, []);
  assert.deepEqual(r.confirmados, []);
  assert.deepEqual(r.fallidos, []);
  assert.deepEqual(r.fallosReportados, []);
  const [fila] = sbFetch._tablas.whatsapp_envios_outbox;
  assert.equal(fila.estado_entrega, 'pendiente', 'la fila preexistente no debe modificarse');
});

test('enviarPendientesWhatsapp: sigue sin enviar incluso con credenciales Meta completas y válidas configuradas', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    whatsappOutbox: [{ manifiesto: 'IN1', tipo_evento: 'envio_inicial', enlace: 'https://x', telefono: '3001234567', estado_entrega: 'pendiente', proximo_intento_en: ahora, intentos: 0 }],
  });

  await conWhatsappConfigurado(async () => {
    const fetchFn = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ messages: [{ id: 'wamid.XYZ' }] }) });
    const r = await enviarPendientesWhatsapp({ sbFetch, fetchFn });
    assert.equal(r.motivo, 'emisor_centralizado_en_portal_v2');
    assert.equal(sbFetch._tablas.whatsapp_envios_outbox[0].estado_entrega, 'pendiente');
  });
});

// ── reconciliar: sin cambios ─────────────────────────────────────────────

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
