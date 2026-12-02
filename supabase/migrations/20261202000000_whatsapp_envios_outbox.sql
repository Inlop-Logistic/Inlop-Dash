-- ─────────────────────────────────────────────────────────────────────────────
-- Migración: 20261202000000_whatsapp_envios_outbox
-- Módulo:    Integración WhatsApp + notificaciones internas de inspecciones
-- Fase:      1 — Outbox durable de envíos al conductor
-- ─────────────────────────────────────────────────────────────────────────────
--
-- Outbox pattern (mismo principio que manifiesto_sync_outbox,
-- 20261129000000): registra la OBLIGACIÓN de enviar un enlace de inspección
-- por WhatsApp, separada de memoria — un reinicio del proceso entre
-- "se decidió enviar" y "se confirmó la entrega" nunca debe perder la
-- obligación de reintentar.
--
-- Decisiones de diseño:
--   • PK = id (no el manifiesto): a diferencia de manifiesto_sync_outbox
--     (una obligación de SINCRONIZACIÓN vigente por manifiesto), aquí puede
--     haber VARIOS envíos legítimos para el mismo manifiesto a lo largo del
--     tiempo — el envío inicial y cada renovación de bloque (7 días) generan
--     un enlace DISTINTO, y cada uno merece su propio registro/trazabilidad.
--   • UNIQUE(manifiesto, enlace_hash) es la idempotencia real: encolar el
--     MISMO enlace dos veces para el mismo manifiesto nunca crea una
--     segunda obligación (ON CONFLICT DO NOTHING del lado del emisor). Como
--     cada renovación produce un enlace distinto (nuevo tri_encrypted en
--     Portal V2), nunca colisiona con el envío anterior — son filas
--     distintas por diseño, nunca duplicadas entre sí.
--   • tipo_evento distingue 'envio_inicial' de 'renovacion' solo para
--     trazabilidad/plantilla (ver whatsappProvider.js) — no participa en la
--     idempotencia, que ya la garantiza el hash del enlace.
--   • estado_entrega, intentos, proximo_intento_en: mismo vocabulario y
--     backoff exponencial que manifiesto_sync_outbox, para no introducir un
--     segundo criterio de reintentos en el mismo backend.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS whatsapp_envios_outbox (
  id                      BIGSERIAL   PRIMARY KEY,

  manifiesto              TEXT        NOT NULL,   -- trip_number (ver nota de arquitectura en inspeccionConsolidada.js)
  tipo_evento             TEXT        NOT NULL,   -- 'envio_inicial' | 'renovacion'
  bloque_numero           INTEGER,                -- conocido solo en renovaciones (respuesta de Portal V2); NULL en envío inicial

  enlace                  TEXT        NOT NULL,
  enlace_hash             TEXT        NOT NULL,   -- sha256(enlace) — ver UNIQUE abajo
  telefono                TEXT        NOT NULL,   -- 10 dígitos colombianos, ya validados por extraerTelefono()

  estado_entrega          TEXT        NOT NULL DEFAULT 'pendiente',

  intentos                INTEGER     NOT NULL DEFAULT 0,
  proximo_intento_en      TIMESTAMPTZ NOT NULL DEFAULT now(),
  ultimo_error            TEXT,

  proveedor_message_id    TEXT,       -- id devuelto por Meta Cloud API al confirmar — trazabilidad
  enviado_en              TIMESTAMPTZ,
  confirmado_en           TIMESTAMPTZ,

  creado_en               TIMESTAMPTZ NOT NULL DEFAULT now(),
  actualizado_en          TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT whatsapp_envios_outbox_manifiesto_enlace_unique UNIQUE (manifiesto, enlace_hash),

  CONSTRAINT whatsapp_envios_outbox_tipo_evento_check CHECK (
    tipo_evento IN ('envio_inicial', 'renovacion')
  ),
  CONSTRAINT whatsapp_envios_outbox_estado_entrega_check CHECK (
    estado_entrega IN ('pendiente', 'enviado', 'confirmado', 'fallido', 'fallido_permanente')
  )
);

-- Consulta principal del emisor: pendientes/fallidos cuyo backoff ya venció.
CREATE INDEX IF NOT EXISTS idx_whatsapp_envios_outbox_cola
  ON whatsapp_envios_outbox (proximo_intento_en)
  WHERE estado_entrega IN ('pendiente', 'fallido');

-- Trazabilidad por manifiesto (historial de todos los envíos de un viaje).
CREATE INDEX IF NOT EXISTS idx_whatsapp_envios_outbox_manifiesto
  ON whatsapp_envios_outbox (manifiesto, creado_en DESC);

-- Reconciliación: entregas estancadas en 'enviado'.
CREATE INDEX IF NOT EXISTS idx_whatsapp_envios_outbox_estado
  ON whatsapp_envios_outbox (estado_entrega, actualizado_en);

COMMENT ON TABLE whatsapp_envios_outbox IS
  'Outbox durable de envíos de WhatsApp al conductor (enlace de inspección) — '
  'envío inicial y cada renovación de bloque por vigencia de 7 días. '
  'Ver services/whatsapp/whatsappProvider.js y services/integraciones/whatsappEnvioEmisor.js.';

COMMENT ON COLUMN whatsapp_envios_outbox.enlace_hash IS
  'sha256(enlace). Junto con manifiesto es la clave de idempotencia real (UNIQUE) — nunca se encola el mismo enlace dos veces.';

COMMENT ON COLUMN whatsapp_envios_outbox.estado_entrega IS
  'pendiente | enviado | confirmado | fallido | fallido_permanente — mismo vocabulario que manifiesto_sync_outbox.';
