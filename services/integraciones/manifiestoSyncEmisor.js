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
import { obtenerInspeccionConsolidada } from './inspeccionConsolidada.js';
import { enviarLoteManifiestos } from './portalV2Client.js';
import {
  calcularHashPayload,
  obtenerPorManifiesto,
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
async function listarCandidatos({ cache, sbFetch, lookbackHoras }) {
  const activos = (cache?.viajes?.data || [])
    .map(v => String(v.trip_number))
    .filter(Boolean);

  const corteIso = new Date(Date.now() - lookbackHoras * 60 * 60 * 1000).toISOString();
  const finalizadosRows = await sbFetch(
    `/cumplidos?fecha_finalizacion=gte.${encodeURIComponent(corteIso)}&select=id`
  );
  const finalizados = (finalizadosRows || []).map(r => String(r.id)).filter(Boolean);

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

  if (encolarEnCurso) return { ok: false, motivo: 'tick_en_curso' };
  encolarEnCurso = true;
  try {
    const candidatos = await listarCandidatos({ cache, sbFetch, lookbackHoras });
    const encolados = [];
    const sinCambios = [];
    const errores = [];

    for (const manifiesto of candidatos) {
      try {
        const consolidado = await obtenerInspeccionConsolidada(manifiesto, {
          cache, sbFetch, getTripDetail, controltSbFetch, extraerTelefono,
        });
        if (!consolidado.encontrado) continue; // desapareció entre el listado y la consolidación

        const hash = calcularHashPayload(consolidado);
        const existente = await obtenerPorManifiesto(manifiesto, { sbFetch });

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
    sbFetchDetallado,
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
      const estadosCicloValidos = new Set(['ciclo_activo', 'ciclo_cerrado', 'generacion_diferida', 'viaje_finalizado']);
      const contratoCompleto = r
        && r.estado === 'ok'
        && estadosCicloValidos.has(r.estado_ciclo)
        && Object.prototype.hasOwnProperty.call(r, 'enlace_publico')
        && Object.prototype.hasOwnProperty.call(r, 'ins_id')
        && (
          r.estado_ciclo !== 'ciclo_activo'
          || (r.ins_id != null && typeof r.enlace_publico === 'string' && r.enlace_publico.length > 0)
        )
        && (
          r.estado_ciclo !== 'ciclo_cerrado'
          || r.enlace_publico === null
        )
        && (
          !['generacion_diferida', 'viaje_finalizado'].includes(r.estado_ciclo)
          || r.enlace_publico === null
        );

      if (contratoCompleto) {
        try {
          await marcarConfirmado(f.manifiesto, {
            enlacePublico: r.enlace_publico,
            insId: r.ins_id,
          }, { sbFetch, sbFetchDetallado });
          confirmados.push(f.manifiesto);
          detallesConfirmacion.push({
            manifiesto: f.manifiesto,
            estado_ciclo: r.estado_ciclo,
            ins_id: r.ins_id,
            enlace_publico_generado: Boolean(r.enlace_publico_generado),
            ciclo_creado: r.ciclo_creado ?? false,
            cambio_identidad: r.cambio_identidad ?? false,
          });
        } catch (err) {
          const detalle = `persistencia_confirmacion_fallida: ${err.message}`;
          try {
            await marcarFallido(f.manifiesto, {
              error: detalle, intentosActuales: f.intentos, intentosMax,
            }, { sbFetch });
          } catch (errorPersistencia) {
            // Permanece 'enviado'; la reconciliación existente lo recuperará.
          }
          fallidos.push({ manifiesto: f.manifiesto, error: detalle });
        }
      } else {
        const detalle = r?.estado === 'ok'
          ? 'contrato_respuesta_incompleto_o_inconsistente'
          : (r?.detalle || resultadoHttp.error || 'Portal V2 no confirmó este manifiesto');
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
