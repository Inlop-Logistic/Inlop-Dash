/**
 * Unit tests for whatsappProvider.js
 * Run: node --test services/whatsapp/whatsappProvider.test.js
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

function fetchFake({ ok = true, status = 200, cuerpo = { messages: [{ id: 'wamid.123' }] }, lanza = null } = {}) {
  const llamadas = [];
  const fn = async (url, opts) => {
    llamadas.push({ url, opts });
    if (lanza) throw lanza;
    return { ok, status, text: async () => JSON.stringify(cuerpo) };
  };
  fn.llamadas = llamadas;
  return fn;
}

// ── estaConfigurado ──────────────────────────────────────────────────────────

test('estaConfigurado: false cuando no hay ninguna variable — nunca inventa credenciales', async () => {
  await conEnv({}, () => {
    assert.equal(estaConfigurado(), false);
  });
});

test('estaConfigurado: true solo cuando token, phone_number_id y plantilla de inspección están presentes', async () => {
  await conEnv({
    WHATSAPP_API_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: 'p', WHATSAPP_TEMPLATE_INSPECCION: 'tmpl',
  }, () => {
    assert.equal(estaConfigurado(), true);
  });
});

test('estaConfigurado: false si falta solo la plantilla', async () => {
  await conEnv({ WHATSAPP_API_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: 'p' }, () => {
    assert.equal(estaConfigurado(), false);
  });
});

// ── enviar(): sin configurar — nunca llama a fetch ──────────────────────────

test('enviar: sin credenciales → ok:false, WHATSAPP_NO_CONFIGURADO, nunca llama a fetch', async () => {
  await conEnv({}, async () => {
    const fetchFn = fetchFake();
    const r = await enviar({ telefono: '3001234567', enlace: 'https://x', tipoEvento: 'envio_inicial', manifiesto: 'IN1' }, { fetchFn });
    assert.equal(r.ok, false);
    assert.match(r.error, /WHATSAPP_NO_CONFIGURADO/);
    assert.equal(fetchFn.llamadas.length, 0);
  });
});

test('enviar: falta la plantilla de renovación específicamente → ok:false, sin llamar a fetch', async () => {
  await conEnv({
    WHATSAPP_API_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: 'p', WHATSAPP_TEMPLATE_INSPECCION: 'tmpl-inicial',
  }, async () => {
    const fetchFn = fetchFake();
    const r = await enviar({ telefono: '3001234567', enlace: 'https://x', tipoEvento: 'renovacion', manifiesto: 'IN1' }, { fetchFn });
    assert.equal(r.ok, false);
    assert.match(r.error, /WHATSAPP_NO_CONFIGURADO/);
    assert.match(r.error, /renovacion/);
    assert.equal(fetchFn.llamadas.length, 0);
  });
});

test('enviar: sin teléfono → ok:false TELEFONO_INVALIDO, nunca llama a fetch', async () => {
  await conEnv({
    WHATSAPP_API_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: 'p', WHATSAPP_TEMPLATE_INSPECCION: 'tmpl',
  }, async () => {
    const fetchFn = fetchFake();
    const r = await enviar({ telefono: '', enlace: 'https://x', tipoEvento: 'envio_inicial', manifiesto: 'IN1' }, { fetchFn });
    assert.equal(r.ok, false);
    assert.match(r.error, /TELEFONO_INVALIDO/);
    assert.equal(fetchFn.llamadas.length, 0);
  });
});

// ── enviar(): configurado — llamada real al proveedor (fetch inyectado) ────

test('enviar: configurado y exitoso → ok:true, usa la plantilla y el número correctos', async () => {
  await conEnv({
    WHATSAPP_API_TOKEN: 'token-secreto', WHATSAPP_PHONE_NUMBER_ID: '1234567890', WHATSAPP_TEMPLATE_INSPECCION: 'tmpl-inspeccion',
  }, async () => {
    const fetchFn = fetchFake({ cuerpo: { messages: [{ id: 'wamid.ABC' }] } });
    const r = await enviar({ telefono: '3001234567', enlace: 'https://portal/tri/xyz', tipoEvento: 'envio_inicial', manifiesto: 'IN1' }, { fetchFn });

    assert.equal(r.ok, true);
    assert.equal(r.proveedorMessageId, 'wamid.ABC');

    const [{ url, opts }] = fetchFn.llamadas;
    assert.equal(url, 'https://graph.facebook.com/v19.0/1234567890/messages');
    assert.equal(opts.headers['Authorization'], 'Bearer token-secreto');
    const body = JSON.parse(opts.body);
    assert.equal(body.to, '573001234567');
    assert.equal(body.template.name, 'tmpl-inspeccion');
    assert.equal(body.template.components[0].parameters[0].text, 'https://portal/tri/xyz');
  });
});

test('enviar: usa la plantilla de renovación cuando tipoEvento=renovacion', async () => {
  await conEnv({
    WHATSAPP_API_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: 'p', WHATSAPP_TEMPLATE_INSPECCION: 'tmpl-inicial',
    WHATSAPP_TEMPLATE_RENOVACION: 'tmpl-renovacion',
  }, async () => {
    const fetchFn = fetchFake();
    await enviar({ telefono: '3001234567', enlace: 'https://x', tipoEvento: 'renovacion', manifiesto: 'IN1' }, { fetchFn });
    const body = JSON.parse(fetchFn.llamadas[0].opts.body);
    assert.equal(body.template.name, 'tmpl-renovacion');
  });
});

test('enviar: el proveedor responde error (ej. plantilla no aprobada) → ok:false con el detalle', async () => {
  await conEnv({
    WHATSAPP_API_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: 'p', WHATSAPP_TEMPLATE_INSPECCION: 'tmpl',
  }, async () => {
    const fetchFn = fetchFake({ ok: false, status: 400, cuerpo: { error: { message: 'Template name does not exist' } } });
    const r = await enviar({ telefono: '3001234567', enlace: 'https://x', tipoEvento: 'envio_inicial', manifiesto: 'IN1' }, { fetchFn });
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.equal(r.error, 'Template name does not exist');
  });
});

test('enviar: proveedor inalcanzable (fetch lanza) → ok:false, nunca lanza', async () => {
  await conEnv({
    WHATSAPP_API_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: 'p', WHATSAPP_TEMPLATE_INSPECCION: 'tmpl',
  }, async () => {
    const fetchFn = fetchFake({ lanza: new Error('ECONNRESET') });
    const r = await enviar({ telefono: '3001234567', enlace: 'https://x', tipoEvento: 'envio_inicial', manifiesto: 'IN1' }, { fetchFn });
    assert.equal(r.ok, false);
    assert.match(r.error, /inalcanzable/);
  });
});
