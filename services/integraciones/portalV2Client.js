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
