/**
 * Unit tests for inspeccionConsolidada.js
 * Run: node --test services/integraciones/inspeccionConsolidada.test.js
 *
 * Todas las dependencias (cache, sbFetch, getTripDetail, controltSbFetch,
 * extraerTelefono) se inyectan como dobles — ninguna prueba toca red ni
 * Supabase real, mismo patrón que persistenceLayer.test.js.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { obtenerInspeccionConsolidada } from './inspeccionConsolidada.js';

// ── Fixtures ────────────────────────────────────────────────────────────────

function makeCacheActivo(overrides = {}) {
  return {
    viajes: {
      data: [{
        trip_number: 'IN018108',
        number_order: 'ORD-5521',
        license_plate: 'ABC123',
        driver_name: 'Juan Pérez',
        driver_phone: '3001234567',
        full_driver: 'Juan Pérez, 3001234567',
        city_origin: 'Bogotá',
        city_destination: 'Medellín',
        ...overrides,
      }],
    },
  };
}

function makeCacheVacio() {
  return { viajes: { data: [] } };
}

function extraerTelefonoFake(driverPhone) {
  return driverPhone || null;
}

/** sbFetch que responde según la ruta solicitada, parametrizable por prueba. */
function makeSbFetch({ cumplidos = [], solicitudes = [], empresas = [] } = {}) {
  return async (path) => {
    if (path.startsWith('/cumplidos')) return cumplidos;
    if (path.startsWith('/solicitudes')) return solicitudes;
    if (path.startsWith('/empresas_cliente')) return empresas;
    throw new Error(`sbFetch fake: ruta no esperada en esta prueba: ${path}`);
  };
}

function makeDetalleSoap(overrides = {}) {
  return {
    conductor_cedula: null,
    conductor_nombre: null,
    planificado_por: { username: '1007986227', fullname: 'Carlos Lopez' },
    paradas: [
      { productos: [{ descripcion: 'Combustible Diesel' }, { descripcion: 'Combustible Diesel' }] },
      { productos: [{ descripcion: 'Gasolina Corriente' }] },
    ],
    ...overrides,
  };
}

const controltSbFetchFake = async () => ({ data: null });

// ── Viaje activo ──────────────────────────────────────────────────────────────

describe('obtenerInspeccionConsolidada — viaje activo', () => {
  it('consolida desde cache.viajes.data cuando el viaje está activo, con SOAP y solicitud disponibles', async () => {
    const resultado = await obtenerInspeccionConsolidada('IN018108', {
      cache: makeCacheActivo(),
      sbFetch: makeSbFetch({
        cumplidos: [],
        solicitudes: [{
          id: 'sol-1', codigo_solicitud: 'SOL-001', estado: 'confirmado',
          empresa_cliente_id: 'emp-1',
        }],
        empresas: [{ id: 'emp-1', razon_social: 'Cliente Demo S.A.S.' }],
      }),
      getTripDetail: async () => makeDetalleSoap(),
      controltSbFetch: controltSbFetchFake,
      extraerTelefono: extraerTelefonoFake,
    });

    assert.equal(resultado.encontrado, true);
    assert.equal(resultado.estado_viaje, 'activo');
    assert.equal(resultado.trip_number, 'IN018108');
    assert.equal(resultado.numero_orden_controlt, 'ORD-5521');
    assert.equal(resultado.vehiculo.placa, 'ABC123');
    assert.equal(resultado.conductor.nombre, 'Juan Pérez');
    assert.equal(resultado.conductor.telefono, '3001234567');
    assert.equal(resultado.ruta.origen, 'Bogotá');
    assert.equal(resultado.ruta.destino, 'Medellín');
    assert.equal(resultado.cliente.id, 'emp-1');
    assert.equal(resultado.cliente.nombre, 'Cliente Demo S.A.S.');
    assert.equal(resultado.solicitud.codigo_solicitud, 'SOL-001');
    assert.deepEqual(
      [...resultado.mercancia.descripciones].sort(),
      ['Combustible Diesel', 'Gasolina Corriente']
    );
    assert.equal(resultado.planificado_por.identidad_verificada, false);
    assert.ok(!('tipo' in resultado.vehiculo), 'NUNCA debe incluirse tipo de vehículo');
    assert.ok(!('tipo_operacion' in resultado), 'NUNCA debe incluirse tipo_operacion');
  });

  it('nunca inventa la cédula del conductor cuando SOAP no la trae, y lo marca como incidencia', async () => {
    const resultado = await obtenerInspeccionConsolidada('IN018108', {
      cache: makeCacheActivo(),
      sbFetch: makeSbFetch({}),
      getTripDetail: async () => makeDetalleSoap({ conductor_cedula: null }),
      controltSbFetch: controltSbFetchFake,
      extraerTelefono: extraerTelefonoFake,
    });

    assert.equal(resultado.conductor.cedula, null);
    assert.ok(
      resultado.incidencias.some(i => i.campo === 'conductor.cedula'),
      'debe reportar incidencia explícita por cédula faltante'
    );
  });

  it('sí usa la cédula del conductor cuando SOAP la trae', async () => {
    const resultado = await obtenerInspeccionConsolidada('IN018108', {
      cache: makeCacheActivo(),
      sbFetch: makeSbFetch({}),
      getTripDetail: async () => makeDetalleSoap({ conductor_cedula: '1122334455' }),
      controltSbFetch: controltSbFetchFake,
      extraerTelefono: extraerTelefonoFake,
    });

    assert.equal(resultado.conductor.cedula, '1122334455');
    assert.ok(!resultado.incidencias.some(i => i.campo === 'conductor.cedula'));
  });
});

// ── Viaje finalizado ──────────────────────────────────────────────────────────

describe('obtenerInspeccionConsolidada — viaje finalizado', () => {
  it('consolida desde cumplidos cuando el viaje ya no está activo, usando soap_paradas histórico', async () => {
    const resultado = await obtenerInspeccionConsolidada('IN099999', {
      cache: makeCacheVacio(),
      sbFetch: makeSbFetch({
        cumplidos: [{
          id: 'IN099999',
          manifiesto: 'ORD-9001',
          placa: 'XYZ987',
          conductor: 'Pedro Gómez',
          conductor_tel: '3109876543',
          cliente: 'Cliente Histórico Ltda',
          empresa_cliente_id: null,
          origen: 'Cali',
          destino: 'Bogotá',
          soap_paradas: [{ productos: [{ descripcion: 'Aceite Lubricante' }] }],
        }],
        solicitudes: [],
        empresas: [],
      }),
      getTripDetail: async () => { throw new Error('SOAP caído (simulado)'); },
      controltSbFetch: controltSbFetchFake,
      extraerTelefono: extraerTelefonoFake,
    });

    assert.equal(resultado.encontrado, true);
    assert.equal(resultado.estado_viaje, 'finalizado');
    assert.equal(resultado.trip_number, 'IN099999');
    assert.equal(resultado.numero_orden_controlt, 'ORD-9001');
    assert.equal(resultado.vehiculo.placa, 'XYZ987');
    assert.equal(resultado.conductor.nombre, 'Pedro Gómez');
    assert.equal(resultado.conductor.telefono, '3109876543');
    assert.equal(resultado.ruta.origen, 'Cali');
    assert.equal(resultado.ruta.destino, 'Bogotá');
    // Sin solicitud ni empresa_cliente_id: el nombre viene del texto libre de cumplidos.
    assert.equal(resultado.cliente.id, null);
    assert.equal(resultado.cliente.nombre, 'Cliente Histórico Ltda');
    assert.deepEqual(resultado.mercancia.descripciones, ['Aceite Lubricante']);
    // SOAP en vivo falló: debe quedar la incidencia, pero el resto del
    // objeto se consolida igual desde cumplidos (SOAP no es la única fuente).
    assert.ok(resultado.incidencias.some(i => i.campo === 'soap'));
    assert.equal(resultado.planificado_por, null);
  });

  it('resuelve cliente.id vía cumplidos.empresa_cliente_id cuando está disponible (no solo texto libre)', async () => {
    const resultado = await obtenerInspeccionConsolidada('IN077777', {
      cache: makeCacheVacio(),
      sbFetch: makeSbFetch({
        cumplidos: [{
          id: 'IN077777', empresa_cliente_id: 'emp-9', cliente: 'Nombre Libre (debe ignorarse)',
        }],
        solicitudes: [],
        empresas: [{ id: 'emp-9', razon_social: 'Cliente Confirmado S.A.' }],
      }),
      getTripDetail: async () => makeDetalleSoap(),
      controltSbFetch: controltSbFetchFake,
      extraerTelefono: extraerTelefonoFake,
    });

    assert.equal(resultado.cliente.id, 'emp-9');
    assert.equal(resultado.cliente.nombre, 'Cliente Confirmado S.A.');
  });
});

// ── Datos incompletos ──────────────────────────────────────────────────────────

describe('obtenerInspeccionConsolidada — datos incompletos', () => {
  it('devuelve null explícito (nunca inventa) en todos los campos ausentes y reporta cada incidencia', async () => {
    const resultado = await obtenerInspeccionConsolidada('IN055555', {
      cache: makeCacheVacio(),
      sbFetch: makeSbFetch({
        cumplidos: [{ id: 'IN055555' }], // fila mínima, casi todo ausente
        solicitudes: [],
        empresas: [],
      }),
      getTripDetail: async () => ({ conductor_cedula: null, conductor_nombre: null, planificado_por: null, paradas: [] }),
      controltSbFetch: controltSbFetchFake,
      extraerTelefono: extraerTelefonoFake,
    });

    assert.equal(resultado.encontrado, true);
    assert.equal(resultado.vehiculo.placa, null);
    assert.equal(resultado.conductor.cedula, null);
    assert.equal(resultado.conductor.nombre, null);
    assert.equal(resultado.conductor.telefono, null);
    assert.equal(resultado.ruta.origen, null);
    assert.equal(resultado.ruta.destino, null);
    assert.equal(resultado.cliente.id, null);
    assert.equal(resultado.cliente.nombre, null);
    assert.deepEqual(resultado.mercancia.descripciones, []);

    const camposConIncidencia = resultado.incidencias.map(i => i.campo);
    for (const campo of [
      'vehiculo.placa', 'conductor.nombre', 'conductor.telefono', 'conductor.cedula',
      'ruta.origen', 'ruta.destino', 'cliente', 'mercancia.descripciones',
    ]) {
      assert.ok(camposConIncidencia.includes(campo), `se esperaba incidencia para ${campo}`);
    }
  });
});

// ── Manifiesto inexistente ─────────────────────────────────────────────────────

describe('obtenerInspeccionConsolidada — manifiesto inexistente', () => {
  it('devuelve encontrado=false cuando no hay viaje activo ni fila en cumplidos', async () => {
    const resultado = await obtenerInspeccionConsolidada('NO-EXISTE-999', {
      cache: makeCacheVacio(),
      sbFetch: makeSbFetch({ cumplidos: [], solicitudes: [], empresas: [] }),
      getTripDetail: async () => { throw new Error('no debería llamarse'); },
      controltSbFetch: controltSbFetchFake,
      extraerTelefono: extraerTelefonoFake,
    });

    assert.deepEqual(resultado, { encontrado: false });
  });
});
