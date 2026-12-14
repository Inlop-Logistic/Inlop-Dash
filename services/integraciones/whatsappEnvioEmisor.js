/**
 * services/integraciones/whatsappEnvioEmisor.js
 *
 * ⚠️ CORRECCIÓN FASE 2 — HALLAZGO CRÍTICO H-1 (AUDITORIA_FASE_2_WHATSAPP.md):
 * Portal V2 es ahora el ÚNICO responsable de enviar mensajes WhatsApp. Este
 * módulo seguía encolando y enviando su propio WhatsApp de forma
 * independiente y no coordinada con Portal V2 (que ya hace exactamente lo
 * mismo desde su lado al recibir el manifiesto o al renovar el bloque) —
 * `envios_automaticos_activos` de Portal V2 nunca gobernó esta tubería.
 *
 * Qué sigue intacto (sincronización de manifiestos y renovación, nunca
 * envío):
 *   - manifiesto_sync_outbox y manifiestoSyncEmisor.js — sin cambios.
 *   - whatsappEnvioOutbox.js y la tabla whatsapp_envios_outbox — sin
 *     cambios en su implementación; se conservan íntegras como historial.
 *     Simplemente ya no se les escriben filas nuevas desde aquí.
 *   - procesarRenovaciones(deps) → sigue preguntándole a Portal V2 si el
 *     bloque de cada manifiesto activo ya venció sus 7 días (única
 *     autoridad). Ya NO encola un envío de WhatsApp propio tras una
 *     renovación: Portal V2 ya lo hace desde su lado
 *     (WhatsappEnvioService::encolarRenovacion()).
 *
 * Qué queda deshabilitado (envío real — ver cada función para el detalle):
 *   - encolarEnviosIniciales(deps) → ya no encola nada. Portal V2 ya encola
 *     el envío inicial al recibir y confirmar el manifiesto
 *     (WhatsappEnvioService::encolarEnvioInicial()).
 *   - enviarPendientesWhatsapp(deps) → ya no llama al proveedor ni reporta
 *     fallos a Portal V2. whatsappProvider.enviar() además está bloqueada
 *     de forma incondicional en su propio archivo (defensa en profundidad).
 *   - reconciliar(deps) → se conserva sin cambios (solo reabre filas
 *     estancadas del outbox existente; nunca reactiva un envío real,
 *     porque enviarPendientesWhatsapp() ya no envía nada).
 */
import { renovarBloque } from './portalV2Client.js';
import {
  listarEstancadas,
  reabrirParaReintento,
} from './whatsappEnvioOutbox.js';

const ESTANCADO_UMBRAL_MS_DEFAULT = 10 * 60 * 1000;

// encolarEnviosIniciales()/enviarPendientesWhatsapp() ya no hacen nada (ver
// corrección Fase 2, hallazgo H-1) y por eso ya no necesitan su propio
// mutex — solo procesarRenovaciones() y reconciliar() siguen tocando datos.
let renovacionesEnCurso = false;
let reconciliacionEnCurso = false;

/** Solo para tests. */
export function _resetMutexParaTests() {
  renovacionesEnCurso = false;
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
 * Corrección Fase 2 (hallazgo H-1): DESHABILITADA. Portal V2 ya encola el
 * envío inicial de WhatsApp desde su propio lado en cuanto recibe y
 * confirma el manifiesto (ver IntegracionesController::
 * procesarUnManifiesto() → WhatsappEnvioService::encolarEnvioInicial()) —
 * esta función hacía exactamente lo mismo de forma independiente y no
 * coordinada. Se conserva la firma y el contrato de retorno para no romper
 * a quien la invoque (ver index.js), pero ya no lee manifiesto_sync_outbox
 * ni escribe nada en whatsapp_envios_outbox.
 */
export async function encolarEnviosIniciales(_deps) {
  return {
    ok: false,
    motivo: 'emisor_centralizado_en_portal_v2',
    candidatos: 0,
    encolados: [],
    omitidos: [],
    errores: [],
  };
}

/**
 * Para cada manifiesto activo, pide a Portal V2 que evalúe la vigencia de 7
 * días del bloque actual — Portal V2 decide todo (incluido si aún no
 * corresponde). Un manifiesto finalizado nunca aparece en los candidatos
 * (ver listarManifiestosActivosConEnlace), así que nunca se renueva.
 *
 * Corrección Fase 2 (hallazgo H-1): esta función YA NO encola un envío de
 * WhatsApp propio tras una renovación confirmada. Portal V2 ya encola y
 * envía ese mismo WhatsApp desde su lado al procesar la renovación (ver
 * InspeccionesController::renovarBloquePorVigencia() →
 * WhatsappEnvioService::encolarRenovacion()) — hacerlo también aquí era
 * exactamente la duplicidad reportada en H-1. La llamada a
 * renovarBloque() se conserva sin cambios: sigue siendo el único
 * disparador real de la renovación de 7 días.
 */
export async function procesarRenovaciones(deps) {
  const {
    sbFetch,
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

        renovados.push({ manifiesto: fila.manifiesto, bloque_numero: r.bloque_numero });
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
 * Corrección Fase 2 (hallazgo H-1): DESHABILITADA. El envío real a Meta
 * ahora vive exclusivamente en Portal V2 (WhatsappClient/EnviarWhatsappJob)
 * — whatsappProvider.enviar() además está bloqueada de forma incondicional
 * en su propio archivo (defensa en profundidad: aunque esta función se
 * invocara igual, nunca llegaría a enviar nada). Como
 * encolarEnviosIniciales()/procesarRenovaciones() ya no escriben filas
 * nuevas en whatsapp_envios_outbox, esta función no tiene nada pendiente
 * que procesar en condiciones normales; se conserva deshabilitada
 * explícitamente (en vez de dejarla "funcionando sobre una tabla vacía")
 * para no reportar fallos ni intentos de envío inexistentes a Portal V2.
 */
export async function enviarPendientesWhatsapp(_deps) {
  return {
    ok: false,
    motivo: 'emisor_centralizado_en_portal_v2',
    enviados: [],
    confirmados: [],
    fallidos: [],
    fallosReportados: [],
  };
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
