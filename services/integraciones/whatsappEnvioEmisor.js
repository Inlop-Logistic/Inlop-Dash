/**
 * services/integraciones/whatsappEnvioEmisor.js
 *
 * Orquesta el envío de WhatsApp al conductor y la renovación de bloque por
 * vigencia de 7 días — integración WhatsApp + notificaciones internas de
 * inspecciones. No reimplementa nada que ya exista:
 *   - manifiesto_sync_outbox (ya sincronizado y confirmado por Portal V2,
 *     incluido enlace_publico/ins_id — ver 20261202000001) es la ÚNICA
 *     fuente de "¿este manifiesto está activo, con teléfono y enlace
 *     válidos?" — nunca se inventa una segunda consulta a cache.viajes.data
 *     ni al conductor; se reutiliza el payload YA validado por
 *     obtenerInspeccionConsolidada()/extraerTelefono().
 *   - whatsappProvider.js hace el envío real (o falla limpio si no hay
 *     credenciales).
 *   - whatsappEnvioOutbox.js hace durable cada obligación de envío.
 *   - portalV2Client.renovarBloque()/reportarFalloWhatsapp() hablan con los
 *     dos endpoints nuevos de Portal V2 — Portal V2 es la única autoridad
 *     sobre si la vigencia de 7 días ya venció.
 *
 * Cuatro funciones, cada una con su propio mutex de proceso (mismo patrón
 * que manifiestoSyncEmisor.js — un solo proceso Node a la vez, pensado para
 * correr en sus propios intervalos, ver index.js):
 *   - encolarEnviosIniciales(deps) → detecta manifiestos activos, confirmados,
 *                                    con teléfono y enlace válidos, y encola
 *                                    el envío inicial si aún no se encoló
 *                                    ESE enlace exacto.
 *   - procesarRenovaciones(deps)   → para cada manifiesto activo, pide a
 *                                    Portal V2 que evalúe/renueve el bloque
 *                                    por vigencia; si renueva, encola el
 *                                    envío de WhatsApp del nuevo enlace.
 *                                    Nunca actúa sobre manifiestos
 *                                    finalizados (no están en la lista:
 *                                    "no renovar viajes finalizados").
 *   - enviarPendientesWhatsapp(deps) → toma lo que el outbox marca listo
 *                                      para (re)enviar y llama al proveedor.
 *                                      Al agotar reintentos, reporta el
 *                                      fallo definitivo a Portal V2 para la
 *                                      notificación de campana.
 *   - reconciliar(deps)             → recupera entregas estancadas en
 *                                      'enviado' (el proceso se cayó a
 *                                      mitad de un envío).
 */
import { renovarBloque, reportarFalloWhatsapp } from './portalV2Client.js';
import * as whatsappProvider from '../whatsapp/whatsappProvider.js';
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

const LOTE_TAMANO_DEFAULT = 20;
const INTENTOS_MAX_DEFAULT = 20;
const ESTANCADO_UMBRAL_MS_DEFAULT = 10 * 60 * 1000;

let encolarInicialesEnCurso = false;
let renovacionesEnCurso = false;
let envioEnCurso = false;
let reconciliacionEnCurso = false;

/** Solo para tests. */
export function _resetMutexParaTests() {
  encolarInicialesEnCurso = false;
  renovacionesEnCurso = false;
  envioEnCurso = false;
  reconciliacionEnCurso = false;
}

/**
 * Manifiestos activos cuyo último envío a Portal V2 ya fue confirmado —
 * única fuente de verdad de "activo + enlace + teléfono", ver docblock del
 * módulo. Un manifiesto sin enlace_publico (ej. 'finalizado', o un 'activo'
 * cuya sincronización aún no se confirmó) nunca aparece aquí.
 */
async function listarManifiestosActivosConEnlace({ sbFetch }) {
  const filas = await sbFetch(
    `/manifiesto_sync_outbox?estado_entrega=eq.confirmado&estado_viaje=eq.activo&enlace_publico=not.is.null`
  );
  return filas || [];
}

/**
 * Encola el envío inicial de WhatsApp para cada manifiesto activo con
 * teléfono y enlace válidos que todavía no tenga ESE enlace exacto en el
 * outbox — idempotente por diseño (ver obtenerPorManifiestoYEnlace).
 */
export async function encolarEnviosIniciales(deps) {
  const { sbFetch, sbFetchDetallado } = deps;

  if (encolarInicialesEnCurso) return { ok: false, motivo: 'tick_en_curso' };
  encolarInicialesEnCurso = true;
  try {
    const candidatos = await listarManifiestosActivosConEnlace({ sbFetch });
    const encolados = [];
    const omitidos = [];
    const errores = [];

    for (const fila of candidatos) {
      const telefono = fila.payload?.conductor?.telefono || null;
      if (!telefono) {
        omitidos.push({ manifiesto: fila.manifiesto, motivo: 'sin_telefono_valido' });
        continue;
      }

      const hash = calcularHashEnlace(fila.enlace_publico);
      const yaEncolado = await obtenerPorManifiestoYEnlace(fila.manifiesto, hash, { sbFetch });
      if (yaEncolado) {
        omitidos.push({ manifiesto: fila.manifiesto, motivo: 'enlace_ya_encolado' });
        continue;
      }

      // El chequeo de arriba es solo un atajo (evita el INSERT en el caso
      // común) — la idempotencia real ante una carrera concurrente la
      // resuelve encolarPendiente() interpretando un 409 como
      // 'ya_existia', nunca como error. Solo 'creado' cuenta como
      // encolado de verdad; 'ya_existia' se reporta aparte (nunca se
      // confunde con "encolado por este tick"), y 'error' nunca se marca
      // como encolado.
      const resultado = await encolarPendiente({
        manifiesto: fila.manifiesto,
        tipoEvento: 'envio_inicial',
        bloqueNumero: null,
        enlace: fila.enlace_publico,
        telefono,
      }, { sbFetch, sbFetchDetallado });

      if (resultado.resultado === 'creado') {
        encolados.push(fila.manifiesto);
      } else if (resultado.resultado === 'ya_existia') {
        omitidos.push({ manifiesto: fila.manifiesto, motivo: 'enlace_ya_encolado_concurrente' });
      } else {
        errores.push({ manifiesto: fila.manifiesto, error: resultado.error, tipo: resultado.tipoError });
      }
    }

    return { ok: true, candidatos: candidatos.length, encolados, omitidos, errores };
  } finally {
    encolarInicialesEnCurso = false;
  }
}

/**
 * Para cada manifiesto activo, pide a Portal V2 que evalúe la vigencia de 7
 * días del bloque actual. Portal V2 decide todo (incluido si aún no
 * corresponde) — esta función solo encola el envío de WhatsApp cuando la
 * respuesta confirma una renovación real. Un manifiesto finalizado nunca
 * aparece en los candidatos (ver listarManifiestosActivosConEnlace), así
 * que nunca se renueva.
 */
export async function procesarRenovaciones(deps) {
  const {
    sbFetch,
    sbFetchDetallado,
    baseUrl = process.env.PORTAL_V2_BASE_URL || '',
    servicioKey = process.env.DASH_SERVICE_KEY || '',
    fetchFn,
  } = deps;

  if (renovacionesEnCurso) return { ok: false, motivo: 'tick_en_curso' };
  renovacionesEnCurso = true;
  try {
    const candidatos = await listarManifiestosActivosConEnlace({ sbFetch });
    const renovados = [];
    const sinRenovar = [];
    const errores = [];

    for (const fila of candidatos) {
      const telefono = fila.payload?.conductor?.telefono || null;

      try {
        const r = await renovarBloque(fila.manifiesto, { baseUrl, servicioKey, fetchFn });
        if (!r.ok) {
          errores.push({ manifiesto: fila.manifiesto, error: r.error });
          continue;
        }
        if (!r.renovado) {
          sinRenovar.push({ manifiesto: fila.manifiesto, motivo: r.motivo });
          continue;
        }
        if (!telefono || !r.enlace) {
          // Se renovó el bloque en Portal V2 (ya ocurrió, no se puede
          // deshacer desde aquí) pero no hay a quién/qué enviarle — se
          // registra para visibilidad, nunca se inventa un envío.
          sinRenovar.push({ manifiesto: fila.manifiesto, motivo: 'renovado_sin_telefono_o_enlace' });
          continue;
        }

        // Mismo criterio que encolarEnviosIniciales(): solo 'creado' cuenta
        // como renovación encolada; 'ya_existia' (carrera concurrente con
        // otro tick/proceso) se reporta aparte, nunca como error ni como
        // duplicado silencioso; 'error' nunca se confunde con éxito.
        const resultado = await encolarPendiente({
          manifiesto: fila.manifiesto,
          tipoEvento: 'renovacion',
          bloqueNumero: r.bloque_numero,
          enlace: r.enlace,
          telefono,
        }, { sbFetch, sbFetchDetallado });

        if (resultado.resultado === 'creado') {
          renovados.push({ manifiesto: fila.manifiesto, bloque_numero: r.bloque_numero });
        } else if (resultado.resultado === 'ya_existia') {
          sinRenovar.push({ manifiesto: fila.manifiesto, motivo: 'enlace_ya_encolado_concurrente' });
        } else {
          errores.push({ manifiesto: fila.manifiesto, error: resultado.error });
        }
      } catch (err) {
        errores.push({ manifiesto: fila.manifiesto, error: err.message });
      }
    }

    return { ok: true, candidatos: candidatos.length, renovados, sinRenovar, errores };
  } finally {
    renovacionesEnCurso = false;
  }
}

/**
 * Toma lo que el outbox marca listo para enviar y llama al proveedor, uno
 * por uno (nunca en lote: el proveedor WhatsApp no tiene API de lote, y
 * procesar secuencialmente evita saturar su límite de tasa). Al agotar
 * intentosMax, reporta el fallo definitivo a Portal V2 para que dispare la
 * notificación de campana — ese reporte es best-effort: si Portal V2 no
 * responde, el estado 'fallido_permanente' ya quedó persistido en Dash
 * igual (nunca se revierte por un reporte fallido).
 */
export async function enviarPendientesWhatsapp(deps) {
  const {
    sbFetch,
    baseUrl = process.env.PORTAL_V2_BASE_URL || '',
    servicioKey = process.env.DASH_SERVICE_KEY || '',
    fetchFn,
    loteTamano = LOTE_TAMANO_DEFAULT,
    intentosMax = INTENTOS_MAX_DEFAULT,
  } = deps;

  if (envioEnCurso) return { ok: false, motivo: 'tick_en_curso' };
  envioEnCurso = true;
  try {
    const filas = await listarListasParaEnvio({ limite: loteTamano }, { sbFetch });
    const enviados = [];
    const confirmados = [];
    const fallidos = [];
    const fallosReportados = [];

    for (const fila of filas) {
      await marcarEnviado(fila.id, { sbFetch });
      enviados.push(fila.manifiesto);

      const resultado = await whatsappProvider.enviar({
        telefono: fila.telefono,
        enlace: fila.enlace,
        tipoEvento: fila.tipo_evento,
        manifiesto: fila.manifiesto,
      }, { fetchFn });

      if (resultado.ok) {
        await marcarConfirmado(fila.id, { proveedorMessageId: resultado.proveedorMessageId }, { sbFetch });
        confirmados.push(fila.manifiesto);
        continue;
      }

      const esPermanente = await marcarFallido(fila.id, {
        error: resultado.error, intentosActuales: fila.intentos, intentosMax,
      }, { sbFetch });
      fallidos.push({ manifiesto: fila.manifiesto, error: resultado.error });

      if (esPermanente) {
        const reporte = await reportarFalloWhatsapp({
          manifiesto: fila.manifiesto,
          tipo_evento: fila.tipo_evento,
          telefono: fila.telefono,
          intentos: intentosMax,
          ultimo_error: resultado.error,
        }, { baseUrl, servicioKey, fetchFn });
        fallosReportados.push({ manifiesto: fila.manifiesto, reportadoOk: reporte.ok, error: reporte.error });
      }
    }

    return { ok: true, enviados, confirmados, fallidos, fallosReportados };
  } finally {
    envioEnCurso = false;
  }
}

/**
 * Recupera filas estancadas en 'enviado' (el proceso se cayó a mitad del
 * envío, antes de poder confirmar/fallar) — mismo patrón que
 * manifiestoSyncEmisor.reconciliar().
 */
export async function reconciliar(deps) {
  const { sbFetch, estancadoUmbralMs = ESTANCADO_UMBRAL_MS_DEFAULT } = deps;

  if (reconciliacionEnCurso) return { ok: false, motivo: 'tick_en_curso' };
  reconciliacionEnCurso = true;
  try {
    const estancadas = await listarEstancadas({ umbralMs: estancadoUmbralMs }, { sbFetch });
    for (const fila of estancadas) {
      await reabrirParaReintento(fila.id, { sbFetch });
    }
    return { ok: true, reabiertas: estancadas.map(f => f.manifiesto) };
  } finally {
    reconciliacionEnCurso = false;
  }
}
