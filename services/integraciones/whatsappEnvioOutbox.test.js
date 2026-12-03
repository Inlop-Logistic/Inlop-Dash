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

/**
 * `forzarSiguienteError`: cola de una sola entrada — el próximo POST a
 * sbFetchDetallado() devuelve exactamente ese resultado (sin tocar `filas`,
 * igual que el fallo real) en vez de evaluar la restricción UNIQUE. Para
 * simular conexión caída, 500 o 401 — nunca para simular 409 (eso lo
 * decide la propia restricción UNIQUE(manifiesto, enlace_hash), como en
 * Supabase real).
 */
function crearAlmacenOutbox(filasIniciales = []) {
  let filas = filasIniciales.map((f, i) => ({ id: f.id ?? i + 1, ...f }));
  let siguienteId = filas.length + 1;
  let forzarSiguienteError = null;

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

  function filtrar(query) {
    const filtros = parseFiltros(query);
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

  async function sbFetch(qs, method = 'GET', body = null) {
    const [, query] = qs.split('?');

    if (method === 'POST') {
      const nuevas = (Array.isArray(body) ? body : [body]).map(f => ({ id: siguienteId++, ...f }));
      filas.push(...nuevas);
      return nuevas;
    }

    if (method === 'PATCH') {
      const filtros = parseFiltros(query);
      const afectadas = filas.filter(f => filtros.every(([c, cond]) => coincideFiltro(f, c, cond)));
      afectadas.forEach(f => Object.assign(f, body));
      return afectadas;
    }

    return filtrar(query);
  }

  /** Simula el contrato de sbFetchDetallado() real de index.js. */
  async function sbFetchDetallado(qs, method = 'GET', body = null) {
    if (forzarSiguienteError) {
      const error = forzarSiguienteError;
      forzarSiguienteError = null;
      return error;
    }

    if (method === 'POST') {
      const nuevasFilas = Array.isArray(body) ? body : [body];

      // Simula la latencia real de una petición HTTP: dos llamadas
      // concurrentes a encolarPendiente() se intercalan AQUÍ (ambas
      // suspendidas en este punto) antes de que cualquiera evalúe la
      // restricción UNIQUE — igual que dos procesos reales compitiendo. La
      // comprobación de colisión ocurre DESPUÉS de este punto, nunca
      // antes, para que sea genuinamente la última palabra (como el índice
      // único real de Postgres en el momento del INSERT).
      await new Promise(resolve => setImmediate(resolve));

      for (const nueva of nuevasFilas) {
        const colisiona = filas.some(f => f.manifiesto === nueva.manifiesto && f.enlace_hash === nueva.enlace_hash);
        if (colisiona) {
          return {
            ok: false, status: 409, data: null,
            error: 'duplicate key value violates unique constraint "whatsapp_envios_outbox_manifiesto_enlace_unique"',
            tipo: 'conflicto',
          };
        }
      }
      const nuevas = nuevasFilas.map(f => ({ id: siguienteId++, ...f }));
      filas.push(...nuevas);
      return { ok: true, status: 201, data: nuevas, error: null, tipo: 'ninguno' };
    }

    const [, query] = qs.split('?');
    return { ok: true, status: 200, data: filtrar(query), error: null, tipo: 'ninguno' };
  }

  sbFetch._filas = () => filas;
  sbFetch.sbFetchDetallado = sbFetchDetallado;
  sbFetch._forzarSiguienteError = (resultado) => { forzarSiguienteError = resultado; };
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

test('encolarPendiente: primer envío → resultado "creado", fila con estado pendiente e intentos=0', async () => {
  const sbFetch = crearAlmacenOutbox();
  const r = await encolarPendiente({
    manifiesto: 'IN018108', tipoEvento: 'envio_inicial', bloqueNumero: null,
    enlace: 'https://portal/tri/abc', telefono: '3001234567',
  }, { sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });

  assert.equal(r.resultado, 'creado');
  assert.equal(r.error, null);

  const hash = calcularHashEnlace('https://portal/tri/abc');
  const fila = await obtenerPorManifiestoYEnlace('IN018108', hash, { sbFetch });
  assert.equal(fila.estado_entrega, 'pendiente');
  assert.equal(fila.intentos, 0);
  assert.equal(fila.enlace_hash, hash);
  assert.equal(sbFetch._filas().length, 1);
});

test('encolarPendiente: dos enlaces distintos del mismo manifiesto (envío inicial + renovación) generan dos filas independientes', async () => {
  const sbFetch = crearAlmacenOutbox();
  await encolarPendiente({
    manifiesto: 'IN018108', tipoEvento: 'envio_inicial', bloqueNumero: null,
    enlace: 'https://portal/tri/bloque1', telefono: '3001234567',
  }, { sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });
  await encolarPendiente({
    manifiesto: 'IN018108', tipoEvento: 'renovacion', bloqueNumero: 2,
    enlace: 'https://portal/tri/bloque2', telefono: '3001234567',
  }, { sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });

  assert.equal(sbFetch._filas().length, 2, 'un manifiesto puede tener varios envíos legítimos a lo largo del tiempo');
  const bloque2 = await obtenerPorManifiestoYEnlace('IN018108', calcularHashEnlace('https://portal/tri/bloque2'), { sbFetch });
  assert.equal(bloque2.tipo_evento, 'renovacion');
  assert.equal(bloque2.bloque_numero, 2);
});

// ── encolarPendiente: idempotencia, conflicto UNIQUE y clasificación de errores ──

test('encolarPendiente: segundo intento idéntico (mismo manifiesto+enlace, ya encolado) → "ya_existia", nunca duplica', async () => {
  const sbFetch = crearAlmacenOutbox();
  const datos = {
    manifiesto: 'IN1', tipoEvento: 'envio_inicial', bloqueNumero: null,
    enlace: 'https://portal/tri/abc', telefono: '3001234567',
  };
  const r1 = await encolarPendiente(datos, { sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });
  const r2 = await encolarPendiente(datos, { sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });

  assert.equal(r1.resultado, 'creado');
  assert.equal(r2.resultado, 'ya_existia');
  assert.ok(r2.fila, 'debe devolver la fila real ya existente, nunca asumir su contenido');
  assert.equal(r2.error, null);
  assert.equal(sbFetch._filas().length, 1, 'el segundo intento nunca debe crear una segunda fila');
});

test('encolarPendiente: dos intentos CONCURRENTES del mismo (manifiesto, enlace) → un solo registro, el perdedor reconoce "ya_existia"', async () => {
  const sbFetch = crearAlmacenOutbox();
  const datos = {
    manifiesto: 'IN1', tipoEvento: 'envio_inicial', bloqueNumero: null,
    enlace: 'https://portal/tri/concurrente', telefono: '3001234567',
  };

  // Promise.all simula dos ticks/procesos que pasan AMBOS el chequeo previo
  // (obtenerPorManifiestoYEnlace) antes de que cualquiera inserte — la
  // única protección real contra la duplicación es la restricción UNIQUE
  // evaluada dentro de encolarPendiente(), nunca el chequeo previo.
  const [r1, r2] = await Promise.all([
    encolarPendiente(datos, { sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado }),
    encolarPendiente(datos, { sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado }),
  ]);

  const resultados = [r1.resultado, r2.resultado].sort();
  assert.deepEqual(resultados, ['creado', 'ya_existia'], 'uno gana la carrera (creado), el otro reconoce el duplicado (ya_existia)');
  assert.equal(sbFetch._filas().length, 1, 'la carrera concurrente nunca debe producir dos filas');
});

test('encolarPendiente: HTTP 409 explícito por violación UNIQUE → "ya_existia", nunca "error"', async () => {
  const sbFetch = crearAlmacenOutbox([{
    id: 1, manifiesto: 'IN1', enlace_hash: calcularHashEnlace('https://portal/tri/abc'),
    estado_entrega: 'pendiente', intentos: 0,
  }]);
  sbFetch._forzarSiguienteError({
    ok: false, status: 409, data: null,
    error: 'duplicate key value violates unique constraint "whatsapp_envios_outbox_manifiesto_enlace_unique"',
    tipo: 'conflicto',
  });

  const r = await encolarPendiente({
    manifiesto: 'IN1', tipoEvento: 'envio_inicial', bloqueNumero: null,
    enlace: 'https://portal/tri/abc', telefono: '3001234567',
  }, { sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });

  assert.equal(r.resultado, 'ya_existia');
  assert.equal(r.error, null);
  assert.ok(r.fila, 'debe recuperar la fila real tras el 409');
});

test('encolarPendiente: HTTP 500 de Supabase → "error" real, nunca se confunde con duplicado ni con éxito', async () => {
  const sbFetch = crearAlmacenOutbox();
  sbFetch._forzarSiguienteError({
    ok: false, status: 500, data: null, error: 'internal server error', tipo: 'servidor',
  });

  const r = await encolarPendiente({
    manifiesto: 'IN1', tipoEvento: 'envio_inicial', bloqueNumero: null,
    enlace: 'https://portal/tri/abc', telefono: '3001234567',
  }, { sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });

  assert.equal(r.resultado, 'error');
  assert.equal(r.tipoError, 'servidor');
  assert.match(r.error, /internal server error/);
  assert.equal(sbFetch._filas().length, 0, 'un error real nunca debe dejar una fila a medias');
});

test('encolarPendiente: timeout/pérdida de conexión → "error" tipo "conexion", nunca reporta éxito', async () => {
  const sbFetch = crearAlmacenOutbox();
  sbFetch._forzarSiguienteError({
    ok: false, status: null, data: null, error: 'Supabase inalcanzable: The operation was aborted', tipo: 'conexion',
  });

  const r = await encolarPendiente({
    manifiesto: 'IN1', tipoEvento: 'envio_inicial', bloqueNumero: null,
    enlace: 'https://portal/tri/abc', telefono: '3001234567',
  }, { sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });

  assert.equal(r.resultado, 'error');
  assert.equal(r.tipoError, 'conexion');
  assert.equal(sbFetch._filas().length, 0);
});

test('encolarPendiente: error de autenticación (401/403) → identificado con tipo "autenticacion", nunca tratado como duplicado', async () => {
  const sbFetch = crearAlmacenOutbox();
  sbFetch._forzarSiguienteError({
    ok: false, status: 401, data: null, error: 'No API key found in request', tipo: 'autenticacion',
  });

  const r = await encolarPendiente({
    manifiesto: 'IN1', tipoEvento: 'envio_inicial', bloqueNumero: null,
    enlace: 'https://portal/tri/abc', telefono: '3001234567',
  }, { sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });

  assert.equal(r.resultado, 'error');
  assert.equal(r.tipoError, 'autenticacion');
  assert.equal(sbFetch._filas().length, 0);
});

test('encolarPendiente: reintento posterior a un error real (500) no duplica el registro una vez que la base de datos vuelve a responder', async () => {
  const sbFetch = crearAlmacenOutbox();
  const datos = {
    manifiesto: 'IN1', tipoEvento: 'envio_inicial', bloqueNumero: null,
    enlace: 'https://portal/tri/abc', telefono: '3001234567',
  };

  sbFetch._forzarSiguienteError({ ok: false, status: 500, data: null, error: 'internal server error', tipo: 'servidor' });
  const r1 = await encolarPendiente(datos, { sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });
  assert.equal(r1.resultado, 'error');
  assert.equal(sbFetch._filas().length, 0, 'el error real no debe dejar ninguna fila');

  const r2 = await encolarPendiente(datos, { sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });
  assert.equal(r2.resultado, 'creado');
  assert.equal(sbFetch._filas().length, 1);

  const r3 = await encolarPendiente(datos, { sbFetch, sbFetchDetallado: sbFetch.sbFetchDetallado });
  assert.equal(r3.resultado, 'ya_existia');
  assert.equal(sbFetch._filas().length, 1, 'el reintento tras el éxito nunca debe duplicar');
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
