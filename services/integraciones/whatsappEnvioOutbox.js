/**
 * services/integraciones/whatsappEnvioOutbox.js
 *
 * Acceso a whatsapp_envios_outbox (ver supabase/migrations/
 * 20261202000000_whatsapp_envios_outbox.sql). Sin lógica de negocio de
 * cuándo encolar o reintentar (eso vive en whatsappEnvioEmisor.js); este
 * módulo solo sabe leer/escribir filas — mismo reparto que
 * manifiestoSyncOutbox.js/manifiestoSyncEmisor.js.
 *
 * `sbFetch` inyectado es el sbFetch GLOBAL de index.js (path, method, body,
 * extraHeaders) → datos directos o null en error.
 */
import crypto from 'node:crypto';

export function calcularHashEnlace(enlace) {
  return crypto.createHash('sha256').update(String(enlace || '')).digest('hex');
}

/**
 * Fila existente para este (manifiesto, enlace) exacto — null si nunca se
 * encoló. El llamador usa esto para decidir SI vale la pena encolar (nunca
 * resetear a 'pendiente' un envío ya confirmado del mismo enlace).
 */
export async function obtenerPorManifiestoYEnlace(manifiesto, enlaceHash, { sbFetch }) {
  const filas = await sbFetch(
    `/whatsapp_envios_outbox?manifiesto=eq.${encodeURIComponent(manifiesto)}` +
    `&enlace_hash=eq.${encodeURIComponent(enlaceHash)}&limit=1`
  );
  return filas?.[0] || null;
}

/**
 * Encola una obligación de envío nueva, o reconoce que ya existe.
 *
 * El llamador normalmente ya comprobó con obtenerPorManifiestoYEnlace()
 * que este (manifiesto, enlace) no está encolado — pero esa comprobación
 * es un SELECT y este es un INSERT posterior, separados: dos ticks
 * concurrentes (o dos instancias del proceso) pueden pasar ambos el
 * chequeo antes de que cualquiera inserte. La corrección real nunca puede
 * depender solo de ese chequeo previo — depende de intentar el INSERT y
 * de interpretar correctamente lo que Supabase/PostgREST responde:
 *
 *   - 2xx                → 'creado'. La fila realmente se insertó.
 *   - 409 (UNIQUE(manifiesto, enlace_hash)) → 'ya_existia'. Alguien (este
 *     mismo llamador en un intento anterior, u otro proceso concurrente)
 *     ya encoló este enlace exacto — se recupera la fila real (nunca se
 *     asume su contenido) y se trata como éxito idempotente, NUNCA como
 *     error.
 *   - cualquier otra falla (conexión, autenticación, 5xx, respuesta
 *     no-JSON) → 'error'. Nunca se reporta como encolado ni como
 *     duplicado conocido — el llamador debe poder diferenciarlo y
 *     reintentar en el próximo tick.
 *
 * Nunca se usa sbFetch() (que colapsa cualquier no-2xx a `null`, sin forma
 * de distinguir un 409 esperado de un 500/401/timeout real) — se usa
 * sbFetchDetallado(), que preserva status/tipo. Ver auditoría del commit
 * aeadeb6.
 *
 * @returns {Promise<{
 *   resultado: 'creado'|'ya_existia'|'error',
 *   fila: object|null,
 *   error: string|null,
 *   tipoError: string|null,
 * }>}
 */
export async function encolarPendiente({ manifiesto, tipoEvento, bloqueNumero, enlace, telefono }, { sbFetch, sbFetchDetallado }) {
  const ahora = new Date().toISOString();
  const hash = calcularHashEnlace(enlace);

  const respuesta = await sbFetchDetallado('/whatsapp_envios_outbox', 'POST', [{
    manifiesto,
    tipo_evento: tipoEvento,
    bloque_numero: bloqueNumero ?? null,
    enlace,
    enlace_hash: hash,
    telefono,
    estado_entrega: 'pendiente',
    intentos: 0,
    proximo_intento_en: ahora,
    actualizado_en: ahora,
  }], { 'Prefer': 'return=representation' });

  if (respuesta.ok) {
    return { resultado: 'creado', fila: respuesta.data?.[0] ?? null, error: null, tipoError: null };
  }

  if (respuesta.tipo === 'conflicto') {
    const existente = await obtenerPorManifiestoYEnlace(manifiesto, hash, { sbFetch });
    if (existente) {
      return { resultado: 'ya_existia', fila: existente, error: null, tipoError: null };
    }
    // No debería ocurrir (el 409 implica que la fila existe), pero si la
    // transacción concurrente aún no es visible, no se inventa éxito: se
    // reporta como error real para que el llamador reintente.
    return {
      resultado: 'error', fila: null,
      error: 'Conflicto UNIQUE recibido pero la fila no es visible aún (posible lectura no consistente)',
      tipoError: 'conflicto_no_verificable',
    };
  }

  return { resultado: 'error', fila: null, error: respuesta.error, tipoError: respuesta.tipo };
}

/** Filas listas para (re)enviar: pendientes/fallidas cuyo backoff ya venció. */
export async function listarListasParaEnvio({ limite = 20 } = {}, { sbFetch }) {
  const ahoraIso = new Date().toISOString();
  const filas = await sbFetch(
    `/whatsapp_envios_outbox?estado_entrega=in.(pendiente,fallido)` +
    `&proximo_intento_en=lte.${encodeURIComponent(ahoraIso)}` +
    `&order=proximo_intento_en.asc&limit=${limite}`
  );
  return filas || [];
}

export async function marcarEnviado(id, { sbFetch }) {
  const ahora = new Date().toISOString();
  await sbFetch(
    `/whatsapp_envios_outbox?id=eq.${encodeURIComponent(id)}`,
    'PATCH',
    { estado_entrega: 'enviado', enviado_en: ahora, actualizado_en: ahora },
    { 'Prefer': 'return=minimal' }
  );
}

export async function marcarConfirmado(id, { proveedorMessageId }, { sbFetch }) {
  const ahora = new Date().toISOString();
  await sbFetch(
    `/whatsapp_envios_outbox?id=eq.${encodeURIComponent(id)}`,
    'PATCH',
    {
      estado_entrega: 'confirmado',
      confirmado_en: ahora,
      proveedor_message_id: proveedorMessageId || null,
      ultimo_error: null,
      actualizado_en: ahora,
    },
    { 'Prefer': 'return=minimal' }
  );
}

/**
 * Backoff exponencial idéntico a manifiestoSyncOutbox.js (base 60s, tope
 * 1h). Al superar intentosMax, pasa a 'fallido_permanente' — deja de
 * reintentarse solo; el llamador (whatsappEnvioEmisor) reporta esto a
 * Portal V2 para la notificación de campana.
 *
 * @returns {boolean} true si esta llamada hizo que la fila pasara a
 *   'fallido_permanente' justo ahora (para que el llamador reporte el
 *   fallo a Portal V2 exactamente una vez, no en cada tick posterior).
 */
export async function marcarFallido(id, { error, intentosActuales, intentosMax = 20 }, { sbFetch }) {
  const intentos = (intentosActuales || 0) + 1;
  const ahora = new Date().toISOString();
  const permanente = intentos >= intentosMax;
  const backoffSeg = Math.min(60 * (2 ** (intentos - 1)), 3600);
  const proximoIntento = new Date(Date.now() + backoffSeg * 1000).toISOString();

  await sbFetch(
    `/whatsapp_envios_outbox?id=eq.${encodeURIComponent(id)}`,
    'PATCH',
    {
      estado_entrega: permanente ? 'fallido_permanente' : 'fallido',
      intentos,
      ultimo_error: String(error || '').slice(0, 2000),
      proximo_intento_en: permanente ? ahora : proximoIntento,
      actualizado_en: ahora,
    },
    { 'Prefer': 'return=minimal' }
  );

  return permanente;
}

/** Filas estancadas en 'enviado' (el proceso se cayó a mitad de un envío). */
export async function listarEstancadas({ umbralMs = 10 * 60 * 1000 } = {}, { sbFetch }) {
  const corteIso = new Date(Date.now() - umbralMs).toISOString();
  const filas = await sbFetch(
    `/whatsapp_envios_outbox?estado_entrega=eq.enviado&actualizado_en=lte.${encodeURIComponent(corteIso)}`
  );
  return filas || [];
}

export async function reabrirParaReintento(id, { sbFetch }) {
  const ahora = new Date().toISOString();
  await sbFetch(
    `/whatsapp_envios_outbox?id=eq.${encodeURIComponent(id)}`,
    'PATCH',
    { estado_entrega: 'pendiente', proximo_intento_en: ahora, actualizado_en: ahora },
    { 'Prefer': 'return=minimal' }
  );
}
