/**
 * services/rbac/serviceAuth.js — Autenticación servicio-a-servicio (Sprint INT-1)
 *
 * Resuelve la limitación documentada al crear
 * GET /api/integraciones/inspecciones/:manifiesto: requirePermiso() (ver
 * middleware.js) falla-cerrado cuando req.erpUserId es null, y la única vía
 * sin JWT que requireErpAuth acepta (X-Internal-Api-Key) deja erpUserId en
 * null a propósito — por diseño, nunca debe obtener bypass de RBAC humano
 * (ver middleware.test.js: "X-Internal-Api-Key... nunca obtiene bypass").
 * Esa limitación NO se toca aquí. En vez de debilitarla, este módulo agrega
 * un mecanismo PARALELO y explícito para que un servicio autorizado (no una
 * persona) se autentique con su propia identidad y su propio permiso,
 * SIN pasar por req.erpUserId ni por el RBAC humano (roles/permisos/
 * rol_permisos en Supabase, pensado para profiles.id).
 *
 * ── Por qué un catálogo separado, no una fila falsa en RBAC humano ──────────
 * roles/permisos/rol_permisos modelan personas (profiles.id, UUID de Supabase
 * Auth). Un servicio no es una persona: no tiene sesión, no inicia sesión por
 * JWT, no debe aparecer en profiles. Forzarlo a ese modelo exigiría filas
 * ficticias (un "usuario" que representa a Portal V2) y mezclar dos conceptos
 * de identidad distintos. En su lugar, REGISTRO_SERVICIOS es un catálogo
 * propio, en código — igual de auditable, sin tocar tablas pensadas para
 * personas. Si en el futuro hay muchos servicios y se vuelve difícil de
 * mantener en código, migrar a una tabla propia (ej. `servicios_api`) es un
 * cambio aislado a este archivo; no afecta RBAC humano.
 *
 * ── Credenciales ─────────────────────────────────────────────────────────
 *   X-Service-Id:  identificador del servicio (ej. "portal-v2")
 *   X-Service-Key: secreto del servicio, UNA variable de entorno por
 *                  servicio (mismo patrón ya usado por INTERNAL_API_KEY y
 *                  LEGACY_TC_TOKEN en index.js: un secreto dedicado por
 *                  mecanismo, nunca uno compartido entre mecanismos
 *                  distintos). Nunca se reutiliza X-Internal-Api-Key: ese
 *                  header ya tiene semántica propia (ERP backward-compat,
 *                  erpUserId=null, sin permiso específico) y mezclarlo aquí
 *                  ensancharía su alcance sin que nadie lo decidiera
 *                  explícitamente.
 *
 * Comparación por tiempo constante (crypto.timingSafeEqual) — no por "!=="
 * como INTERNAL_API_KEY/LEGACY_TC_TOKEN — para no introducir una regresión
 * de seguridad al mismo tiempo que se documenta esta mejora: un secreto de
 * servicio puede compartirse entre más procesos (CI, otros entornos) que un
 * secreto humano, así que vale la pena el estándar más alto aquí. No se
 * retrofitea a los mecanismos existentes: tocarlos está fuera de alcance de
 * esta tarea y el diff debe quedar aislado al endpoint nuevo.
 *
 * Fail-closed en cada paso: sin headers → no es este mecanismo (cae al
 * siguiente); con headers pero sin env var configurada → 503 explícito
 * (nunca "autorizado por defecto"); servicio desconocido, secreto incorrecto,
 * o secreto no configurado → 401; servicio válido pero sin el permiso
 * pedido → 403. Nunca hay un camino que termine en next() sin una
 * comparación de secreto exitosa Y el permiso exacto concedido.
 */
import crypto from 'node:crypto';

/**
 * Catálogo de servicios autorizados. Añadir un servicio nuevo: una entrada
 * aquí + su variable de entorno de secreto — no requiere tocar Supabase ni
 * ningún endpoint existente.
 */
const REGISTRO_SERVICIOS = {
  'portal-v2': {
    envVarSecreto: 'PORTAL_V2_SERVICE_KEY',
    permisos: new Set(['integraciones:inspecciones:consultar']),
  },
};

/**
 * Comparación de secretos en tiempo constante. timingSafeEqual exige
 * buffers de igual longitud; cuando no coinciden, se compara el buffer
 * recibido contra sí mismo (mismo costo de tiempo que una comparación real)
 * en vez de retornar false de inmediato, para no filtrar por timing cuánto
 * mide el secreto correcto.
 */
function compararSeguro(recibido, esperado) {
  const bufRecibido = Buffer.from(String(recibido ?? ''), 'utf8');
  const bufEsperado = Buffer.from(String(esperado ?? ''), 'utf8');
  if (bufRecibido.length !== bufEsperado.length) {
    crypto.timingSafeEqual(bufRecibido, bufRecibido);
    return false;
  }
  return crypto.timingSafeEqual(bufRecibido, bufEsperado);
}

/**
 * Valida las credenciales de servicio de un request contra el registro.
 * Nunca lanza.
 *
 * @param {import('express').Request} req
 * @returns {
 *   | { presente: false }
 *   | { presente: true, ok: false, status: number, error: string }
 *   | { presente: true, ok: true, servicioId: string, permisos: Set<string> }
 * }
 */
export function validarCredencialesServicio(req) {
  const servicioId = req.headers['x-service-id'];
  const claveRecibida = req.headers['x-service-key'];

  if (!servicioId && !claveRecibida) {
    return { presente: false };
  }

  const entrada = REGISTRO_SERVICIOS[servicioId];
  if (!entrada) {
    return { presente: true, ok: false, status: 401, error: 'Servicio no reconocido' };
  }

  const secretoConfigurado = process.env[entrada.envVarSecreto] || '';
  if (!secretoConfigurado) {
    return {
      presente: true, ok: false, status: 503,
      error: `Servicio no disponible: ${entrada.envVarSecreto} no configurada`,
    };
  }

  if (!claveRecibida || !compararSeguro(claveRecibida, secretoConfigurado)) {
    return { presente: true, ok: false, status: 401, error: 'Credenciales de servicio inválidas' };
  }

  return { presente: true, ok: true, servicioId, permisos: entrada.permisos };
}

/**
 * Middleware combinador para UN endpoint puntual: acepta identidad de
 * servicio (X-Service-Id/X-Service-Key + permiso de servicio) O la
 * autenticación ERP humana existente (requireErpAuth + requirePermiso, sin
 * modificarlas). Se monta por ruta — nunca reemplaza a requireErpAuth ni a
 * requirePermiso de forma global, y no se aplica a ningún otro endpoint.
 *
 * @param {object} opts
 * @param {string} opts.permisoServicio — nombre exacto en REGISTRO_SERVICIOS[id].permisos.
 * @param {string} opts.permisoHumano — permiso RBAC humano (catálogo Supabase), para el
 *   camino existente sin cambios.
 * @param {import('express').RequestHandler} opts.requireErpAuth — middleware existente,
 *   pasado por el llamador; este módulo no lo importa ni lo modifica.
 * @param {(permiso: string, deps: object) => import('express').RequestHandler} opts.requirePermiso
 *   — factory existente, pasado por el llamador; este módulo no la modifica.
 * @param {{sbFetch: Function}} opts.deps
 * @returns {import('express').RequestHandler}
 */
export function requireErpOrServicio({ permisoServicio, permisoHumano, requireErpAuth, requirePermiso, deps }) {
  return function requireErpOrServicioMiddleware(req, res, next) {
    const resultado = validarCredencialesServicio(req);

    if (resultado.presente) {
      if (!resultado.ok) {
        return res.status(resultado.status).json({ error: resultado.error });
      }
      if (!resultado.permisos.has(permisoServicio)) {
        return res.status(403).json({ error: 'Permiso de servicio insuficiente', permiso: permisoServicio });
      }
      // Identidad de servicio, explícitamente distinta de un usuario ERP:
      // erpUserId se deja en null a propósito (no es una persona), pero a
      // diferencia de X-Internal-Api-Key, aquí SÍ hay una identidad
      // verificada y auditable (req.servicioId) y un permiso ya confirmado
      // — el handler no necesita (ni debe) volver a llamar requirePermiso.
      req.servicioId = resultado.servicioId;
      req.erpUserId = null;
      req.erpUserEmail = null;
      return next();
    }

    // Sin credenciales de servicio: camino humano existente, intacto.
    return requireErpAuth(req, res, () => requirePermiso(permisoHumano, deps)(req, res, next));
  };
}
