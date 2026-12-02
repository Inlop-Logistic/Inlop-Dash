/**
 * services/whatsapp/whatsappProvider.js — Adaptador del proveedor WhatsApp
 * Business API (integración WhatsApp + notificaciones internas).
 *
 * VERIFICACIÓN EXPLÍCITA (tarea): no hay ninguna cuenta ni credencial de
 * WhatsApp configurada en este repositorio ni en el entorno de este
 * proceso — `services/notificationOrchestrator.js` lo documenta como
 * "pendiente de aprobación de sprint futuro", y
 * `docs/NOTIFICATION_SYSTEM_ARCHITECTURE.md:688` solo RECOMIENDA Meta Cloud
 * API / 360dialog para un sprint (7.1) que nunca se construyó. Este
 * adaptador se implementa sin inventar ningún token, número ni plantilla:
 * lee únicamente variables de entorno, y si faltan, `estaConfigurado()`
 * devuelve false y `enviar()` responde `{ ok:false, error:'WHATSAPP_NO_CONFIGURADO...' }`
 * SIN intentar ninguna llamada HTTP — nunca lanza, nunca simula un envío
 * exitoso, nunca bloquea el resto del proceso.
 *
 * Proveedor por defecto: Meta Cloud API directo (POST .../messages). Patrón
 * *lazy client* — las credenciales se leen en cada llamada, no al cargar el
 * módulo, igual que recomienda la arquitectura de notificaciones existente
 * para el canal WhatsApp de clientes (nunca construido, mismo principio).
 * Cambiar de proveedor (ej. 360dialog) es un cambio aislado a este archivo.
 *
 * Variables de entorno (ninguna tiene valor por defecto no vacío — fail
 * closed real, no solo documentado):
 *   WHATSAPP_PROVIDER            (informativo; hoy solo soporta Meta Cloud API)
 *   WHATSAPP_API_TOKEN           (token de acceso del número de WhatsApp Business)
 *   WHATSAPP_PHONE_NUMBER_ID     (id del número remitente en Meta)
 *   WHATSAPP_TEMPLATE_INSPECCION (nombre de la plantilla aprobada por Meta — envío inicial)
 *   WHATSAPP_TEMPLATE_RENOVACION (nombre de la plantilla aprobada por Meta — renovación de bloque)
 */

const DEFAULT_TIMEOUT_MS = 10_000;

function leerConfiguracion() {
  return {
    proveedor: process.env.WHATSAPP_PROVIDER || 'meta_cloud_api',
    apiToken: process.env.WHATSAPP_API_TOKEN || '',
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
    templateInspeccion: process.env.WHATSAPP_TEMPLATE_INSPECCION || '',
    templateRenovacion: process.env.WHATSAPP_TEMPLATE_RENOVACION || '',
  };
}

/** @returns {boolean} true solo si TODO lo necesario para el envío inicial está presente. */
export function estaConfigurado() {
  const cfg = leerConfiguracion();
  return Boolean(cfg.apiToken && cfg.phoneNumberId && cfg.templateInspeccion);
}

async function fetchConTimeout(fetchFn, url, opts, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {{ telefono: string, enlace: string, tipoEvento: 'envio_inicial'|'renovacion', manifiesto: string }} datos
 *   `telefono` — 10 dígitos colombianos ya validados por extraerTelefono()
 *   (nunca se valida de nuevo aquí; si no viene, se rechaza explícitamente).
 * @param {{ fetchFn?: Function, timeoutMs?: number }} [opts]
 * @returns {Promise<{
 *   ok: boolean,
 *   status?: number,
 *   proveedorMessageId?: string|null,
 *   error?: string,
 * }>} — nunca lanza; cualquier falla (configuración, red, proveedor) se
 *   traduce en ok:false con un error descriptivo, para que el llamador
 *   decida el reintento.
 */
export async function enviar(datos, opts = {}) {
  const cfg = leerConfiguracion();
  const { fetchFn = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = opts;

  if (!cfg.apiToken || !cfg.phoneNumberId) {
    return {
      ok: false,
      error: 'WHATSAPP_NO_CONFIGURADO: faltan WHATSAPP_API_TOKEN/WHATSAPP_PHONE_NUMBER_ID — proveedor no habilitado',
    };
  }

  const nombrePlantilla = datos.tipoEvento === 'renovacion' ? cfg.templateRenovacion : cfg.templateInspeccion;
  if (!nombrePlantilla) {
    return {
      ok: false,
      error: `WHATSAPP_NO_CONFIGURADO: falta la plantilla aprobada para tipo_evento=${datos.tipoEvento}`,
    };
  }

  if (!datos.telefono) {
    return { ok: false, error: 'TELEFONO_INVALIDO: no hay un teléfono válido para este manifiesto' };
  }
  if (!datos.enlace) {
    return { ok: false, error: 'ENLACE_FALTANTE: no hay enlace de inspección para enviar' };
  }

  // Meta Cloud API — POST /{version}/{phone_number_id}/messages. Plantilla
  // con un único parámetro de cuerpo: el enlace de inspección. El mensaje
  // "de texto libre" nunca se usa como primer contacto (Meta lo rechaza
  // fuera de una ventana de 24h de conversación abierta por el usuario).
  const url = `https://graph.facebook.com/v19.0/${cfg.phoneNumberId}/messages`;
  const cuerpoSolicitud = {
    messaging_product: 'whatsapp',
    to: `57${datos.telefono}`,
    type: 'template',
    template: {
      name: nombrePlantilla,
      language: { code: 'es_CO' },
      components: [
        { type: 'body', parameters: [{ type: 'text', text: datos.enlace }] },
      ],
    },
  };

  let respuesta;
  try {
    respuesta = await fetchConTimeout(fetchFn, url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${cfg.apiToken}`,
      },
      body: JSON.stringify(cuerpoSolicitud),
    }, timeoutMs);
  } catch (err) {
    return { ok: false, error: `Proveedor WhatsApp inalcanzable: ${err.message}` };
  }

  let cuerpoRespuesta = null;
  try {
    const texto = await respuesta.text();
    cuerpoRespuesta = texto ? JSON.parse(texto) : null;
  } catch (err) {
    return { ok: false, status: respuesta.status, error: `Respuesta no-JSON del proveedor (HTTP ${respuesta.status}): ${err.message}` };
  }

  if (!respuesta.ok) {
    return {
      ok: false,
      status: respuesta.status,
      error: cuerpoRespuesta?.error?.message || `Proveedor WhatsApp respondió ${respuesta.status}`,
    };
  }

  return {
    ok: true,
    status: respuesta.status,
    proveedorMessageId: cuerpoRespuesta?.messages?.[0]?.id || null,
  };
}
