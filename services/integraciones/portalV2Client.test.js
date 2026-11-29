/**
 * Unit tests for portalV2Client.js
 * Run: node --test services/integraciones/portalV2Client.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enviarLoteManifiestos } from './portalV2Client.js';

function fetchFake({ status = 200, cuerpo = { resultados: [] }, lanza = null } = {}) {
  const llamadas = [];
  const fn = async (url, opts) => {
    llamadas.push({ url, opts });
    if (lanza) throw lanza;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(cuerpo),
    };
  };
  fn.llamadas = llamadas;
  return fn;
}

test('enviarLoteManifiestos: envía X-Service-Id/X-Service-Key propios de Dash, nunca PORTAL_V2_SERVICE_KEY', async () => {
  const fetchFn = fetchFake({ cuerpo: { resultados: [{ manifiesto: 'A', estado: 'ok' }] } });
  const r = await enviarLoteManifiestos(
    { lote_id: 'lote-1', manifiestos: [{ trip_number: 'A' }] },
    { baseUrl: 'https://portal.example', servicioKey: 'secreto-dash', fetchFn }
  );

  assert.equal(r.ok, true);
  assert.deepEqual(r.resultados, [{ manifiesto: 'A', estado: 'ok' }]);

  const [{ url, opts }] = fetchFn.llamadas;
  assert.equal(url, 'https://portal.example/api/integraciones/manifiestos');
  assert.equal(opts.headers['X-Service-Id'], 'inlop-dash');
  assert.equal(opts.headers['X-Service-Key'], 'secreto-dash');
  assert.equal(opts.method, 'POST');
});

test('enviarLoteManifiestos: baseUrl no configurada → ok:false, nunca llama a fetch', async () => {
  const fetchFn = fetchFake();
  const r = await enviarLoteManifiestos({ lote_id: 'l', manifiestos: [] }, { baseUrl: '', servicioKey: 'x', fetchFn });
  assert.equal(r.ok, false);
  assert.match(r.error, /PORTAL_V2_BASE_URL/);
  assert.equal(fetchFn.llamadas.length, 0);
});

test('enviarLoteManifiestos: servicioKey no configurada → ok:false, nunca llama a fetch', async () => {
  const fetchFn = fetchFake();
  const r = await enviarLoteManifiestos({ lote_id: 'l', manifiestos: [] }, { baseUrl: 'https://x', servicioKey: '', fetchFn });
  assert.equal(r.ok, false);
  assert.match(r.error, /DASH_SERVICE_KEY/);
  assert.equal(fetchFn.llamadas.length, 0);
});

test('enviarLoteManifiestos: Portal V2 no disponible (fetch lanza) → ok:false, error descriptivo, nunca lanza', async () => {
  const fetchFn = fetchFake({ lanza: new Error('ECONNREFUSED') });
  const r = await enviarLoteManifiestos(
    { lote_id: 'l', manifiestos: [] },
    { baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn }
  );
  assert.equal(r.ok, false);
  assert.match(r.error, /inalcanzable/);
});

test('enviarLoteManifiestos: 401 (credenciales inválidas) → ok:false, con status', async () => {
  const fetchFn = fetchFake({ status: 401, cuerpo: { error: 'Credenciales de servicio inválidas' } });
  const r = await enviarLoteManifiestos(
    { lote_id: 'l', manifiestos: [] },
    { baseUrl: 'https://portal.example', servicioKey: 'secreto-malo', fetchFn }
  );
  assert.equal(r.ok, false);
  assert.equal(r.status, 401);
  assert.equal(r.error, 'Credenciales de servicio inválidas');
});

test('enviarLoteManifiestos: 207/200 con resultados parciales (algunos ok, algunos error) se propagan tal cual', async () => {
  const fetchFn = fetchFake({
    status: 200,
    cuerpo: { resultados: [
      { manifiesto: 'A', estado: 'ok' },
      { manifiesto: 'B', estado: 'error', detalle: 'ins_documento_conductor inválido' },
    ] },
  });
  const r = await enviarLoteManifiestos(
    { lote_id: 'l', manifiestos: [{ trip_number: 'A' }, { trip_number: 'B' }] },
    { baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn }
  );
  assert.equal(r.ok, true);
  assert.equal(r.resultados.length, 2);
  assert.equal(r.resultados[1].estado, 'error');
});
