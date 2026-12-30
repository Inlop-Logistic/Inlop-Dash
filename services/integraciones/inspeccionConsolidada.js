/**
 * services/integraciones/inspeccionConsolidada.js
 *
 * Contrato de integración Inlop-Dash → Portal V2: dado un número de
 * manifiesto, consolida en un solo objeto todo lo que Portal V2 necesita
 * para crear/recuperar la inspección vehicular asociada — para viajes
 * tanto ACTIVOS como FINALIZADOS.
 *
 * ── NOTA DE ARQUITECTURA (colisión de nombres "manifiesto") ─────────────────
 * Dash tiene su PROPIO campo `manifiesto` en la tabla `cumplidos` (alias de
 * `number_order` de ControlT) — DISTINTO del `trip_number`/`codigo_controlt`.
 * Portal V2, en una auditoría previa, confirmó como regla funcional que su
 * propio `ins_number_manifest = trip_number` (NO el `number_order`/
 * `cumplidos.manifiesto` de Dash). Este módulo busca y resuelve TODO por
 * TRIP_NUMBER — el parámetro se llama "manifiesto" únicamente porque así lo
 * nombra el contrato con Portal V2. El `cumplidos.manifiesto`/`number_order`
 * real de Dash se devuelve aparte, en `numero_orden_controlt`, y NUNCA se usa
 * como clave de búsqueda. Si Portal V2 alguna vez necesitara buscar por el
 * otro número, este contrato debe revisarse explícitamente — no asumir
 * equivalencia entre ambos.
 *
 * ── FUENTES (todas inyectadas, sin acceso directo a red/DB desde aquí) ──────
 *   - cache:          { viajes: { data: [...] } } — Resume en memoria (activos).
 *   - sbFetch:        adaptador Supabase REST ya usado en todo el backend.
 *   - getTripDetail:  única autoridad SOAP/ControlT (tripService.js) — ya
 *                      cubre activos y finalizados vía su propia caché en
 *                      cumplidos.soap_*; este módulo no reimplementa SOAP.
 *   - controltSbFetch: adaptador sbFetch que getTripDetail requiere.
 *   - extraerTelefono: normalizador ya usado en syncCumplidos/mapSolicitud.
 *
 * NO escribe en ninguna tabla. NO crea ni modifica nada en Portal V2 (fuera
 * de alcance de esta tarea). NO envía tipo_vehiculo (lo selecciona el
 * conductor en Portal V2) ni ningún campo tipo_operacion.
 *
 * `planificado_por` se devuelve tal cual lo expone SOAP (usuario de ControlT
 * que planilló la orden), marcado explícitamente como identidad NO
 * verificada — nunca debe usarse como creador de la inspección sin validar
 * su correspondencia con `users.cedula` en Portal V2 (responsabilidad de
 * Portal V2, fuera de alcance aquí).
 *
 * ── BATCH / `prefetch` (fase 1, auditoría consumo Supabase) ─────────────────
 * `deps.prefetch`, si viene, es el resultado de prefetchConsolidacion() más
 * abajo: mapas ya resueltos de cumplidos/solicitudes/empresas_cliente para
 * VARIOS manifiestos a la vez (encolarCandidatos() los arma con 3 consultas
 * en lote en vez de 3 por manifiesto). Cuando `prefetch` NO viene — el caso
 * del GET individual /api/integraciones/inspecciones/:manifiesto, que sigue
 * intacto — esta función sigue haciendo sus 3 consultas individuales
 * exactamente como antes. getTripDetail() (SOAP) nunca se salta ni se
 * batchea aquí: sigue siendo la única autoridad, llamada siempre, para
 * cada manifiesto, con o sin prefetch.
 */
import { chunk } from './lotes.js';

const LOTE_IN_DEFAULT = 150;

/**
 * @param {string} manifiesto — en realidad trip_number/codigo_controlt (ver nota arriba).
 * @param {{
 *   cache: { viajes: { data: Array<object> } },
 *   sbFetch: Function,
 *   getTripDetail: Function,
 *   controltSbFetch: Function,
 *   extraerTelefono: Function,
 * }} deps
 * @returns {Promise<{encontrado: false} | object>}
 */
export async function obtenerInspeccionConsolidada(manifiesto, deps) {
  const { cache, sbFetch, getTripDetail, controltSbFetch, extraerTelefono, prefetch } = deps;

  const incidencias = [];
  const trazabilidad = {};

  // ── 1. ¿Activo? (Resume en memoria) ──
  const viajeActivo = (cache?.viajes?.data || []).find(
    v => String(v.trip_number) === String(manifiesto)
  ) || null;

  // ── 2. ¿Existe fila en cumplidos? (activo reciente o finalizado) ──
  // Con prefetch (batch): el mapa ya trae esta fila, sin consulta
  // individual. Sin prefetch (GET individual): igual que siempre.
  let cumplido;
  if (prefetch?.cumplidoPorId) {
    cumplido = prefetch.cumplidoPorId.get(String(manifiesto)) || null;
  } else {
    const cumplidoRows = await sbFetch(
      `/cumplidos?id=eq.${encodeURIComponent(manifiesto)}` +
      `&select=id,manifiesto,placa,conductor,conductor_tel,cliente,empresa_cliente_id,` +
      `origen,destino,estado_controlt,estado_cumplido,fecha_viaje,fecha_finalizacion,soap_paradas` +
      `&limit=1`
    );
    cumplido = cumplidoRows?.[0] || null;
  }

  if (!viajeActivo && !cumplido) {
    return { encontrado: false };
  }

  const estado_viaje = viajeActivo ? 'activo' : 'finalizado';
  trazabilidad.estado_viaje = viajeActivo ? 'cache.viajes.data (Resume)' : 'cumplidos';

  // ── 3. SOAP/ControlT — única autoridad, cubre activos y finalizados ──
  let detalle = null;
  try {
    detalle = await getTripDetail(String(manifiesto), { sbFetch: controltSbFetch });
    trazabilidad.soap = 'tripService.getTripDetail';
  } catch (err) {
    incidencias.push({ campo: 'soap', motivo: 'no_disponible', detalle: err.message });
  }

  // ── 4. Solicitud asociada (mismo patrón que GET /api/programacion/:id/solicitud) ──
  let solicitud;
  if (prefetch?.solicitudPorTripNumber) {
    solicitud = prefetch.solicitudPorTripNumber.get(String(manifiesto)) || null;
  } else {
    const SOL_SELECT = [
      'id', 'codigo_solicitud', 'external_ref', 'canal',
      'empresa_cliente_id', 'agencia_id', 'agencia_nombre', 'estado',
    ].join(',');
    const sols = await sbFetch(
      `/solicitudes?controlt_trip_number=eq.${encodeURIComponent(manifiesto)}&limit=1&select=${SOL_SELECT}`
    );
    solicitud = sols?.[0] || null;
  }
  if (solicitud) {
    trazabilidad.solicitud = 'solicitudes.controlt_trip_number';
  } else {
    incidencias.push({ campo: 'solicitud', motivo: 'sin_solicitud_asociada' });
  }

  // ── 5. Cliente: id + nombre ──
  const empresaClienteId = solicitud?.empresa_cliente_id || cumplido?.empresa_cliente_id || null;
  let clienteNombre = null;
  if (empresaClienteId) {
    if (prefetch?.empresaPorId) {
      clienteNombre = prefetch.empresaPorId.get(String(empresaClienteId))?.razon_social || null;
    } else {
      const emp = await sbFetch(
        `/empresas_cliente?id=eq.${encodeURIComponent(empresaClienteId)}&select=id,razon_social&limit=1`
      );
      clienteNombre = emp?.[0]?.razon_social || null;
    }
    trazabilidad.cliente = solicitud?.empresa_cliente_id
      ? 'solicitudes.empresa_cliente_id → empresas_cliente'
      : 'cumplidos.empresa_cliente_id → empresas_cliente';
  } else if (cumplido?.cliente) {
    // Nombre de cliente persistido como texto libre (resuelto por
    // syncCumplidos), sin id de empresas_cliente confirmado.
    clienteNombre = cumplido.cliente;
    trazabilidad.cliente = 'cumplidos.cliente (texto libre, sin id)';
    incidencias.push({ campo: 'cliente.id', motivo: 'solo_nombre_libre_sin_id_resuelto' });
  } else {
    incidencias.push({ campo: 'cliente', motivo: 'sin_cliente_resuelto' });
  }
  if (!empresaClienteId && !cumplido?.cliente) {
    incidencias.push({ campo: 'cliente.id', motivo: 'no_disponible' });
  }

  // ── 6. Placa y conductor: Resume si está activo, cumplidos si no ──
  const placa = viajeActivo?.license_plate || cumplido?.placa || null;
  if (!placa) incidencias.push({ campo: 'vehiculo.placa', motivo: 'no_disponible' });
  trazabilidad.vehiculo_placa = viajeActivo?.license_plate
    ? 'cache.viajes.data'
    : (cumplido?.placa ? 'cumplidos.placa' : null);

  const conductorNombre = viajeActivo?.driver_name || cumplido?.conductor || detalle?.conductor_nombre || null;
  if (!conductorNombre) incidencias.push({ campo: 'conductor.nombre', motivo: 'no_disponible' });

  const conductorTelefono = viajeActivo
    ? (extraerTelefono(viajeActivo.driver_phone, viajeActivo.full_driver) || null)
    : (cumplido?.conductor_tel || null);
  if (!conductorTelefono) incidencias.push({ campo: 'conductor.telefono', motivo: 'no_disponible' });

  // Cédula del conductor: NUNCA asumir que viene poblada. Única fuente
  // posible es SOAP (tripMapper ya la intenta extraer); en la práctica rara
  // vez está presente. Si falta, se devuelve null explícito + incidencia —
  // nunca se infiere ni se fabrica.
  const conductorCedula = detalle?.conductor_cedula || null;
  if (!conductorCedula) {
    incidencias.push({ campo: 'conductor.cedula', motivo: 'no_confirmado_por_ninguna_fuente' });
  }

  // ── 7. Ruta ──
  const origen = viajeActivo?.city_origin || cumplido?.origen || null;
  const destino = viajeActivo?.city_destination || cumplido?.destino || null;
  if (!origen) incidencias.push({ campo: 'ruta.origen', motivo: 'no_disponible' });
  if (!destino) incidencias.push({ campo: 'ruta.destino', motivo: 'no_disponible' });

  // ── 8. Mercancía: descripciones reales de producto (nunca códigos) ──
  // paradas (SOAP en vivo) o cumplidos.soap_paradas (histórico persistido)
  // tienen la MISMA forma (tripMapper.mapParada/mapProducto) — productos[].descripcion
  // ya viene mapeada desde description_product/Descripcion/NombreProducto,
  // nunca desde un código.
  const paradasFuente = detalle?.paradas || cumplido?.soap_paradas || [];
  const descripciones = Array.from(new Set(
    (Array.isArray(paradasFuente) ? paradasFuente : [])
      .flatMap(p => (Array.isArray(p?.productos) ? p.productos : []))
      .map(pr => pr?.descripcion)
      .filter(d => typeof d === 'string' && d.trim() !== '')
  ));
  if (descripciones.length === 0) {
    incidencias.push({ campo: 'mercancia.descripciones', motivo: 'sin_descripcion_producto' });
  }
  trazabilidad.mercancia = detalle?.paradas ? 'SOAP (vivo o caché fresca)' : (cumplido?.soap_paradas ? 'cumplidos.soap_paradas (histórico)' : null);

  return {
    encontrado: true,
    manifiesto: String(manifiesto),
    trip_number: viajeActivo?.trip_number || cumplido?.id || String(manifiesto),
    numero_orden_controlt: cumplido?.manifiesto || viajeActivo?.number_order || null,
    estado_viaje,
    cliente: {
      id: empresaClienteId,
      nombre: clienteNombre,
    },
    vehiculo: {
      placa,
      // tipo deliberadamente ausente: lo selecciona el conductor en Portal V2.
    },
    conductor: {
      cedula: conductorCedula,
      nombre: conductorNombre,
      telefono: conductorTelefono,
    },
    ruta: {
      origen,
      destino,
    },
    mercancia: {
      descripciones,
    },
    planificado_por: detalle?.planificado_por ? {
      username_soap: detalle.planificado_por.username ?? null,
      fullname_soap: detalle.planificado_por.fullname ?? null,
      identidad_verificada: false,
      advertencia: 'Usuario de ControlT que planilló la orden, NO el conductor. ' +
        'No validado contra users.cedula de Portal V2 — nunca usar como creador de la inspección sin esa verificación.',
    } : null,
    solicitud: solicitud ? {
      id: solicitud.id,
      codigo_solicitud: solicitud.codigo_solicitud,
      estado: solicitud.estado,
    } : null,
    trazabilidad,
    incidencias,
  };
}

/**
 * Prefetch batch de cumplidos + solicitudes + empresas_cliente para una
 * LISTA de candidatos — una consulta por lote (no por manifiesto) y por
 * tabla, en vez de hasta 3 consultas individuales por cada uno. Pensada
 * para encolarCandidatos() (manifiestoSyncEmisor.js); el resultado se pasa
 * como `deps.prefetch` a obtenerInspeccionConsolidada().
 *
 * Mismas columnas SELECT que las 3 consultas individuales que reemplaza
 * (ver arriba). `controlt_trip_number` se agrega solo acá, en la consulta
 * de solicitudes: hace falta para construir el mapa por trip_number,
 * porque el filtro `in.(...)` puede devolver filas de varios manifiestos a
 * la vez (la consulta individual no lo necesita: su `eq.` ya resuelve una
 * sola fila conocida).
 *
 * getTripDetail() (SOAP) NO se toca ni se batchea aquí — sigue siendo
 * responsabilidad exclusiva de obtenerInspeccionConsolidada(), llamada
 * siempre, para cada manifiesto, con o sin este prefetch.
 *
 * @param {Array<string>} manifiestos
 * @param {{ sbFetch: Function, tamanoLote?: number }} deps
 * @returns {Promise<{
 *   cumplidoPorId: Map<string, object>,
 *   solicitudPorTripNumber: Map<string, object>,
 *   empresaPorId: Map<string, object>,
 * }>}
 */
export async function prefetchConsolidacion(manifiestos, { sbFetch, tamanoLote = LOTE_IN_DEFAULT } = {}) {
  const unicos = Array.from(new Set((manifiestos || []).map(String).filter(Boolean)));

  const cumplidoPorId = new Map();
  for (const lote of chunk(unicos, tamanoLote)) {
    const listaIn = lote.map(encodeURIComponent).join(',');
    const filas = await sbFetch(
      `/cumplidos?id=in.(${listaIn})` +
      `&select=id,manifiesto,placa,conductor,conductor_tel,cliente,empresa_cliente_id,` +
      `origen,destino,estado_controlt,estado_cumplido,fecha_viaje,fecha_finalizacion,soap_paradas`
    );
    // `null` = error HTTP de Supabase (ver contrato de sbFetch en index.js),
    // nunca "0 filas" (eso es `[]`). Tratarlo como lista vacía haría que
    // hasta `tamanoLote` manifiestos finalizados (que solo existen en
    // cumplidos, no en cache.viajes.data) se vean como "encontrado: false"
    // y desaparezcan de la sincronización de este tick sin ningún error
    // reportado. Se propaga como excepción en su lugar.
    if (filas === null) {
      throw new Error(
        `prefetchConsolidacion: Supabase devolvió error al consultar cumplidos ` +
        `para un lote de ${lote.length} manifiesto(s) — ver log de Supabase arriba para el detalle`
      );
    }
    for (const fila of filas) {
      cumplidoPorId.set(String(fila.id), fila);
    }
  }

  const SOL_SELECT_BATCH = [
    'id', 'codigo_solicitud', 'external_ref', 'canal',
    'empresa_cliente_id', 'agencia_id', 'agencia_nombre', 'estado',
    'controlt_trip_number',
  ].join(',');
  const solicitudPorTripNumber = new Map();
  for (const lote of chunk(unicos, tamanoLote)) {
    const listaIn = lote.map(encodeURIComponent).join(',');
    const filas = await sbFetch(
      `/solicitudes?controlt_trip_number=in.(${listaIn})&select=${SOL_SELECT_BATCH}`
    );
    if (filas === null) {
      throw new Error(
        `prefetchConsolidacion: Supabase devolvió error al consultar solicitudes ` +
        `para un lote de ${lote.length} manifiesto(s) — ver log de Supabase arriba para el detalle`
      );
    }
    // ── RIESGO DOCUMENTADO — unicidad de controlt_trip_number NO confirmada ──
    // `solicitudes.controlt_trip_number` NO tiene una restricción UNIQUE
    // conocida: no aparece como tal en ninguna migración de este repo
    // (la tabla `solicitudes` ni siquiera tiene su CREATE TABLE en
    // supabase/migrations/ — se creó antes de esa carpeta o fuera de git) y
    // docs/integraciones/controlt/ARQUITECTURA_DATOS_VIAJE.md §5 describe la
    // relación 1:1 solicitud↔viaje como un MODELO PROPUESTO a futuro, no
    // como el estado actual; el esquema vigente la documenta como
    // "TEXT NULL | Referencia opcional a ControlT", sin mención de
    // unicidad. El propio index.js ya maneja resultados de
    // `controlt_trip_number=in.(...)` sin asumir una sola fila por
    // trip_number (ver syncSolicitudes, líneas ~2886-2899 y ~4436-4446).
    //
    // Por eso, si alguna vez hay más de una solicitud con el mismo
    // controlt_trip_number, NO se cambia aquí qué criterio de negocio
    // decide cuál es "la" solicitud correcta — eso es una decisión de
    // producto fuera de alcance de esta función. Se preserva la MISMA
    // semántica que ya tenía la consulta individual reemplazada
    // (`...&limit=1`, sin `ORDER BY`): quedarse con la primera fila que
    // Postgrest devuelva para ese filtro, sea cual sea ese orden.
    //
    // Riesgo real que esto NO resuelve: Postgrest/Postgres no garantiza
    // que el orden de filas para un filtro `eq.` de una sola clave sea el
    // mismo que el orden relativo de esas mismas filas dentro de un
    // filtro `in.(...)` con muchas claves a la vez (el plan de consulta
    // puede ser distinto). Es decir: si existieran duplicados, el GET
    // individual (sin prefetch) y este prefetch en lote PODRÍAN escoger
    // filas distintas para el mismo trip_number — no porque este cambio
    // haya alterado el criterio, sino porque el criterio original (ningún
    // ORDER BY) nunca fue determinista para empezar. Mitigación posible,
    // NO aplicada en esta fase por tocar selección funcional: agregar un
    // `ORDER BY` explícito y estable (p. ej. por `id`) a AMBAS consultas
    // (esta y la individual en obtenerInspeccionConsolidada), lo que haría
    // el comportamiento consistente entre ambos caminos — pero sigue sin
    // definir cuál solicitud es la "correcta" de negocio cuando hay más de
    // una; esa definición requiere una decisión de producto explícita.
    for (const fila of filas) {
      // Una solicitud por trip_number — misma semántica que el limit=1 de
      // la consulta individual: si hubiera más de una, se conserva la
      // primera encontrada (ver nota de riesgo arriba: ese "primera" no
      // está garantizado que coincida con el de la consulta individual).
      const clave = String(fila.controlt_trip_number);
      if (!solicitudPorTripNumber.has(clave)) solicitudPorTripNumber.set(clave, fila);
    }
  }

  const idsEmpresa = new Set();
  for (const f of cumplidoPorId.values()) if (f.empresa_cliente_id) idsEmpresa.add(String(f.empresa_cliente_id));
  for (const s of solicitudPorTripNumber.values()) if (s.empresa_cliente_id) idsEmpresa.add(String(s.empresa_cliente_id));

  const empresaPorId = new Map();
  for (const lote of chunk(Array.from(idsEmpresa), tamanoLote)) {
    const listaIn = lote.map(encodeURIComponent).join(',');
    const filas = await sbFetch(`/empresas_cliente?id=in.(${listaIn})&select=id,razon_social`);
    if (filas === null) {
      throw new Error(
        `prefetchConsolidacion: Supabase devolvió error al consultar empresas_cliente ` +
        `para un lote de ${lote.length} id(s) — ver log de Supabase arriba para el detalle`
      );
    }
    for (const fila of filas) empresaPorId.set(String(fila.id), fila);
  }

  return { cumplidoPorId, solicitudPorTripNumber, empresaPorId };
}
