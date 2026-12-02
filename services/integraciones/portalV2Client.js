/**
 * services/integraciones/portalV2Client.js — Cliente HTTP Dash → Portal V2
 *
 * Única pieza que conoce la URL y las credenciales de salida hacia Portal
 * V2. Credencial PROPIA de esta dirección (Dash → Portal V2): DASH_SERVICE_KEY
 * — nunca PORTAL_V2_SERVICE_KEY, que es la credencial de la dirección
 * contraria (Portal V2 → Dash, ver services/rbac/serviceAuth.js) y no debe
 * reutilizarse entre direcciones (requisito explícito de la tarea).
 *
 * `fetchFn` se inyecta (por defecto, el fetch global con AbortController)
 * para que las pruebas no dependan de red real.
 */

const DEFAULT_TIMEOUT_MS = 10_000;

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
 * POST genérico a Portal V2 con el mismo manejo de errores que
 * enviarLoteManifiestos (red caída, timeout, respuesta no-JSON) — usado por
 * los endpoints de integración WhatsApp (renovar-bloque, fallos), que
 * devuelven un solo objeto en vez de {resultados: [...]}.
 */
async function postJson(path, body, { baseUrl, servicioKey, fetchFn = fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (!baseUrl) return { ok: false, status: null, datos: null, error: 'PORTAL_V2_BASE_URL no configurada' };
  if (!servicioKey) return { ok: false, status: null, datos: null, error: 'DASH_SERVICE_KEY no configurada' };

  let respuesta;
  try {
    respuesta = await fetchConTimeout(fetchFn, `${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Id': 'inlop-dash',
        'X-Service-Key': servicioKey,
      },
      body: JSON.stringify(body),
    }, timeoutMs);
  } catch (err) {
    return { ok: false, status: null, datos: null, error: `Portal V2 inalcanzable: ${err.message}` };
  }

  const textoRespuesta = await respuesta.text();
  let cuerpo = null;
  try {
    cuerpo = textoRespuesta ? JSON.parse(textoRespuesta) : null;
  } catch (err) {
    const muestra = String(textoRespuesta || '')
      .replace(/<\/?(?:html|head|body|br|b|strong|p|pre|code|div|span)[^>]*>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 700);
    return {
      ok: false,
      status: respuesta.status,
      datos: null,
      error: `Respuesta no-JSON de Portal V2 (HTTP ${respuesta.status}): ${muestra || err.message}`,
    };
  }

  if (!respuesta.ok) {
    return {
      ok: false,
      status: respuesta.status,
      datos: cuerpo,
      error: cuerpo?.error?.mensaje || cuerpo?.error || cuerpo?.motivo || `Portal V2 respondió ${respuesta.status}`,
    };
  }

  return { ok: true, status: respuesta.status, datos: cuerpo, error: null };
}

/**
 * @param {{ lote_id: string, manifiestos: object[] }} lote
 * @param {{
 *   baseUrl: string,
 *   servicioKey: string,
 *   fetchFn?: Function,
 *   timeoutMs?: number,
 * }} opts
 * @returns {Promise<{
 *   ok: boolean,
 *   status: number|null,
 *   resultados: Array<{manifiesto: string, estado: 'ok'|'error', detalle?: string}>|null,
 *   error: string|null,
 * }>} — nunca lanza; cualquier falla de red/timeout/credenciales se traduce
 *   en ok:false con error descriptivo, para que el llamador reintente.
 */
export async function enviarLoteManifiestos(lote, opts) {
  const { baseUrl, servicioKey, fetchFn = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = opts;

  if (!baseUrl) {
    return { ok: false, status: null, resultados: null, error: 'PORTAL_V2_BASE_URL no configurada' };
  }
  if (!servicioKey) {
    return { ok: false, status: null, resultados: null, error: 'DASH_SERVICE_KEY no configurada' };
  }

  let respuesta;
  try {
    respuesta = await fetchConTimeout(fetchFn, `${baseUrl}/api/integraciones/manifiestos`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Id': 'inlop-dash',
        'X-Service-Key': servicioKey,
      },
      body: JSON.stringify(lote),
    }, timeoutMs);
  } catch (err) {
    // Red caída, timeout (AbortError), DNS, Portal V2 no disponible, etc.
    return { ok: false, status: null, resultados: null, error: `Portal V2 inalcanzable: ${err.message}` };
  }

  let cuerpo = null;
  const textoRespuesta = await respuesta.text();
  try {
    cuerpo = textoRespuesta ? JSON.parse(textoRespuesta) : null;
  } catch (err) {
    // Portal puede devolver HTML/PHP en caso de un fatal o excepción no serializada.
    // Guardamos solo una muestra acotada del cuerpo para diagnóstico; nunca headers,
    // credenciales ni el payload enviado.
    const muestra = String(textoRespuesta || '')
      .replace(/<\/?(?:html|head|body|br|b|strong|p|pre|code|div|span)[^>]*>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 700);
    return {
      ok: false,
      status: respuesta.status,
      resultados: null,
      error: `Respuesta no-JSON de Portal V2 (HTTP ${respuesta.status}): ${muestra || err.message}`,
    };
  }

  if (!respuesta.ok) {
    return {
      ok: false,
      status: respuesta.status,
      resultados: Array.isArray(cuerpo?.resultados) ? cuerpo.resultados : null,
      error: cuerpo?.error?.mensaje || cuerpo?.error || `Portal V2 respondió ${respuesta.status}`,
    };
  }

  return {
    ok: true,
    status: respuesta.status,
    resultados: Array.isArray(cuerpo?.resultados) ? cuerpo.resultados : [],
    error: null,
  };
}

/**
 * Pide a Portal V2 que evalúe/renueve el bloque activo de un manifiesto por
 * vigencia de 7 días (POST /api/integraciones/inspecciones/{manifiesto}/renovar-bloque).
 * Portal V2 es la ÚNICA autoridad sobre si ya venció — esta llamada es
 * segura de repetir en cada tick para cada manifiesto activo: si la vigencia
 * no se ha cumplido, Portal V2 responde `renovado:false` sin efecto alguno.
 *
 * @returns {Promise<{
 *   ok: boolean, status: number|null, error: string|null,
 *   renovado: boolean|null, motivo: string|null,
 *   enlace: string|null, bloque_numero: number|null,
 * }>}
 */
export async function renovarBloque(manifiesto, opts) {
  const r = await postJson(
    `/api/integraciones/inspecciones/${encodeURIComponent(manifiesto)}/renovar-bloque`,
    {},
    opts
  );
  return {
    ok: r.ok,
    status: r.status,
    error: r.error,
    renovado: r.datos?.renovado ?? null,
    motivo: r.datos?.motivo ?? null,
    enlace: r.datos?.enlace ?? null,
    bloque_numero: r.datos?.bloque_numero ?? null,
  };
}

/**
 * Reporta a Portal V2 que un envío de WhatsApp agotó sus reintentos
 * (POST /api/integraciones/whatsapp/fallos), para que dispare la
 * notificación de campana TIPO_FALLO_WHATSAPP. Fire-and-forget desde el
 * punto de vista del outbox de Dash: su éxito/fallo nunca cambia el estado
 * 'fallido_permanente' ya persistido localmente (ver whatsappEnvioEmisor.js)
 * — solo afecta si Operaciones se entera por la campana o no.
 */
export async function reportarFalloWhatsapp(datos, opts) {
  const r = await postJson('/api/integraciones/whatsapp/fallos', datos, opts);
  return { ok: r.ok, status: r.status, error: r.error };
}
