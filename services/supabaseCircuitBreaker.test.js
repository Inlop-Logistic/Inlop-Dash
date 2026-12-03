import test from 'node:test';
import assert from 'node:assert/strict';
import { createSupabaseCircuitBreaker } from './supabaseCircuitBreaker.js';

test('un HTTP 402 abre el circuito y bloquea solicitudes durante el cooldown', () => {
  let now = 1_000;
  const breaker = createSupabaseCircuitBreaker({ cooldownMs: 60_000, now: () => now });

  assert.equal(breaker.tryAcquire(), true);
  breaker.recordPaymentRequired();

  assert.equal(breaker.isOpen(), true);
  assert.equal(breaker.tryAcquire(), false);
  assert.equal(breaker.getStatus().remainingMs, 60_000);

  now += 60_001;
  assert.equal(breaker.isOpen(), false);
  assert.equal(breaker.tryAcquire(), true);
});

test('half-open permite una sola prueba concurrente', () => {
  let now = 0;
  const breaker = createSupabaseCircuitBreaker({ cooldownMs: 100, now: () => now });

  breaker.recordPaymentRequired();
  now = 101;

  assert.equal(breaker.tryAcquire(), true);
  assert.equal(breaker.getStatus().state, 'half-open');
  assert.equal(breaker.tryAcquire(), false);
});

test('una respuesta saludable cierra el circuito y reinicia el backoff', () => {
  let now = 0;
  const breaker = createSupabaseCircuitBreaker({ cooldownMs: 100, now: () => now });

  breaker.recordPaymentRequired();
  now = 101;
  assert.equal(breaker.tryAcquire(), true);
  breaker.recordHealthyResponse();

  assert.deepEqual(breaker.getStatus(), {
    state: 'closed',
    openedUntil: 0,
    consecutiveFailures: 0,
    probeInFlight: false,
    remainingMs: 0,
  });
  assert.equal(breaker.tryAcquire(), true);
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
  assert.equal(breaker.tryAcquire(), true);
  breaker.recordPaymentRequired();
  assert.equal(breaker.getStatus().remainingMs, 200);

  now += 201;
  assert.equal(breaker.tryAcquire(), true);
  breaker.recordPaymentRequired();
  assert.equal(breaker.getStatus().remainingMs, 250);
});

test('un error de red durante la prueba vuelve a abrir el circuito', () => {
  let now = 0;
  const breaker = createSupabaseCircuitBreaker({ cooldownMs: 100, now: () => now });

  breaker.recordPaymentRequired();
  now = 101;
  assert.equal(breaker.tryAcquire(), true);
  breaker.recordRequestError();

  assert.equal(breaker.getStatus().state, 'open');
  assert.equal(breaker.tryAcquire(), false);
});

test('una respuesta 2xx antigua no cierra el circuito después de un 402', () => {
  let now = 0;
  const breaker = createSupabaseCircuitBreaker({ cooldownMs: 100, now: () => now });

  // Una solicitud comienza con el circuito cerrado; otra devuelve 402 primero.
  assert.equal(breaker.tryAcquire(), true);
  breaker.recordPaymentRequired();

  // La respuesta 2xx de la solicitud antigua llega después del 402.
  breaker.recordHealthyResponse();

  assert.equal(breaker.getStatus().state, 'open');
  assert.equal(breaker.tryAcquire(), false);
});
