/**
 * Unit tests for whatsappEnvioOutbox.js
 * Run: node --test services/integraciones/whatsappEnvioOutbox.test.js
 *
 * sbFetch fake: una sola tabla (whatsapp_envios_outbox). A diferencia de
 * manifiestoSyncOutbox (PK=manifiesto, upsert real), aquí el PK es `id`
 * autoincremental y la idempotencia (manifiesto, enlace_hash) la decide el
 * LLAMADOR vía obtenerPorManifiestoYEnlace() antes de encolar — por eso
 * POST aquí siempre inserta una fila nueva, nunca hace upsert.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  calcularHashEnlace,
  obtenerPorManifiestoYEnlace,
  encolarPendiente,
  listarListasParaEnvio,
  marcarEnviado,
  marcarConfirmado,
  marcarFallido,
  listarEstancadas,
  reabrirParaReintento,
} from './whatsappEnvioOutbox.js';

function crearAlmacenOutbox(filasIniciales = []) {
  let filas = filasIniciales.map((f, i) => ({ id: f.id ?? i + 1, ...f }));
  let siguienteId = filas.length + 1;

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

  async function sbFetch(qs, method = 'GET', body = null) {
    const [, query] = qs.split('?');
    const filtros = parseFiltros(query);

    if (method === 'POST') {
      const nuevas = (Array.isArray(body) ? body : [body]).map(f => ({ id: siguienteId++, ...f }));
      filas.push(...nuevas);
      return nuevas;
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

// ── calcularHashEnlace ──────────────────────────────────────────────────────

test('calcularHashEnlace: mismo enlace → mismo hash; enlace distinto → hash distinto', () => {
  const h1 = calcularHashEnlace('https://portal/tri/abc');
  const h2 = calcularHashEnlace('https://portal/tri/abc');
  const h3 = calcularHashEnlace('https://portal/tri/xyz');
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
});

// ── obtenerPorManifiestoYEnlace / encolarPendiente ──────────────────────────

test('obtenerPorManifiestoYEnlace: null cuando nunca se encoló ese enlace exacto', async () => {
  const sbFetch = crearAlmacenOutbox();
  const fila = await obtenerPorManifiestoYEnlace('IN1', calcularHashEnlace('https://x'), { sbFetch });
  assert.equal(fila, null);
});

test('encolarPendiente: crea una fila nueva con estado pendiente e intentos=0', async () => {
  const sbFetch = crearAlmacenOutbox();
  await encolarPendiente({
    manifiesto: 'IN018108', tipoEvento: 'envio_inicial', bloqueNumero: null,
    enlace: 'https://portal/tri/abc', telefono: '3001234567',
  }, { sbFetch });

  const hash = calcularHashEnlace('https://portal/tri/abc');
  const fila = await obtenerPorManifiestoYEnlace('IN018108', hash, { sbFetch });
  assert.equal(fila.estado_entrega, 'pendiente');
  assert.equal(fila.intentos, 0);
  assert.equal(fila.enlace_hash, hash);
});

test('encolarPendiente: dos enlaces distintos del mismo manifiesto (envío inicial + renovación) generan dos filas independientes', async () => {
  const sbFetch = crearAlmacenOutbox();
  await encolarPendiente({
    manifiesto: 'IN018108', tipoEvento: 'envio_inicial', bloqueNumero: null,
    enlace: 'https://portal/tri/bloque1', telefono: '3001234567',
  }, { sbFetch });
  await encolarPendiente({
    manifiesto: 'IN018108', tipoEvento: 'renovacion', bloqueNumero: 2,
    enlace: 'https://portal/tri/bloque2', telefono: '3001234567',
  }, { sbFetch });

  assert.equal(sbFetch._filas().length, 2, 'un manifiesto puede tener varios envíos legítimos a lo largo del tiempo');
  const bloque2 = await obtenerPorManifiestoYEnlace('IN018108', calcularHashEnlace('https://portal/tri/bloque2'), { sbFetch });
  assert.equal(bloque2.tipo_evento, 'renovacion');
  assert.equal(bloque2.bloque_numero, 2);
});

// ── listarListasParaEnvio ────────────────────────────────────────────────────

test('listarListasParaEnvio: solo pendiente/fallido con backoff ya vencido', async () => {
  const pasado = new Date(Date.now() - 1000).toISOString();
  const futuro = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const sbFetch = crearAlmacenOutbox([
    { manifiesto: 'A', estado_entrega: 'pendiente', proximo_intento_en: pasado },
    { manifiesto: 'B', estado_entrega: 'fallido', proximo_intento_en: pasado },
    { manifiesto: 'C', estado_entrega: 'fallido', proximo_intento_en: futuro },
    { manifiesto: 'D', estado_entrega: 'confirmado', proximo_intento_en: pasado },
  ]);

  const listas = await listarListasParaEnvio({ limite: 10 }, { sbFetch });
  const manifiestos = listas.map(f => f.manifiesto).sort();
  assert.deepEqual(manifiestos, ['A', 'B']);
});

// ── marcarEnviado / marcarConfirmado / marcarFallido ───────────────────────

test('marcarConfirmado: pone estado_entrega=confirmado, guarda proveedor_message_id y limpia ultimo_error', async () => {
  const sbFetch = crearAlmacenOutbox([{ id: 1, manifiesto: 'A', estado_entrega: 'enviado', ultimo_error: 'algo' }]);
  await marcarConfirmado(1, { proveedorMessageId: 'wamid.ABC' }, { sbFetch });
  const [fila] = sbFetch._filas();
  assert.equal(fila.estado_entrega, 'confirmado');
  assert.equal(fila.ultimo_error, null);
  assert.equal(fila.proveedor_message_id, 'wamid.ABC');
});

test('marcarFallido: incrementa intentos y calcula backoff exponencial creciente', async () => {
  const sbFetch = crearAlmacenOutbox([{ id: 1, manifiesto: 'A', estado_entrega: 'enviado', intentos: 0 }]);
  const antes = Date.now();

  const permanente1 = await marcarFallido(1, { error: 'timeout', intentosActuales: 0, intentosMax: 20 }, { sbFetch });
  assert.equal(permanente1, false);
  let [fila] = sbFetch._filas();
  assert.equal(fila.estado_entrega, 'fallido');
  assert.equal(fila.intentos, 1);
  const retraso1 = new Date(fila.proximo_intento_en).getTime() - antes;
  assert.ok(retraso1 >= 55_000 && retraso1 <= 65_000, `primer backoff ~60s, fue ${retraso1}ms`);

  await marcarFallido(1, { error: 'timeout', intentosActuales: 1, intentosMax: 20 }, { sbFetch });
  [fila] = sbFetch._filas();
  assert.equal(fila.intentos, 2);
  const retraso2 = new Date(fila.proximo_intento_en).getTime() - antes;
  assert.ok(retraso2 > retraso1, 'el backoff debe crecer con cada intento');
});

test('marcarFallido: al alcanzar intentosMax pasa a fallido_permanente, deja de reintentarse solo y lo reporta una sola vez', async () => {
  const sbFetch = crearAlmacenOutbox([{ id: 1, manifiesto: 'A', estado_entrega: 'fallido', intentos: 2 }]);
  const permanente = await marcarFallido(1, { error: 'timeout', intentosActuales: 2, intentosMax: 3 }, { sbFetch });
  const [fila] = sbFetch._filas();
  assert.equal(permanente, true);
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
  const sbFetch = crearAlmacenOutbox([{ id: 1, manifiesto: 'A', estado_entrega: 'enviado' }]);
  await reabrirParaReintento(1, { sbFetch });
  const [fila] = sbFetch._filas();
  assert.equal(fila.estado_entrega, 'pendiente');
  assert.ok(new Date(fila.proximo_intento_en).getTime() <= Date.now());
});
