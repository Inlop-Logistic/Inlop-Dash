/**
 * services/whatsapp/whatsappProvider.js — Adaptador del proveedor WhatsApp
 * Business API (integración WhatsApp + notificaciones internas).
 *
 * ⚠️ CORRECCIÓN FASE 2 — HALLAZGO CRÍTICO H-1 (AUDITORIA_FASE_2_WHATSAPP.md):
 * envío duplicado no coordinado entre Dash y Portal V2.
 *
 * Antes de esta corrección, este archivo hacía la llamada real a la Graph
 * API de Meta desde Dash, en paralelo y sin ninguna coordinación con la
 * tubería de envío de Portal V2 (WhatsappClient/EnviarWhatsappJob), que
 * detecta exactamente los mismos eventos (manifiesto sincronizado con
 * enlace, bloque renovado) de forma independiente. El interruptor
 * administrativo `envios_automaticos_activos` de Portal V2 nunca gobernó
 * esta tubería — apagarlo en el panel no detenía el envío desde aquí.
 *
 * Decisión arquitectónica (autorizada): Portal V2 es ahora el ÚNICO
 * responsable de enviar mensajes WhatsApp mediante Meta Cloud API. Dash
 * conserva la sincronización de manifiestos, su outbox y el proceso de
 * renovación (sigue preguntándole a Portal V2 si ya corresponde renovar un
 * bloque — ver whatsappEnvioEmisor.js:procesarRenovaciones()), pero ya no
 * envía WhatsApp directamente. No se pierde funcionalidad real: Portal V2
 * ya encola y envía el mismo mensaje desde su propio lado en cuanto recibe
 * el manifiesto o confirma la renovación (WhatsappEnvioService::
 * encolarEnvioInicial()/encolarRenovacion()) — la tubería de Dash era
 * exactamente redundante con esa.
 *
 * `enviar()` ahora está bloqueada de forma INCONDICIONAL: el bloqueo se
 * evalúa antes de leer cualquier variable de entorno, así que ningún valor
 * futuro de WHATSAPP_API_TOKEN/WHATSAPP_PHONE_NUMBER_ID/plantillas puede
 * reactivar el envío desde Dash. Revertir esto exige un cambio de código
 * explícito y revisado — nunca una variable de entorno ni una credencial.
 *
 * `estaConfigurado()` se conserva sin cambios de comportamiento (solo
 * informa si las variables de entorno siguen presentes, para el log de
 * arranque) — ya NO gobierna si se envía o no; eso lo decide únicamente el
 * bloqueo incondicional de `enviar()`.
 */

function leerConfiguracion() {
  return {
    proveedor: process.env.WHATSAPP_PROVIDER || 'meta_cloud_api',
    apiToken: process.env.WHATSAPP_API_TOKEN || '',
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
    templateInspeccion: process.env.WHATSAPP_TEMPLATE_INSPECCION || '',
    templateRenovacion: process.env.WHATSAPP_TEMPLATE_RENOVACION || '',
  };
}

/**
 * Informativo únicamente (usado solo por el log de arranque de index.js).
 * Ya no gobierna si `enviar()` puede enviar — ver corrección Fase 2 (H-1)
 * en el docblock de arriba.
 * @returns {boolean} true solo si TODO lo necesario para el envío inicial está presente.
 */
export function estaConfigurado() {
  const cfg = leerConfiguracion();
  return Boolean(cfg.apiToken && cfg.phoneNumberId && cfg.templateInspeccion);
}

/**
 * @param {{ telefono: string, enlace: string, tipoEvento: 'envio_inicial'|'renovacion', manifiesto: string }} datos
 * @param {{ fetchFn?: Function, timeoutMs?: number }} [opts]
 * @returns {Promise<{ ok: boolean, bloqueado?: boolean, status?: number, proveedorMessageId?: string|null, error?: string }>}
 *   Desde la corrección Fase 2 (hallazgo H-1), SIEMPRE devuelve
 *   `{ ok:false, bloqueado:true, error:'EMISOR_CENTRALIZADO_EN_PORTAL_V2...' }`
 *   sin leer ninguna variable de entorno ni hacer ninguna llamada HTTP a
 *   Meta. Portal V2 es el único emisor real de WhatsApp del sistema.
 */
export async function enviar(datos, opts = {}) {
  return {
    ok: false,
    bloqueado: true,
    error: 'EMISOR_CENTRALIZADO_EN_PORTAL_V2: Dash ya no envía WhatsApp directamente (corrección Fase 2, hallazgo crítico H-1 de AUDITORIA_FASE_2_WHATSAPP.md). Portal V2 es el único emisor del sistema.',
  };
}
