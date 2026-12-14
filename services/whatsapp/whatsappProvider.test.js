/**
 * Unit tests for whatsappProvider.js
 * Run: node --test services/whatsapp/whatsappProvider.test.js
 *
 * Corrección Fase 2 (hallazgo H-1): enviar() ahora está bloqueada de forma
 * incondicional — Portal V2 es el único emisor de WhatsApp del sistema.
 * Estos tests reemplazan a los anteriores (que probaban la llamada real a
 * Meta, ya eliminada de este archivo): ahora prueban exactamente que el
 * bloqueo es incondicional, incluso con credenciales completas y válidas.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estaConfigurado, enviar } from './whatsappProvider.js';

const VARS = ['WHATSAPP_API_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_TEMPLATE_INSPECCION', 'WHATSAPP_TEMPLATE_RENOVACION'];

function conEnv(valores, fn) {
  const anteriores = {};
  for (const k of VARS) anteriores[k] = process.env[k];
  for (const k of VARS) {
    if (valores[k] === undefined) delete process.env[k];
    else process.env[k] = valores[k];
  }
  try {
    return fn();
  } finally {
    for (const k of VARS) {
      if (anteriores[k] === undefined) delete process.env[k];
      else process.env[k] = anteriores[k];
    }
  }
}

function fetchFake() {
  const llamadas = [];
  const fn = async (url, opts) => {
    llamadas.push({ url, opts });
    return { ok: true, status: 200, text: async () => JSON.stringify({ messages: [{ id: 'wamid.123' }] }) };
  };
  fn.llamadas = llamadas;
  return fn;
}

// ── estaConfigurado: informativo, sin cambios de comportamiento ────────────

test('estaConfigurado: false cuando no hay ninguna variable — nunca inventa credenciales', async () => {
  await conEnv({}, () => {
    assert.equal(estaConfigurado(), false);
  });
});

test('estaConfigurado: true solo cuando token, phone_number_id y plantilla de inspección están presentes (ya NO implica que enviar() pueda enviar)', async () => {
  await conEnv({
    WHATSAPP_API_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: 'p', WHATSAPP_TEMPLATE_INSPECCION: 'tmpl',
  }, () => {
    assert.equal(estaConfigurado(), true);
  });
});

// ── enviar(): bloqueo incondicional (corrección Fase 2, hallazgo H-1) ──────

test('enviar: sin ninguna credencial configurada → bloqueado, nunca llama a fetch', async () => {
  await conEnv({}, async () => {
    const fetchFn = fetchFake();
    const r = await enviar({ telefono: '3001234567', enlace: 'https://x', tipoEvento: 'envio_inicial', manifiesto: 'IN1' }, { fetchFn });
    assert.equal(r.ok, false);
    assert.equal(r.bloqueado, true);
    assert.match(r.error, /EMISOR_CENTRALIZADO_EN_PORTAL_V2/);
    assert.equal(fetchFn.llamadas.length, 0);
  });
});

test('enviar: INCLUSO con WHATSAPP_API_TOKEN/WHATSAPP_PHONE_NUMBER_ID/plantillas completos y válidos → sigue bloqueado, nunca llama a fetch', async () => {
  await conEnv({
    WHATSAPP_API_TOKEN: 'token-real-valido',
    WHATSAPP_PHONE_NUMBER_ID: '1234567890',
    WHATSAPP_TEMPLATE_INSPECCION: 'tmpl-inspeccion',
    WHATSAPP_TEMPLATE_RENOVACION: 'tmpl-renovacion',
  }, async () => {
    const fetchFn = fetchFake();
    const r = await enviar({ telefono: '3001234567', enlace: 'https://portal/tri/xyz', tipoEvento: 'envio_inicial', manifiesto: 'IN1' }, { fetchFn });

    assert.equal(r.ok, false);
    assert.equal(r.bloqueado, true);
    assert.match(r.error, /EMISOR_CENTRALIZADO_EN_PORTAL_V2/);
    assert.equal(fetchFn.llamadas.length, 0, 'nunca debe intentar alcanzar graph.facebook.com');
  });
});

test('enviar: bloqueado también para tipoEvento=renovacion, con credenciales completas', async () => {
  await conEnv({
    WHATSAPP_API_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: 'p',
    WHATSAPP_TEMPLATE_INSPECCION: 'tmpl-inicial', WHATSAPP_TEMPLATE_RENOVACION: 'tmpl-renovacion',
  }, async () => {
    const fetchFn = fetchFake();
    const r = await enviar({ telefono: '3001234567', enlace: 'https://x', tipoEvento: 'renovacion', manifiesto: 'IN1' }, { fetchFn });
    assert.equal(r.ok, false);
    assert.equal(r.bloqueado, true);
    assert.equal(fetchFn.llamadas.length, 0);
  });
});

test('enviar: nunca lanza excepción, cualquiera que sea la entrada', async () => {
  await conEnv({}, async () => {
    const r = await enviar({}, {});
    assert.equal(r.ok, false);
    assert.equal(r.bloqueado, true);
  });
});
