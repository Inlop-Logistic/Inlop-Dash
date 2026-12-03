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

  function open(reason) {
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

  return {
    tryAcquire() {
      if (state === 'closed') return true;
      if (state === 'open') {
        if (now() < openedUntil) return false;
        state = 'half-open';
        probeInFlight = true;
        return true;
      }
      // En half-open solo una llamada de prueba puede estar en vuelo.
      return false;
    },

    recordPaymentRequired() {
      open('http_402');
    },

    recordHealthyResponse() {
      // Una respuesta 2xx que ya estaba en vuelo antes del 402 no puede cerrar
      // el circuito. Solo una prueba half-open posterior al cooldown lo cierra.
      if (state !== 'half-open' || !probeInFlight) return;
      state = 'closed';
      openedUntil = 0;
      consecutiveFailures = 0;
      probeInFlight = false;
    },

    recordRequestError() {
      // Si la prueba half-open falla a nivel de red, vuelve a abrir el circuito.
      if (state === 'half-open' && probeInFlight) open('probe_network_error');
    },

    isOpen() {
      return state === 'open' && now() < openedUntil;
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
