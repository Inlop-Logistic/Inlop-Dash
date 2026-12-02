-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: 20261202000001_manifiesto_sync_outbox_enlace
-- Módulo:    Integración WhatsApp + notificaciones internas de inspecciones
-- Fase:      1 — Capturar enlace_publico/ins_id ya devueltos por Portal V2
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Portal V2 YA devuelve `enlace_publico` e `ins_id` por manifiesto dentro de
-- `resultados[]` en la respuesta de POST /api/integraciones/manifiestos (ver
-- IntegracionesController@procesarUnManifiesto) — contrato de sincronización
-- SIN CAMBIOS, no se agrega ni se renombra ningún campo en esa respuesta.
-- Hasta ahora manifiestoSyncEmisor.js leía esos dos campos solo para
-- construir `detallesConfirmacion` en memoria (se perdía al terminar el
-- tick); esta migración les da un lugar durable para que
-- whatsappEnvioEmisor.js pueda encontrar, para cada manifiesto activo, el
-- enlace que debe enviarse por WhatsApp sin inventar una segunda llamada a
-- Portal V2 ni duplicar el contrato ya validado.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE manifiesto_sync_outbox
  ADD COLUMN IF NOT EXISTS enlace_publico TEXT,
  ADD COLUMN IF NOT EXISTS ins_id BIGINT;

COMMENT ON COLUMN manifiesto_sync_outbox.enlace_publico IS
  'enlace_publico devuelto por Portal V2 al confirmar este manifiesto (solo cuando estado_viaje=activo). Fuente para whatsappEnvioEmisor.js.';

COMMENT ON COLUMN manifiesto_sync_outbox.ins_id IS
  'ins_id devuelto por Portal V2 al confirmar este manifiesto — mismo valor que manifiesto_sync.ins_id en Portal, duplicado aquí para no depender de una segunda consulta.';
