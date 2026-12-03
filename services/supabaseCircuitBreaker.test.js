import test from 'node:test';
import assert from 'node:assert/strict';
import { createSupabaseCircuitBreaker } from './supabaseCircuitBreaker.js';

test('las solicitudes normales reciben permisos que no pueden cerrar un circuito abierto', () => {
  const breaker = createSupabaseCircuitBreaker();
  const permit = breaker.tryAcquire();

  assert.deepEqual(permit, { generation: 0, probe: false });
  breaker.recordPaymentRequired();
  breaker.recordHealthyResponse(permit);

  assert.equal(breaker.getStatus().state, 'open');
});

test('HTTP 402 abre el circuito y bloquea llamadas durante el cooldown', () => {
  let now = 1_000;
  const breaker = createSupabaseCircuitBreaker({ cooldownMs: 60_000, now: () => now });

  const permit = breaker.tryAcquire();
  assert.ok(permit);
  breaker.recordPaymentRequired(permit);

  assert.equal(breaker.isOpen(), true);
  assert.equal(breaker.isUnavailable(), true);
  assert.equal(breaker.tryAcquire(), null);
  assert.equal(breaker.getStatus().remainingMs, 60_000);
});

test('al vencer el cooldown un solo scheduler puede ejecutar la prueba half-open', () => {
  let now = 0;
  const breaker = createSupabaseCircuitBreaker({ cooldownMs: 100, now: () => now });

  breaker.recordPaymentRequired();
  now = 101;

  assert.equal(breaker.isOpen(), false);
  assert.equal(breaker.isUnavailable(), false);
  const probe = breaker.tryAcquire();
  assert.deepEqual(probe, { generation: 1, probe: true });
  assert.equal(breaker.isUnavailable(), true);
  assert.equal(breaker.tryAcquire(), null);
});

test('una prueba saludable cierra el circuito y reinicia el backoff', () => {
  let now = 0;
  const breaker = createSupabaseCircuitBreaker({ cooldownMs: 100, now: () => now });

  breaker.recordPaymentRequired();
  now = 101;
  const probe = breaker.tryAcquire();
  breaker.recordHealthyResponse(probe);

  assert.deepEqual(breaker.getStatus(), {
    state: 'closed',
    openedUntil: 0,
    consecutiveFailures: 0,
    probeInFlight: false,
    remainingMs: 0,
  });
  assert.equal(breaker.isUnavailable(), false);
  assert.ok(breaker.tryAcquire());
});

test('un nuevo 402 aplica backoff exponencial con límite máximo', () => {
  let now = 0;
  const breaker = createSupabaseCircuitBreaker({
    cooldownMs: 100,
    maxCooldownMs: 250,
    now: () => now,
  });

  breaker.recordPaymentRequired();
  assert.equal(breaker.getStatus().remainingMs, 100);

  now += 101;
  const firstProbe = breaker.tryAcquire();
  breaker.recordPaymentRequired(firstProbe);
  assert.equal(breaker.getStatus().remainingMs, 200);

  now += 201;
  const secondProbe = breaker.tryAcquire();
  breaker.recordPaymentRequired(secondProbe);
  assert.equal(breaker.getStatus().remainingMs, 250);
});

test('un error de red durante la prueba vuelve a abrir el circuito', () => {
  let now = 0;
  const breaker = createSupabaseCircuitBreaker({ cooldownMs: 100, now: () => now });

  breaker.recordPaymentRequired();
  now = 101;
  const probe = breaker.tryAcquire();
  breaker.recordRequestError(probe);

  assert.equal(breaker.getStatus().state, 'open');
  assert.equal(breaker.isUnavailable(), true);
  assert.equal(breaker.tryAcquire(), null);
});

test('una respuesta 2xx antigua no cierra el circuito después de un 402', () => {
  const breaker = createSupabaseCircuitBreaker();
  const oldPermit = breaker.tryAcquire();

  breaker.recordPaymentRequired(oldPermit);
  breaker.recordHealthyResponse(oldPermit);

  assert.equal(breaker.getStatus().state, 'open');
  assert.equal(breaker.tryAcquire(), null);
});

test('un permiso half-open obsoleto no puede cerrar una generación posterior', () => {
  let now = 0;
  const breaker = createSupabaseCircuitBreaker({ cooldownMs: 100, now: () => now });

  breaker.recordPaymentRequired();
  now = 101;
  const staleProbe = breaker.tryAcquire();
  breaker.recordPaymentRequired(staleProbe);
  now += 201;
  const currentProbe = breaker.tryAcquire();

  breaker.recordHealthyResponse(staleProbe);
  assert.equal(breaker.getStatus().state, 'half-open');

  breaker.recordHealthyResponse(currentProbe);
  assert.equal(breaker.getStatus().state, 'closed');
});

test('una llamada normal sigue bloqueada al vencer el cooldown; solo la prueba puede recuperar', () => {
  let now = 0;
  const breaker = createSupabaseCircuitBreaker({ cooldownMs: 100, now: () => now });
  breaker.recordPaymentRequired();
  now = 101;

  assert.equal(breaker.tryAcquireNormal(), null);
  const probe = breaker.tryAcquireProbe();
  assert.equal(probe?.probe, true);
  assert.equal(breaker.tryAcquireNormal(), null);

  breaker.recordHealthyResponse(probe);
  assert.ok(breaker.tryAcquireNormal());
});

test('no se permite una prueba antes de vencer el cooldown ni si ya está half-open', () => {
  let now = 0;
  const breaker = createSupabaseCircuitBreaker({ cooldownMs: 100, now: () => now });
  breaker.recordPaymentRequired();
  assert.equal(breaker.tryAcquireProbe(), null);
  now = 101;
  assert.ok(breaker.tryAcquireProbe());
  assert.equal(breaker.tryAcquireProbe(), null);
});
