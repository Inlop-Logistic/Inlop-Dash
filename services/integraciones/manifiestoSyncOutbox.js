/**
 * services/integraciones/manifiestoSyncOutbox.js
 *
 * Acceso a manifiesto_sync_outbox (ver supabase/migrations/
 * 20261129000000_manifiesto_sync_outbox.sql) — la tabla outbox que hace
 * durable la obligación de entregar cada manifiesto a Portal V2. Sin lógica
 * de negocio de cuándo/qué encolar o cuándo reintentar (eso vive en
 * manifiestoSyncEmisor.js); este módulo solo sabe leer/escribir filas.
 *
 * `sbFetch` inyectado es el sbFetch GLOBAL de index.js (path, method, body,
 * extraHeaders) → datos directos o null en error — mismo contrato que usa
 * obtenerInspeccionConsolidada. No se usa el adaptador {data,error,status}
 * de tripService aquí.
 */
import crypto from 'node:crypto';
import { chunk } from './lotes.js';

const TABLA = 'manifiesto_sync_outbox';
const LOTE_IN_DEFAULT = 150;

/**
 * Huella estable del payload — ordena las claves recursivamente antes de
 * stringify para que el hash no cambie solo por el orden de inserción de
 * propiedades (ej. entre dos ejecuciones de obtenerInspeccionConsolidada
 * con los mismos datos pero construidas en otro orden).
 */
export function calcularHashPayload(payload) {
  const ordenar = (valor) => {
    if (Array.isArray(valor)) return valor.map(ordenar);
    if (valor && typeof valor === 'object') {
      return Object.keys(valor).sort().reduce((acc, k) => {
        acc[k] = ordenar(valor[k]);
        return acc;
      }, {});
    }
    return valor;
  };
  const texto = JSON.stringify(ordenar(payload));
  return crypto.createHash('sha256').update(texto).digest('hex');
}

/** @returns {Promise<object|null>} fila existente o null si no hay ninguna. */
export async function obtenerPorManifiesto(manifiesto, { sbFetch }) {
  const filas = await sbFetch(
    `/manifiesto_sync_outbox?manifiesto=eq.${encodeURIComponent(manifiesto)}&limit=1`
  );
  return filas?.[0] || null;
}

/**
 * Versión batch de obtenerPorManifiesto(): una sola consulta `in.(...)` por
 * lote de hasta `tamanoLote` manifiestos, en vez de una consulta por
 * manifiesto. Pensada para encolarCandidatos() (manifiestoSyncEmisor.js),
 * que necesita saber si CADA candidato ya tiene fila en el outbox (y con
 * qué payload_hash) antes de decidir si reencola — sin pagar una consulta
 * por candidato. No cambia en nada la semántica de obtenerPorManifiesto
 * (que sigue existiendo tal cual, para quien solo necesite consultar uno).
 *
 * @returns {Promise<Map<string, object>>} manifiesto → fila existente.
 *   Un manifiesto sin fila en el outbox simplemente no aparece en el mapa
 *   (equivalente a que obtenerPorManifiesto() devuelva null para ese caso).
 */
export async function obtenerMuchosPorManifiesto(manifiestos, { sbFetch, tamanoLote = LOTE_IN_DEFAULT } = {}) {
  const unicos = Array.from(new Set((manifiestos || []).map(String).filter(Boolean)));
  const resultado = new Map();

  for (const lote of chunk(unicos, tamanoLote)) {
    const listaIn = lote.map(encodeURIComponent).join(',');
    const filas = await sbFetch(`/manifiesto_sync_outbox?manifiesto=in.(${listaIn})`);
    // El sbFetch global (index.js) devuelve `null` SOLO cuando Supabase
    // respondió con error HTTP (status no-ok) — una consulta exitosa sin
    // filas devuelve `[]`, nunca `null`. Tratar `null` como "sin filas"
    // haría que un error transitorio de Supabase se interprete como "este
    // lote entero de hasta `tamanoLote` manifiestos no tiene fila en el
    // outbox", lo que dispararía un reencolado innecesario para todos
    // ellos. Se propaga como excepción — el llamador (encolarCandidatos)
    // ya tiene su propio catch de nivel de tick; la próxima corrida (60s
    // después) reintenta con datos frescos.
    if (filas === null) {
      throw new Error(
        `obtenerMuchosPorManifiesto: Supabase devolvió error al consultar manifiesto_sync_outbox ` +
        `para un lote de ${lote.length} manifiesto(s) — ver log de Supabase arriba para el detalle`
      );
    }
    for (const fila of filas) {
      resultado.set(String(fila.manifiesto), fila);
    }
  }

  return resultado;
}

/**
 * Encola (crea o reemplaza) la obligación de entrega de un manifiesto con un
 * payload nuevo. SIEMPRE resetea estado_entrega a 'pendiente' e intentos a 0
 * — un contenido nuevo es una obligación de entrega nueva, independiente de
 * cuántas veces falló la versión anterior. El llamador (manifiestoSyncEmisor)
 * decide SI vale la pena llamar a esto (comparando payload_hash primero) —
 * este módulo no decide "hay cambios", solo persiste.
 */
export async function encolarPendiente(manifiesto, { estadoViaje, payload, payloadHash }, { sbFetch }) {
  const ahora = new Date().toISOString();
  await sbFetch(`/manifiesto_sync_outbox`, 'POST', {
    manifiesto,
    estado_viaje: estadoViaje,
    payload,
    payload_hash: payloadHash,
    estado_entrega: 'pendiente',
    intentos: 0,
    proximo_intento_en: ahora,
    ultimo_error: null,
    enviado_en: null,
    confirmado_en: null,
    actualizado_en: ahora,
  }, { 'Prefer': 'resolution=merge-duplicates,return=minimal' });
}

/** Filas listas para (re)enviar: pendientes/fallidas cuyo backoff ya venció. */
export async function listarListasParaEnvio({ limite = 20 } = {}, { sbFetch }) {
  const ahoraIso = new Date().toISOString();
  const filas = await sbFetch(
    `/manifiesto_sync_outbox?estado_entrega=in.(pendiente,fallido)` +
    `&proximo_intento_en=lte.${encodeURIComponent(ahoraIso)}` +
    `&order=proximo_intento_en.asc&limit=${limite}`
  );
  return filas || [];
}

export async function marcarEnviado(manifiesto, loteId, { sbFetch }) {
  const ahora = new Date().toISOString();
  await sbFetch(
    `/manifiesto_sync_outbox?manifiesto=eq.${encodeURIComponent(manifiesto)}`,
    'PATCH',
    { estado_entrega: 'enviado', lote_id: loteId, enviado_en: ahora, actualizado_en: ahora },
    { 'Prefer': 'return=minimal' }
  );
}

/**
 * `enlacePublico`/`insId` — ver supabase/migrations/
 * 20261202000001_manifiesto_sync_outbox_enlace.sql: Portal V2 ya los
 * devuelve por manifiesto (contrato de sincronización sin cambios); aquí
 * solo se persisten para que whatsappEnvioEmisor.js los lea sin una
 * segunda llamada a Portal V2. Ambos opcionales — un manifiesto
 * 'finalizado' confirmado nunca trae enlace_publico.
 */
export async function marcarConfirmado(manifiesto, { enlacePublico = null, insId = null } = {}, { sbFetch }) {
  const ahora = new Date().toISOString();
  await sbFetch(
    `/manifiesto_sync_outbox?manifiesto=eq.${encodeURIComponent(manifiesto)}`,
    'PATCH',
    {
      estado_entrega: 'confirmado',
      confirmado_en: ahora,
      ultimo_error: null,
      enlace_publico: enlacePublico,
      ins_id: insId,
      actualizado_en: ahora,
    },
    { 'Prefer': 'return=minimal' }
  );
}

/**
 * Marca una fila como fallida y calcula su próximo intento con backoff
 * exponencial (base 60s, tope 1h): 60s, 120s, 240s, ... hasta 3600s.
 * Al superar intentosMax, el estado pasa a 'fallido_permanente' — deja de
 * reintentarse solo (requiere intervención manual; ver README/entrega).
 */
export async function marcarFallido(manifiesto, { error, intentosActuales, intentosMax = 20 }, { sbFetch }) {
  const intentos = (intentosActuales || 0) + 1;
  const ahora = new Date().toISOString();
  const permanente = intentos >= intentosMax;
  const backoffSeg = Math.min(60 * (2 ** (intentos - 1)), 3600);
  const proximoIntento = new Date(Date.now() + backoffSeg * 1000).toISOString();

  await sbFetch(
    `/manifiesto_sync_outbox?manifiesto=eq.${encodeURIComponent(manifiesto)}`,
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
}

/**
 * Filas estancadas: quedaron en 'enviado' (el proceso se cayó a mitad del
 * POST, antes de poder marcar confirmado/fallido) por más de `umbralMs`.
 * Usado por la reconciliación para recuperarlas sin esperar indefinidamente.
 */
export async function listarEstancadas({ umbralMs = 10 * 60 * 1000 } = {}, { sbFetch }) {
  const corteIso = new Date(Date.now() - umbralMs).toISOString();
  const filas = await sbFetch(
    `/manifiesto_sync_outbox?estado_entrega=eq.enviado&actualizado_en=lte.${encodeURIComponent(corteIso)}`
  );
  return filas || [];
}

/** Reabre una fila estancada para que vuelva a competir por envío inmediato. */
export async function reabrirParaReintento(manifiesto, { sbFetch }) {
  const ahora = new Date().toISOString();
  await sbFetch(
    `/manifiesto_sync_outbox?manifiesto=eq.${encodeURIComponent(manifiesto)}`,
    'PATCH',
    { estado_entrega: 'pendiente', proximo_intento_en: ahora, actualizado_en: ahora },
    { 'Prefer': 'return=minimal' }
  );
}
