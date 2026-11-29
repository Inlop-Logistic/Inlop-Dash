-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: 20261129000000_manifiesto_sync_outbox
-- Módulo:    Sincronización Dash → Portal V2 (inspecciones)
-- Fase:      1 — Infraestructura de entrega durable
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Outbox pattern: registra la OBLIGACIÓN de entregar cada manifiesto a
-- Portal V2, por separado de cache.viajes.data (memoria, se pierde al
-- reiniciar el proceso) y de cumplidos (no tiene columnas de estado de
-- entrega ni pertenece a este módulo). Sin esta tabla, un reinicio del
-- backend entre "se generó el consolidado" y "se confirmó la entrega"
-- perdería la obligación de reintentar — exactamente lo que pide la tarea
-- ("No depender únicamente de memoria").
--
-- Decisiones de diseño (mismo patrón que controlt_viajes/20260801000000):
--   • PK = manifiesto (= trip_number, ver nota de arquitectura en
--     inspeccionConsolidada.js — NUNCA cumplidos.manifiesto/number_order).
--     Un manifiesto tiene como máximo una obligación de entrega vigente.
--   • payload_hash permite detectar "sin cambios" sin comparar JSON
--     completo ni reenviar cuando nada cambió (requisito explícito:
--     "Evitar envíos innecesarios cuando los datos no hayan cambiado").
--   • estado_entrega es la máquina de estados completa del ciclo de vida:
--       pendiente           → encolado, nunca enviado o reencolado tras un cambio
--       enviado             → en vuelo (ventana corta; ver nota abajo)
--       confirmado          → Portal V2 respondió "ok" para este manifiesto
--       fallido             → Portal V2 respondió error, o la entrega no pudo
--                             completarse (red/timeout) — candidato a reintento
--       fallido_permanente  → superó intentos_max (ver service); requiere
--                             intervención manual, deja de reintentarse solo
--   • "enviado" es transitorio en este diseño: el emisor es síncrono (POST
--     y espera la respuesta en la misma llamada), así que una fila pasa de
--     pendiente/fallido directo a confirmado/fallido dentro de la misma
--     función — nunca debería observarse en "enviado" salvo que el proceso
--     se cayera a mitad del POST (ver reconciliación: una fila "enviado"
--     con actualizado_en viejo se trata como fallida y se reintenta).
--   • intentos + proximo_intento_en implementan backoff exponencial — leídos
--     y escritos por services/integraciones/manifiestoSyncEmisor.js, nunca
--     calculados en SQL.
--   • Sin FK a cumplidos/controlt_viajes — mismo desacoplamiento por diseño
--     que el resto de los módulos de integración (Adapter Pattern).
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS manifiesto_sync_outbox (
  manifiesto              TEXT        NOT NULL,

  estado_viaje            TEXT        NOT NULL,   -- 'activo' | 'finalizado' (espejo de obtenerInspeccionConsolidada)

  -- Último objeto consolidado conocido (obtenerInspeccionConsolidada) y su
  -- huella — comparar huellas evita reenviar cuando nada cambió.
  payload                 JSONB       NOT NULL,
  payload_hash            TEXT        NOT NULL,

  estado_entrega          TEXT        NOT NULL DEFAULT 'pendiente',

  intentos                INTEGER     NOT NULL DEFAULT 0,
  proximo_intento_en      TIMESTAMPTZ NOT NULL DEFAULT now(),
  ultimo_error            TEXT,

  lote_id                 TEXT,       -- id del último lote HTTP en el que se incluyó
  enviado_en              TIMESTAMPTZ,
  confirmado_en           TIMESTAMPTZ,

  creado_en               TIMESTAMPTZ NOT NULL DEFAULT now(),
  actualizado_en          TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT manifiesto_sync_outbox_pkey PRIMARY KEY (manifiesto),

  CONSTRAINT manifiesto_sync_outbox_estado_viaje_check CHECK (
    estado_viaje IN ('activo', 'finalizado')
  ),
  CONSTRAINT manifiesto_sync_outbox_estado_entrega_check CHECK (
    estado_entrega IN ('pendiente', 'enviado', 'confirmado', 'fallido', 'fallido_permanente')
  )
);

-- Consulta principal del emisor: pendientes/fallidos cuyo backoff ya venció.
CREATE INDEX IF NOT EXISTS idx_manifiesto_sync_outbox_cola
  ON manifiesto_sync_outbox (proximo_intento_en)
  WHERE estado_entrega IN ('pendiente', 'fallido');

-- Consulta de reconciliación: detectar entregas estancadas (ver docblock de
-- manifiestoSyncEmisor.js) y permanentemente fallidas para visibilidad manual.
CREATE INDEX IF NOT EXISTS idx_manifiesto_sync_outbox_estado
  ON manifiesto_sync_outbox (estado_entrega, actualizado_en);

COMMENT ON TABLE manifiesto_sync_outbox IS
  'Outbox durable de la sincronización Dash → Portal V2 (inspecciones). '
  'PK = manifiesto (trip_number). No depende de memoria: sobrevive reinicios '
  'del proceso. Ver services/integraciones/manifiestoSyncEmisor.js.';

COMMENT ON COLUMN manifiesto_sync_outbox.manifiesto IS
  'trip_number/codigo_controlt — NUNCA cumplidos.manifiesto/number_order (ver nota de arquitectura en inspeccionConsolidada.js).';

COMMENT ON COLUMN manifiesto_sync_outbox.payload_hash IS
  'sha256 del payload consolidado normalizado. Evita reenvíos cuando el contenido no cambió.';

COMMENT ON COLUMN manifiesto_sync_outbox.estado_entrega IS
  'pendiente | enviado | confirmado | fallido | fallido_permanente — ver docblock de la migración.';
