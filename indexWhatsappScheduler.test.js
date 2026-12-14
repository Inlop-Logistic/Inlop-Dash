/**
 * indexWhatsappScheduler.test.js
 * Run: node --test indexWhatsappScheduler.test.js
 *
 * Limpieza final de la corrección Fase 2 (hallazgo H-1,
 * AUDITORIA_FASE_2_WHATSAPP.md): tickEncolarEnviosWhatsapp,
 * tickEnviarWhatsapp y tickReconciliarWhatsapp se retiraron por completo
 * del scheduler de index.js; tickProcesarRenovacionesWhatsapp se conserva
 * activo, igual que los tres ticks de sincronización de manifiestos.
 *
 * index.js arranca un servidor Express real (ControlT, Supabase, GPS,
 * reportes...) al importarse — no es seguro ni correcto importarlo en un
 * test unitario. Estas pruebas son deliberadamente ESTÁTICAS: verifican
 * directamente el código fuente (import, definición de función y llamada
 * de scheduling) en vez de ejecutar el proceso. Es la misma razón por la
 * que este repositorio no tiene, hasta ahora, ningún test que importe
 * index.js (confirmado por búsqueda antes de escribir este archivo).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fuente = readFileSync(join(__dirname, 'index.js'), 'utf8');

// ── Los tres ticks retirados: ni se importan, ni se definen, ni se programan ──

for (const nombreTick of ['tickEncolarEnviosWhatsapp', 'tickEnviarWhatsapp', 'tickReconciliarWhatsapp']) {
  test(`${nombreTick}: ya no está definido en index.js`, () => {
    assert.doesNotMatch(fuente, new RegExp(`function\\s+${nombreTick}\\s*\\(`));
  });

  test(`${nombreTick}: ya no se programa con setInterval ni se invoca al iniciar`, () => {
    assert.doesNotMatch(fuente, new RegExp(`setInterval\\(\\(\\)\\s*=>\\s*${nombreTick}`));
    assert.doesNotMatch(fuente, new RegExp(`await\\s+${nombreTick}\\(`));
  });
}

test('encolarEnviosIniciales/enviarPendientesWhatsapp/reconciliar (whatsapp) ya no se importan en index.js', () => {
  // Siguen existiendo y probándose en whatsappEnvioEmisor.js — solo se
  // retira la importación/uso en index.js.
  assert.doesNotMatch(fuente, /\bencolarEnviosIniciales\b[^/]*from '\.\/services\/integraciones\/whatsappEnvioEmisor\.js'/s);
  assert.doesNotMatch(fuente, /import\s*{[^}]*encolarEnviosIniciales[^}]*}\s*from\s*'\.\/services\/integraciones\/whatsappEnvioEmisor\.js'/s);
  assert.doesNotMatch(fuente, /reconciliar as reconciliarWhatsapp/);
});

// ── tickProcesarRenovacionesWhatsapp: se conserva activo ────────────────────

test('tickProcesarRenovacionesWhatsapp: sigue definido en index.js', () => {
  assert.match(fuente, /function\s+tickProcesarRenovacionesWhatsapp\s*\(/);
});

test('tickProcesarRenovacionesWhatsapp: sigue programado con setInterval cada 30 minutos', () => {
  assert.match(fuente, /setInterval\(\(\)\s*=>\s*tickProcesarRenovacionesWhatsapp\('scheduler'\),\s*30\s*\*\s*60\s*\*\s*1000\)/);
});

test('procesarRenovaciones sigue importado desde whatsappEnvioEmisor.js', () => {
  assert.match(fuente, /import\s*{\s*procesarRenovaciones\s*}\s*from\s*'\.\/services\/integraciones\/whatsappEnvioEmisor\.js'/);
});

// ── La sincronización de manifiestos y su outbox quedan intactos ───────────

test('los tres ticks de sincronización de manifiestos (manifiestoSyncEmisor) siguen definidos y programados, sin cambios', () => {
  for (const nombreTick of ['tickEncolarManifiestos', 'tickEnviarManifiestos', 'tickReconciliarManifiestos']) {
    assert.match(fuente, new RegExp(`function\\s+${nombreTick}\\s*\\(`), `${nombreTick} debe seguir definido`);
    assert.match(fuente, new RegExp(`setInterval\\(\\(\\)\\s*=>\\s*${nombreTick}`), `${nombreTick} debe seguir programado`);
  }
  assert.match(
    fuente,
    /import\s*{\s*encolarCandidatos,\s*enviarPendientes,\s*reconciliar\s*}\s*from\s*'\.\/services\/integraciones\/manifiestoSyncEmisor\.js'/
  );
});
