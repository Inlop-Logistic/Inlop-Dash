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
import { obtenerInspeccionConsolidada, prefetchConsolidacion } from './inspeccionConsolidada.js';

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

// ── prefetchConsolidacion (batch) ────────────────────────────────────────────
// sbFetch con filtrado real `in.(...)` por tabla, a diferencia de
// makeSbFetch() de arriba (que solo enruta por tabla, sin filtrar, porque
// las pruebas de obtenerInspeccionConsolidada de arriba siempre fijan una
// sola fila por tabla). Acá sí importa: hay varios candidatos y hace falta
// comprobar que cada uno recibe la fila que le corresponde.

function makeSbFetchBatch({ cumplidos = [], solicitudes = [], empresas = [] } = {}) {
  const llamadasPorTabla = {};
  function enLista(valor, condicionIn) {
    // condicionIn: "in.(a,b,c)"
    const lista = condicionIn.slice(4, -1).split(',').map(decodeURIComponent);
    return lista.includes(String(valor));
  }
  const sbFetch = async (path) => {
    const [ruta, query] = path.split('?');
    const params = new URLSearchParams(query ?? '');
    if (ruta === '/cumplidos') {
      llamadasPorTabla.cumplidos = (llamadasPorTabla.cumplidos || 0) + 1;
      const cond = params.get('id');
      return cumplidos.filter(f => enLista(f.id, cond));
    }
    if (ruta === '/solicitudes') {
      llamadasPorTabla.solicitudes = (llamadasPorTabla.solicitudes || 0) + 1;
      const cond = params.get('controlt_trip_number');
      return solicitudes.filter(f => enLista(f.controlt_trip_number, cond));
    }
    if (ruta === '/empresas_cliente') {
      llamadasPorTabla.empresas_cliente = (llamadasPorTabla.empresas_cliente || 0) + 1;
      const cond = params.get('id');
      return empresas.filter(f => enLista(f.id, cond));
    }
    throw new Error(`sbFetch fake: ruta no esperada: ${path}`);
  };
  sbFetch._llamadasPorTabla = llamadasPorTabla;
  return sbFetch;
}

describe('prefetchConsolidacion', () => {
  it('trae, en una sola consulta por tabla, la misma fila que las consultas individuales', async () => {
    const sbFetch = makeSbFetchBatch({
      cumplidos: [
        { id: 'IN099999', manifiesto: 'ORD-9001', placa: 'XYZ987', empresa_cliente_id: null },
        { id: 'IN077777', empresa_cliente_id: 'emp-9' },
      ],
      solicitudes: [
        { id: 'sol-1', codigo_solicitud: 'SOL-001', estado: 'confirmado', empresa_cliente_id: 'emp-1', controlt_trip_number: 'IN018108' },
      ],
      empresas: [
        { id: 'emp-1', razon_social: 'Cliente Demo S.A.S.' },
        { id: 'emp-9', razon_social: 'Cliente Confirmado S.A.' },
      ],
    });

    const prefetch = await prefetchConsolidacion(['IN018108', 'IN099999', 'IN077777'], { sbFetch });

    assert.equal(prefetch.cumplidoPorId.get('IN099999').placa, 'XYZ987');
    assert.equal(prefetch.cumplidoPorId.get('IN077777').empresa_cliente_id, 'emp-9');
    assert.equal(prefetch.cumplidoPorId.has('IN018108'), false, 'IN018108 no tiene fila en cumplidos');

    assert.equal(prefetch.solicitudPorTripNumber.get('IN018108').codigo_solicitud, 'SOL-001');
    assert.equal(prefetch.solicitudPorTripNumber.has('IN099999'), false);

    // empresas_cliente se resuelve para AMBOS ids encontrados (vía
    // solicitud y vía cumplidos), en una sola consulta batch.
    assert.equal(prefetch.empresaPorId.get('emp-1').razon_social, 'Cliente Demo S.A.S.');
    assert.equal(prefetch.empresaPorId.get('emp-9').razon_social, 'Cliente Confirmado S.A.');

    assert.equal(sbFetch._llamadasPorTabla.cumplidos, 1);
    assert.equal(sbFetch._llamadasPorTabla.solicitudes, 1);
    assert.equal(sbFetch._llamadasPorTabla.empresas_cliente, 1);
  });

  it('alimentando obtenerInspeccionConsolidada con prefetch, el resultado es idéntico al de la consulta individual', async () => {
    const fixtures = {
      cumplidos: [{
        id: 'IN099999', manifiesto: 'ORD-9001', placa: 'XYZ987', conductor: 'Pedro Gómez',
        conductor_tel: '3109876543', cliente: 'Cliente Histórico Ltda', empresa_cliente_id: null,
        origen: 'Cali', destino: 'Bogotá', soap_paradas: [{ productos: [{ descripcion: 'Aceite Lubricante' }] }],
      }],
      solicitudes: [],
      empresas: [],
    };

    const individual = await obtenerInspeccionConsolidada('IN099999', {
      cache: makeCacheVacio(),
      sbFetch: makeSbFetch(fixtures),
      getTripDetail: async () => { throw new Error('SOAP caído (simulado)'); },
      controltSbFetch: controltSbFetchFake,
      extraerTelefono: extraerTelefonoFake,
    });

    const sbFetchBatch = makeSbFetchBatch(fixtures);
    const prefetch = await prefetchConsolidacion(['IN099999'], { sbFetch: sbFetchBatch });
    const viaPrefetch = await obtenerInspeccionConsolidada('IN099999', {
      cache: makeCacheVacio(),
      sbFetch: sbFetchBatch, // no debería usarse para cumplidos/solicitudes/empresas — ver aserción de llamadas abajo
      getTripDetail: async () => { throw new Error('SOAP caído (simulado)'); },
      controltSbFetch: controltSbFetchFake,
      extraerTelefono: extraerTelefonoFake,
      prefetch,
    });

    assert.deepEqual(viaPrefetch, individual);
    // Las únicas llamadas a sbFetch fueron las del prefetch (1 por tabla) —
    // obtenerInspeccionConsolidada() con `prefetch` no debe volver a
    // consultar cumplidos/solicitudes/empresas_cliente por su cuenta.
    assert.equal(sbFetchBatch._llamadasPorTabla.cumplidos, 1);
    assert.equal(sbFetchBatch._llamadasPorTabla.solicitudes, 1);
    assert.equal(sbFetchBatch._llamadasPorTabla.empresas_cliente, undefined, 'sin empresa_cliente_id, no debe consultarse empresas_cliente');
  });

  it('con más candidatos que tamanoLote, pagina sin perder ninguno', async () => {
    const cumplidos = [];
    for (let i = 0; i < 7; i++) cumplidos.push({ id: `M${i}`, placa: `P${i}` });
    const sbFetch = makeSbFetchBatch({ cumplidos });

    const prefetch = await prefetchConsolidacion(cumplidos.map(c => c.id), { sbFetch, tamanoLote: 3 });

    assert.equal(prefetch.cumplidoPorId.size, 7, 'ningún candidato debe perderse al dividir en lotes de 3');
    for (const c of cumplidos) assert.equal(prefetch.cumplidoPorId.get(c.id).placa, c.placa);
    assert.equal(sbFetch._llamadasPorTabla.cumplidos, 3, '7 candidatos en lotes de 3 deben ser ceil(7/3)=3 consultas GET');
  });

  // Mismo contrato que el sbFetch global de index.js: null = error HTTP,
  // [] = consulta exitosa sin resultados. Si un error se tratara como [],
  // hasta `tamanoLote` manifiestos (que podrían ser "finalizados" — solo
  // existen en cumplidos, no en cache.viajes.data) parecerían
  // "encontrado: false" y desaparecerían de la sincronización sin ningún
  // error visible.
  it('un error HTTP de Supabase al consultar cumplidos se propaga como excepción, NUNCA se interpreta como "sin filas"', async () => {
    const sbFetchQueFalla = async () => null;
    await assert.rejects(
      () => prefetchConsolidacion(['A', 'B'], { sbFetch: sbFetchQueFalla }),
      /Supabase devolvió error al consultar cumplidos/,
    );
  });

  it('un error HTTP de Supabase al consultar solicitudes se propaga como excepción, NUNCA se interpreta como "sin filas"', async () => {
    const sbFetch = async (path) => {
      if (path.startsWith('/cumplidos')) return []; // cumplidos ok, sin filas
      return null; // solicitudes falla
    };
    await assert.rejects(
      () => prefetchConsolidacion(['A', 'B'], { sbFetch }),
      /Supabase devolvió error al consultar solicitudes/,
    );
  });

  it('un error HTTP de Supabase al consultar empresas_cliente se propaga como excepción, NUNCA se interpreta como "sin filas"', async () => {
    const sbFetch = async (path) => {
      if (path.startsWith('/cumplidos')) return [{ id: 'A', empresa_cliente_id: 'emp-1' }];
      if (path.startsWith('/solicitudes')) return [];
      return null; // empresas_cliente falla
    };
    await assert.rejects(
      () => prefetchConsolidacion(['A'], { sbFetch }),
      /Supabase devolvió error al consultar empresas_cliente/,
    );
  });

  // ── Riesgo documentado: unicidad de controlt_trip_number NO garantizada ──
  // No hay restricción UNIQUE conocida sobre solicitudes.controlt_trip_number
  // (ver nota extensa en prefetchConsolidacion). Esta prueba NO verifica que
  // el prefetch "elija la solicitud correcta" — eso es indefinido tanto
  // antes como después de este cambio — sino que deja fijado, como
  // documentación ejecutable, cuál es el criterio determinista que SÍ usa
  // la función hoy (primera fila del arreglo que devuelve sbFetch), para
  // que cualquier cambio futuro a ese criterio sea una decisión explícita
  // y no un efecto colateral silencioso.
  it('con más de una solicitud para el mismo controlt_trip_number, conserva la PRIMERA del arreglo devuelto por sbFetch (documentado, no es una garantía de "la correcta")', async () => {
    const sbFetch = makeSbFetchBatch({
      cumplidos: [],
      solicitudes: [
        { id: 'sol-vieja', codigo_solicitud: 'SOL-OLD', estado: 'cancelado', empresa_cliente_id: 'emp-1', controlt_trip_number: 'IN018108' },
        { id: 'sol-nueva', codigo_solicitud: 'SOL-NEW', estado: 'confirmado', empresa_cliente_id: 'emp-2', controlt_trip_number: 'IN018108' },
      ],
      empresas: [],
    });

    const prefetch = await prefetchConsolidacion(['IN018108'], { sbFetch });

    assert.equal(prefetch.solicitudPorTripNumber.get('IN018108').codigo_solicitud, 'SOL-OLD');
    assert.equal(prefetch.solicitudPorTripNumber.size, 1, 'debe quedarse con una sola fila, nunca mezclar ambas');
  });

  it('con una sola solicitud por trip_number (caso esperado/normal), el resultado es inequívoco', async () => {
    const sbFetch = makeSbFetchBatch({
      cumplidos: [],
      solicitudes: [
        { id: 'sol-1', codigo_solicitud: 'SOL-001', estado: 'confirmado', empresa_cliente_id: 'emp-1', controlt_trip_number: 'IN018108' },
      ],
      empresas: [],
    });

    const prefetch = await prefetchConsolidacion(['IN018108'], { sbFetch });

    assert.equal(prefetch.solicitudPorTripNumber.get('IN018108').codigo_solicitud, 'SOL-001');
  });
});
