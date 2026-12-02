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
 * Encola una obligación de envío nueva. Nunca se llama para un (manifiesto,
 * enlace) que obtenerPorManifiestoYEnlace() ya haya encontrado — por eso
 * usa POST simple (no upsert): dos encolamientos del mismo enlace exacto
 * violarían la restricción UNIQUE de la migración y el llamador debe
 * tratar eso como "ya existe", nunca reintentar el POST.
 */
export async function encolarPendiente({ manifiesto, tipoEvento, bloqueNumero, enlace, telefono }, { sbFetch }) {
  const ahora = new Date().toISOString();
  return sbFetch('/whatsapp_envios_outbox', 'POST', [{
    manifiesto,
    tipo_evento: tipoEvento,
    bloque_numero: bloqueNumero ?? null,
    enlace,
    enlace_hash: calcularHashEnlace(enlace),
    telefono,
    estado_entrega: 'pendiente',
    intentos: 0,
    proximo_intento_en: ahora,
    actualizado_en: ahora,
  }], { 'Prefer': 'return=representation' });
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
