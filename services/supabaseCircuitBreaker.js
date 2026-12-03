/**
 * Circuit breaker compartido para las llamadas REST de Supabase.
 *
 * Un HTTP 402 suele indicar límite de uso/facturación. Reintentar cada minuto
 * desde cada scheduler convierte el incidente en una tormenta de solicitudes.
 * Tras un 402 se bloquean llamadas durante un cooldown exponencial y, al vencer,
 * solo se permite una prueba half-open.
 */
export function createSupabaseCircuitBreaker({
  cooldownMs = 15 * 60 * 1000,
  maxCooldownMs = 60 * 60 * 1000,
  now = () => Date.now(),
  onOpen = () => {},
} = {}) {
  let state = 'closed';
  let openedUntil = 0;
  let consecutiveFailures = 0;
  let probeInFlight = false;
  let generation = 0;

  function open(reason) {
    generation += 1;
    consecutiveFailures += 1;
    const delay = Math.min(
      cooldownMs * (2 ** (consecutiveFailures - 1)),
      maxCooldownMs,
    );
    state = 'open';
    openedUntil = now() + delay;
    probeInFlight = false;
    onOpen({ reason, delayMs: delay, openedUntil, consecutiveFailures });
  }

  function tryAcquireProbe() {
    if (state !== 'open' || now() < openedUntil) return null;
    state = 'half-open';
    probeInFlight = true;
    return { generation, probe: true };
  }

  function tryAcquireNormal() {
    if (state !== 'closed') return null;
    return { generation, probe: false };
  }

  return {
    tryAcquireNormal,
    tryAcquireProbe,
    // Compatibilidad de tests y consumidores internos anteriores.
    tryAcquire() {
      if (state === 'closed') return { generation, probe: false };
      if (state === 'open') return tryAcquireProbe();
      // En half-open solo una llamada de prueba puede estar en vuelo.
      return null;
    },

    recordPaymentRequired() {
      open('http_402');
    },

    recordHealthyResponse(permit) {
      // Solo la prueba half-open de la generación vigente puede cerrar el
      // circuito. Respuestas 2xx antiguas o de llamadas normales no lo cierran.
      if (!permit || permit.generation !== generation || !permit.probe) return;
      if (state !== 'half-open' || !probeInFlight) return;
      state = 'closed';
      openedUntil = 0;
      consecutiveFailures = 0;
      probeInFlight = false;
    },

    recordRequestError(permit) {
      // Solo un fallo de la prueba half-open vigente vuelve a abrir el circuito.
      if (!permit || permit.generation !== generation || !permit.probe) return;
      if (state === 'half-open' && probeInFlight) open('probe_network_error');
    },

    isOpen() {
      return state === 'open' && now() < openedUntil;
    },

    isUnavailable() {
      // Durante el cooldown se pausan los schedulers. Al vencer, uno puede
      // iniciar la prueba half-open; desde que la prueba comienza, los demás
      // schedulers vuelven a quedar pausados hasta recibir una respuesta.
      return (state === 'open' && now() < openedUntil) || state === 'half-open';
    },

    getStatus() {
      return {
        state,
        openedUntil,
        consecutiveFailures,
        probeInFlight,
        remainingMs: state === 'open' ? Math.max(0, openedUntil - now()) : 0,
      };
    },
  };
}
