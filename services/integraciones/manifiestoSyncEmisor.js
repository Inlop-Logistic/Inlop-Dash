/**
 * services/integraciones/manifiestoSyncEmisor.js
 *
 * Orquesta la sincronización Dash → Portal V2: qué manifiestos encolar,
 * cuándo reenviar, y cómo reconciliar entregas estancadas. No reimplementa
 * nada que ya exista — reutiliza obtenerInspeccionConsolidada() como única
 * fuente del JSON (igual que el GET individual, que sigue intacto) y el
 * outbox durable (manifiestoSyncOutbox.js) para no depender de memoria.
 *
 * Tres funciones, pensadas para correr en sus propios intervalos (ver
 * index.js, mismo patrón que tickSchedulerReportes):
 *   - encolarCandidatos(deps)   → detecta manifiestos nuevos/cambiados y los
 *                                 encola en el outbox. NO envía nada por HTTP.
 *   - enviarPendientes(deps)    → toma lo que el outbox marca listo para
 *                                 (re)enviar y hace el POST a Portal V2.
 *   - reconciliar(deps)         → detecta entregas estancadas (el proceso se
 *                                 cayó a mitad de un envío) y las reabre; y
 *                                 vuelve a recorrer una ventana más amplia de
 *                                 finalizados por si encolarCandidatos() se
 *                                 perdió alguno durante una caída del proceso.
 *
 * Mutex de proceso por función (mismo patrón que tickEnCurso en
 * services/reportes/scheduler.js) — sin colas ni infraestructura externa,
 * un solo proceso Node a la vez, asunción ya existente en el resto del
 * backend.
 */
import { obtenerInspeccionConsolidada, prefetchConsolidacion } from './inspeccionConsolidada.js';
import { enviarLoteManifiestos } from './portalV2Client.js';
import {
  calcularHashPayload,
  obtenerMuchosPorManifiesto,
  encolarPendiente,
  listarListasParaEnvio,
  marcarEnviado,
  marcarConfirmado,
  marcarFallido,
  listarEstancadas,
  reabrirParaReintento,
} from './manifiestoSyncOutbox.js';

const LOOKBACK_FINALIZADOS_HORAS_DEFAULT = 48;
const LOOKBACK_RECONCILIACION_HORAS_DEFAULT = 24 * 7; // 7 días
const LOTE_TAMANO_DEFAULT = 20;
const INTENTOS_MAX_DEFAULT = 20;
const ESTANCADO_UMBRAL_MS_DEFAULT = 10 * 60 * 1000;
// Tamaño de página para recorrer /cumplidos (finalizados) sin perder
// candidatos si la ventana llega a superar el límite por defecto de
// PostgREST — antes la consulta no tenía limit/offset, así que si algún
// día la ventana devolvía más filas que ese límite, las de más allá se
// perdían en silencio. Ahora se pagina hasta agotar la ventana completa.
const TAMANO_PAGINA_CANDIDATOS_DEFAULT = 1000;

let encolarEnCurso = false;
let envioEnCurso = false;
let reconciliacionEnCurso = false;

/** Solo para tests. */
export function _resetMutexParaTests() {
  encolarEnCurso = false;
  envioEnCurso = false;
  reconciliacionEnCurso = false;
}

/**
 * Manifiestos candidatos a sincronizar: todos los activos en memoria
 * (cache.viajes.data) + finalizados recientes en cumplidos (ventana
 * configurable — una vez finalizado, un viaje desaparece de cache.viajes.data,
 * así que solo cumplidos puede dar esa lista).
 */
async function listarCandidatos({ cache, sbFetch, lookbackHoras, tamanoPagina = TAMANO_PAGINA_CANDIDATOS_DEFAULT }) {
  const activos = (cache?.viajes?.data || [])
    .map(v => String(v.trip_number))
    .filter(Boolean);

  const corteIso = new Date(Date.now() - lookbackHoras * 60 * 60 * 1000).toISOString();

  // Paginación KEYSET (cursor por `id`, orden estable ascendente) — NO
  // offset/limit. offset/limit vuelve a calcular "posición N" sobre el
  // resultado filtrado completo en cada página; si una fila que ya se
  // devolvió deja de calificar (o aparece una nueva) entre una página y la
  // siguiente, las filas restantes se corren de posición y alguna puede
  // saltarse para siempre sin que nada lo note — un riesgo real acá,
  // porque esta consulta corre cada 60s sobre una tabla que cambia todo el
  // tiempo (fecha_finalizacion se actualiza en vivo). El cursor por id no
  // depende de la posición: cada página pide "lo que sigue después del
  // último id ya visto", así que un cambio en filas YA leídas no afecta a
  // las que faltan por leer.
  //
  // Requiere que `id` sea estable una vez asignado y que el orden total
  // por id no tenga ambigüedad — ya asumido en todo el backend:
  // `cumplidos.id` es la PK (= trip_number/codigo_controlt, ver nota de
  // arquitectura en inspeccionConsolidada.js), usada como clave única en
  // cada `id=eq.…` y `id=in.(…)` existente.
  //
  // ── LIMITACIÓN CONOCIDA de keyset (documentada, no resuelta aquí) ──────
  // El cursor solo avanza hacia adelante y nunca vuelve a mirar un `id`
  // que ya quedó detrás de él. Si una fila con `id` MENOR O IGUAL al
  // cursor empieza a cumplir `fecha_finalizacion gte.<corte>` DESPUÉS de
  // que el cursor ya avanzó más allá de su posición (p. ej.: la página
  // que la contenía se saltó esa fila porque en ese momento todavía no
  // calificaba, y otras filas con `id` mayor sí calificaban y movieron el
  // cursor por delante de ella), esa fila NO se recoge en esta corrida de
  // listarCandidatos(). No es un error ni una pérdida permanente: esta
  // función se llama en cada tick (ver tickEncolarManifiestos/
  // tickReconciliarManifiestos en index.js) con un cursor que arranca en
  // `null` cada vez — la fila vuelve a ser candidata, sin ningún tratamiento
  // especial, en el siguiente ciclo periódico, mientras su
  // `fecha_finalizacion` siga dentro de la ventana (`lookbackHoras`) de
  // ESE ciclo. offset/limit no evita este caso — tiene el suyo propio, ya
  // documentado arriba (filas que SÍ se saltean para siempre, no solo
  // hasta el próximo ciclo) — así que no se introduce aquí para "arreglar"
  // esto.
  const finalizados = [];
  let cursorId = null;
  for (;;) {
    const filtroCursor = cursorId !== null ? `&id=gt.${encodeURIComponent(cursorId)}` : '';
    const pagina = await sbFetch(
      `/cumplidos?fecha_finalizacion=gte.${encodeURIComponent(corteIso)}&select=id` +
      `&order=id.asc&limit=${tamanoPagina}${filtroCursor}`
    );
    // `null` = error HTTP de Supabase (ver sbFetch en index.js), nunca "0
    // filas" (eso es `[]`). Tratarlo como página vacía cortaría la
    // paginación de inmediato y haría desaparecer, en silencio, todos los
    // finalizados de páginas siguientes que sí existen — se propaga como
    // excepción en su lugar.
    if (pagina === null) {
      throw new Error(
        `listarCandidatos: Supabase devolvió error al paginar /cumplidos (finalizados) ` +
        `con cursor id>${cursorId ?? '(inicio)'} — ver log de Supabase arriba para el detalle`
      );
    }
    const filas = pagina;
    if (filas.length === 0) break;
    finalizados.push(...filas.map(r => String(r.id)).filter(Boolean));
    cursorId = filas[filas.length - 1].id;
    if (filas.length < tamanoPagina) break;
  }

  return Array.from(new Set([...activos, ...finalizados]));
}

/**
 * Para cada candidato: consolida (misma fuente que el GET individual),
 * compara el hash contra lo que ya hay en el outbox, y solo encola si es
 * nuevo o cambió — "Evitar envíos innecesarios cuando los datos no hayan
 * cambiado" (requisito explícito).
 *
 * Un manifiesto que falla al consolidar (ej. SOAP caído) NO rompe el resto —
 * se registra en errores y se continúa, igual que el resto del backend
 * (Promise.allSettled).
 */
export async function encolarCandidatos(deps) {
  const { cache, sbFetch, getTripDetail, controltSbFetch, extraerTelefono } = deps;
  const lookbackHoras = Number(deps.lookbackFinalizadosHoras) || LOOKBACK_FINALIZADOS_HORAS_DEFAULT;
  const tamanoPaginaCandidatos = Number(deps.tamanoPaginaCandidatos) || TAMANO_PAGINA_CANDIDATOS_DEFAULT;
  const tamanoLoteIn = deps.tamanoLoteIn; // undefined → cada módulo usa su propio default

  if (encolarEnCurso) return { ok: false, motivo: 'tick_en_curso' };
  encolarEnCurso = true;
  try {
    const candidatos = await listarCandidatos({
      cache, sbFetch, lookbackHoras, tamanoPagina: tamanoPaginaCandidatos,
    });
    const encolados = [];
    const sinCambios = [];
    const errores = [];

    // ── Batch (fase 1, auditoría consumo Supabase) ──────────────────────
    // Antes: hasta 4 consultas individuales por candidato (cumplidos,
    // solicitudes, empresas_cliente dentro de obtenerInspeccionConsolidada
    // + el lookup del outbox) — repetidas en cada tick de 60s, incluso para
    // candidatos sin cambios. Ahora: una consulta por LOTE (no por
    // candidato) para cada una de esas 4 tablas, vía prefetchConsolidacion()
    // + obtenerMuchosPorManifiesto(). Esto NO salta la consolidación de
    // ningún candidato — getTripDetail() (SOAP) y el cálculo de hash siguen
    // corriendo para TODOS, igual que antes; solo deja de repetir, una vez
    // por candidato, las mismas 4 consultas de solo lectura cuyo resultado
    // ya se puede traer en lote.
    const [prefetch, outboxPorManifiesto] = await Promise.all([
      prefetchConsolidacion(candidatos, { sbFetch, tamanoLote: tamanoLoteIn }),
      obtenerMuchosPorManifiesto(candidatos, { sbFetch, tamanoLote: tamanoLoteIn }),
    ]);

    for (const manifiesto of candidatos) {
      try {
        const consolidado = await obtenerInspeccionConsolidada(manifiesto, {
          cache, sbFetch, getTripDetail, controltSbFetch, extraerTelefono, prefetch,
        });
        if (!consolidado.encontrado) continue; // desapareció entre el listado y la consolidación

        const hash = calcularHashPayload(consolidado);
        const existente = outboxPorManifiesto.get(String(manifiesto)) || null;

        if (existente && existente.payload_hash === hash) {
          sinCambios.push(manifiesto);
          continue;
        }

        await encolarPendiente(manifiesto, {
          estadoViaje: consolidado.estado_viaje,
          payload: consolidado,
          payloadHash: hash,
        }, { sbFetch });
        encolados.push(manifiesto);
      } catch (err) {
        errores.push({ manifiesto, error: err.message });
      }
    }

    return { ok: true, candidatos: candidatos.length, encolados, sinCambios, errores };
  } finally {
    encolarEnCurso = false;
  }
}

/**
 * Toma lo que el outbox marca listo para enviar y hace el POST a Portal V2
 * en lotes. Portal V2 responde con un resultado por manifiesto (ver
 * contrato) — cada fila del outbox se marca confirmada o fallida según SU
 * propio resultado, nunca según el resultado global del lote.
 *
 * Si el POST en sí falla (Portal V2 no disponible, timeout, red) — todas
 * las filas del lote se marcan falladas con backoff, para reintento
 * automático en un tick posterior (ver marcarFallido). Nunca se asume
 * éxito cuando no hay confirmación explícita de Portal V2.
 */
export async function enviarPendientes(deps) {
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
    if (filas.length === 0) return { ok: true, enviados: 0, confirmados: [], fallidos: [] };

    const loteId = `lote-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await Promise.all(filas.map(f => marcarEnviado(f.manifiesto, loteId, { sbFetch })));

    const resultadoHttp = await enviarLoteManifiestos({
      lote_id: loteId,
      manifiestos: filas.map(f => f.payload),
    }, { baseUrl, servicioKey, fetchFn });

    const confirmados = [];
    const detallesConfirmacion = [];
    const fallidos = [];

    if (!resultadoHttp.ok && !resultadoHttp.resultados) {
      // Fallo total del lote (red/timeout/credenciales/Portal V2 caído) —
      // sin resultados por manifiesto: todas las filas vuelven a 'fallido'.
      for (const f of filas) {
        await marcarFallido(f.manifiesto, {
          error: resultadoHttp.error, intentosActuales: f.intentos, intentosMax,
        }, { sbFetch });
        fallidos.push({ manifiesto: f.manifiesto, error: resultadoHttp.error });
      }
      return { ok: false, enviados: filas.length, confirmados, fallidos, error: resultadoHttp.error };
    }

    // Respuesta HTTP recibida (ok o con algunos resultados parciales) —
    // cada manifiesto se resuelve según SU resultado individual.
    const resultadosPorManifiesto = new Map(
      (resultadoHttp.resultados || []).map(r => [String(r.manifiesto), r])
    );

    for (const f of filas) {
      const r = resultadosPorManifiesto.get(f.manifiesto);
      if (r && r.estado === 'ok') {
        await marcarConfirmado(f.manifiesto, {
          enlacePublico: r.enlace_publico ?? null,
          insId: r.ins_id ?? null,
        }, { sbFetch });
        confirmados.push(f.manifiesto);
        detallesConfirmacion.push({
          manifiesto: f.manifiesto,
          ins_id: r.ins_id ?? null,
          enlace_publico_generado: Boolean(r.enlace_publico_generado ?? r.enlace_publico),
          ciclo_creado: r.ciclo_creado ?? null,
          cambio_identidad: r.cambio_identidad ?? false,
        });
      } else {
        const detalle = r?.detalle || resultadoHttp.error || 'Portal V2 no confirmó este manifiesto';
        await marcarFallido(f.manifiesto, {
          error: detalle, intentosActuales: f.intentos, intentosMax,
        }, { sbFetch });
        fallidos.push({ manifiesto: f.manifiesto, error: detalle });
      }
    }

    return { ok: true, enviados: filas.length, confirmados, detallesConfirmacion, fallidos };
  } finally {
    envioEnCurso = false;
  }
}

/**
 * Reconciliación periódica (intervalo más largo que encolarCandidatos/
 * enviarPendientes — ver index.js): recupera entregas estancadas en
 * 'enviado' (el proceso se cayó a mitad de un POST) y vuelve a recorrer una
 * ventana de finalizados más amplia que la de encolarCandidatos(), por si
 * una caída del proceso hizo que algún manifiesto nunca se encolara.
 *
 * Nunca crea obligaciones de entrega duplicadas: reabrirParaReintento() solo
 * cambia el estado de una fila YA existente (misma PK=manifiesto), y
 * encolarCandidatos() ya es idempotente por diseño (upsert por manifiesto,
 * comparación de hash). La idempotencia real contra duplicar INSPECCIONES
 * la garantiza Portal V2 (encontrarOCrearCiclo + índice único de ciclo
 * activo) — esta reconciliación solo asegura que Dash reintente, no that
 * Portal V2 no duplique.
 */
export async function reconciliar(deps) {
  const {
    sbFetch,
    estancadoUmbralMs = ESTANCADO_UMBRAL_MS_DEFAULT,
    lookbackReconciliacionHoras = LOOKBACK_RECONCILIACION_HORAS_DEFAULT,
  } = deps;

  if (reconciliacionEnCurso) return { ok: false, motivo: 'tick_en_curso' };
  reconciliacionEnCurso = true;
  try {
    const estancadas = await listarEstancadas({ umbralMs: estancadoUmbralMs }, { sbFetch });
    for (const fila of estancadas) {
      await reabrirParaReintento(fila.manifiesto, { sbFetch });
    }

    const resultadoEncolado = await encolarCandidatos({
      ...deps,
      lookbackFinalizadosHoras: lookbackReconciliacionHoras,
    });

    return {
      ok: true,
      reabiertas: estancadas.map(f => f.manifiesto),
      encolado: resultadoEncolado,
    };
  } finally {
    reconciliacionEnCurso = false;
  }
}
