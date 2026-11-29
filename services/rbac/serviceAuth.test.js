/**
 * Unit tests for services/rbac/serviceAuth.js
 * Run: node --test services/rbac/serviceAuth.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validarCredencialesServicio, requireErpOrServicio } from './serviceAuth.js';

const ENV_VAR = 'PORTAL_V2_SERVICE_KEY';
const SECRETO_VALIDO = 'secreto-de-prueba-portal-v2';

function conSecretoConfigurado(fn) {
  const anterior = process.env[ENV_VAR];
  process.env[ENV_VAR] = SECRETO_VALIDO;
  try {
    return fn();
  } finally {
    if (anterior === undefined) delete process.env[ENV_VAR];
    else process.env[ENV_VAR] = anterior;
  }
}

function sinSecretoConfigurado(fn) {
  const anterior = process.env[ENV_VAR];
  delete process.env[ENV_VAR];
  try {
    return fn();
  } finally {
    if (anterior !== undefined) process.env[ENV_VAR] = anterior;
  }
}

function mockRes() {
  const res = {
    statusCode: null,
    body: null,
    status(code) { res.statusCode = code; return res; },
    json(body) { res.body = body; return res; },
  };
  return res;
}

// ── validarCredencialesServicio ─────────────────────────────────────────────

test('validarCredencialesServicio: sin ningún header de servicio → presente:false (no es este mecanismo)', () => {
  const req = { headers: {} };
  assert.deepEqual(validarCredencialesServicio(req), { presente: false });
});

test('validarCredencialesServicio: X-Service-Id desconocido → 401, nunca revela qué servicios existen', () => {
  const req = { headers: { 'x-service-id': 'servicio-fantasma', 'x-service-key': 'cualquier-cosa' } };
  const r = validarCredencialesServicio(req);
  assert.equal(r.presente, true);
  assert.equal(r.ok, false);
  assert.equal(r.status, 401);
});

test('validarCredencialesServicio: servicio conocido pero env var del secreto no configurada → 503 fail-closed', () => {
  sinSecretoConfigurado(() => {
    const req = { headers: { 'x-service-id': 'portal-v2', 'x-service-key': 'lo-que-sea' } };
    const r = validarCredencialesServicio(req);
    assert.equal(r.presente, true);
    assert.equal(r.ok, false);
    assert.equal(r.status, 503);
  });
});

test('validarCredencialesServicio: clave incorrecta → 401', () => {
  conSecretoConfigurado(() => {
    const req = { headers: { 'x-service-id': 'portal-v2', 'x-service-key': 'clave-incorrecta' } };
    const r = validarCredencialesServicio(req);
    assert.equal(r.presente, true);
    assert.equal(r.ok, false);
    assert.equal(r.status, 401);
  });
});

test('validarCredencialesServicio: X-Service-Id presente sin X-Service-Key → 401 (no cae silenciosamente a otro camino)', () => {
  conSecretoConfigurado(() => {
    const req = { headers: { 'x-service-id': 'portal-v2' } };
    const r = validarCredencialesServicio(req);
    assert.equal(r.presente, true);
    assert.equal(r.ok, false);
    assert.equal(r.status, 401);
  });
});

test('validarCredencialesServicio: credenciales correctas → ok:true con servicioId y permisos del registro', () => {
  conSecretoConfigurado(() => {
    const req = { headers: { 'x-service-id': 'portal-v2', 'x-service-key': SECRETO_VALIDO } };
    const r = validarCredencialesServicio(req);
    assert.equal(r.presente, true);
    assert.equal(r.ok, true);
    assert.equal(r.servicioId, 'portal-v2');
    assert.ok(r.permisos.has('integraciones:inspecciones:consultar'));
  });
});

// ── requireErpOrServicio (combinador) ───────────────────────────────────────

function erpAuthFake({ comoSeLlamo }) {
  return (req, res, next) => { comoSeLlamo.push('requireErpAuth'); next(); };
}

function requirePermisoFakeFactory({ concede, comoSeLlamo }) {
  return (permiso, deps) => (req, res, next) => {
    comoSeLlamo.push(`requirePermiso:${permiso}`);
    if (concede) return next();
    return res.status(403).json({ error: 'Permiso insuficiente', permiso });
  };
}

test('requireErpOrServicio: credenciales de servicio válidas + permiso correcto → next(), sin tocar el camino ERP', async () => {
  await conSecretoConfigurado(async () => {
    const llamadas = [];
    const middleware = requireErpOrServicio({
      permisoServicio: 'integraciones:inspecciones:consultar',
      permisoHumano: 'viajes:listar',
      requireErpAuth: erpAuthFake({ comoSeLlamo: llamadas }),
      requirePermiso: requirePermisoFakeFactory({ concede: true, comoSeLlamo: llamadas }),
      deps: { sbFetch: async () => [] },
    });

    const req = { headers: { 'x-service-id': 'portal-v2', 'x-service-key': SECRETO_VALIDO } };
    const res = mockRes();
    let nextLlamado = false;
    await middleware(req, res, () => { nextLlamado = true; });

    assert.equal(nextLlamado, true);
    assert.equal(res.statusCode, null);
    assert.equal(req.servicioId, 'portal-v2');
    assert.equal(req.erpUserId, null);
    assert.deepEqual(llamadas, [], 'el camino de servicio no debe invocar requireErpAuth/requirePermiso humano');
  });
});

test('requireErpOrServicio: credenciales de servicio inválidas → 401, nunca cae al camino ERP (no hay ambigüedad)', async () => {
  await conSecretoConfigurado(async () => {
    const llamadas = [];
    const middleware = requireErpOrServicio({
      permisoServicio: 'integraciones:inspecciones:consultar',
      permisoHumano: 'viajes:listar',
      requireErpAuth: erpAuthFake({ comoSeLlamo: llamadas }),
      requirePermiso: requirePermisoFakeFactory({ concede: true, comoSeLlamo: llamadas }),
      deps: { sbFetch: async () => [] },
    });

    const req = { headers: { 'x-service-id': 'portal-v2', 'x-service-key': 'clave-mala' } };
    const res = mockRes();
    let nextLlamado = false;
    await middleware(req, res, () => { nextLlamado = true; });

    assert.equal(nextLlamado, false);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(llamadas, [], 'credenciales de servicio presentes pero inválidas no deben probar el camino ERP');
  });
});

test('requireErpOrServicio: servicio válido pero sin el permiso pedido → 403, nunca cae al camino ERP', async () => {
  await conSecretoConfigurado(async () => {
    // Un servicio real que SÍ existe en el registro pero al que se le pide
    // un permiso que no tiene — simulado pidiendo un permiso distinto al
    // único que portal-v2 tiene concedido.
    const llamadas = [];
    const middleware = requireErpOrServicio({
      permisoServicio: 'otro-permiso-que-portal-v2-no-tiene',
      permisoHumano: 'viajes:listar',
      requireErpAuth: erpAuthFake({ comoSeLlamo: llamadas }),
      requirePermiso: requirePermisoFakeFactory({ concede: true, comoSeLlamo: llamadas }),
      deps: { sbFetch: async () => [] },
    });

    const req = { headers: { 'x-service-id': 'portal-v2', 'x-service-key': SECRETO_VALIDO } };
    const res = mockRes();
    let nextLlamado = false;
    await middleware(req, res, () => { nextLlamado = true; });

    assert.equal(nextLlamado, false);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(llamadas, []);
  });
});

test('requireErpOrServicio: sin credenciales de servicio → delega íntegro al camino ERP existente (autorizado)', async () => {
  const llamadas = [];
  const middleware = requireErpOrServicio({
    permisoServicio: 'integraciones:inspecciones:consultar',
    permisoHumano: 'viajes:listar',
    requireErpAuth: erpAuthFake({ comoSeLlamo: llamadas }),
    requirePermiso: requirePermisoFakeFactory({ concede: true, comoSeLlamo: llamadas }),
    deps: { sbFetch: async () => [] },
  });

  const req = { headers: {} };
  const res = mockRes();
  let nextLlamado = false;
  await middleware(req, res, () => { nextLlamado = true; });

  assert.equal(nextLlamado, true);
  assert.deepEqual(llamadas, ['requireErpAuth', 'requirePermiso:viajes:listar']);
});

test('requireErpOrServicio: sin credenciales de servicio + camino ERP deniega → 403, igual que hoy', async () => {
  const llamadas = [];
  const middleware = requireErpOrServicio({
    permisoServicio: 'integraciones:inspecciones:consultar',
    permisoHumano: 'viajes:listar',
    requireErpAuth: erpAuthFake({ comoSeLlamo: llamadas }),
    requirePermiso: requirePermisoFakeFactory({ concede: false, comoSeLlamo: llamadas }),
    deps: { sbFetch: async () => [] },
  });

  const req = { headers: {} };
  const res = mockRes();
  let nextLlamado = false;
  await middleware(req, res, () => { nextLlamado = true; });

  assert.equal(nextLlamado, false);
  assert.equal(res.statusCode, 403);
});
