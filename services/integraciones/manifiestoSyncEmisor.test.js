/**
 * Unit tests for manifiestoSyncEmisor.js
 * Run: node --test services/integraciones/manifiestoSyncEmisor.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encolarCandidatos,
  enviarPendientes,
  reconciliar,
  _resetMutexParaTests,
} from './manifiestoSyncEmisor.js';
import { obtenerPorManifiesto } from './manifiestoSyncOutbox.js';

// ── Almacén outbox + cumplidos combinado (mismo estilo que
// manifiestoSyncOutbox.test.js, extendido con una tabla cumplidos de solo
// lectura para listarCandidatos) ───────────────────────────────────────────

function crearAlmacen({ outbox = [], cumplidos = [], solicitudes = [], empresas = [] } = {}) {
  const tablas = {
    manifiesto_sync_outbox: outbox.map(f => ({ ...f })),
    cumplidos: cumplidos.map(f => ({ ...f })),
    solicitudes: solicitudes.map(f => ({ ...f })),
    empresas_cliente: empresas.map(f => ({ ...f })),
  };

  function parseFiltros(query) {
    const params = new URLSearchParams(query ?? '');
    return [...params.entries()].filter(([k]) => !['select', 'order', 'limit', 'offset'].includes(k));
  }
  function coincideFiltro(fila, campo, condicion) {
    const valor = fila[campo];
    if (condicion.startsWith('eq.')) return String(valor) === decodeURIComponent(condicion.slice(3));
    if (condicion.startsWith('gte.')) return valor != null && new Date(valor).getTime() >= new Date(decodeURIComponent(condicion.slice(4))).getTime();
    if (condicion.startsWith('lte.')) return valor != null && new Date(valor).getTime() <= new Date(decodeURIComponent(condicion.slice(4))).getTime();
    if (condicion.startsWith('gt.')) return valor != null && String(valor) > decodeURIComponent(condicion.slice(3));
    if (condicion.startsWith('in.(') && condicion.endsWith(')')) {
      return condicion.slice(4, -1).split(',').map(decodeURIComponent).includes(String(valor));
    }
    return true;
  }

  // Contador de llamadas GET por tabla — usado por las pruebas de "batch"
  // para demostrar que el número de consultas ya no crece con el número de
  // candidatos.
  const llamadasGetPorTabla = {};

  async function sbFetch(qs, method = 'GET', body = null, extraHeaders = null) {
    const [ruta, query] = qs.split('?');
    const tabla = ruta.slice(1);
    if (!tablas[tabla]) tablas[tabla] = [];
    const filtros = parseFiltros(query);

    if (method === 'POST') {
      const esUpsert = extraHeaders?.Prefer?.includes('merge-duplicates');
      if (esUpsert) {
        const existente = tablas[tabla].find(f => f.manifiesto === body.manifiesto);
        if (existente) { Object.assign(existente, body); return [existente]; }
      }
      const nueva = { ...body };
      tablas[tabla].push(nueva);
      return [nueva];
    }
    if (method === 'PATCH') {
      const afectadas = tablas[tabla].filter(f => filtros.every(([c, cond]) => coincideFiltro(f, c, cond)));
      afectadas.forEach(f => Object.assign(f, body));
      return afectadas;
    }

    // GET
    llamadasGetPorTabla[tabla] = (llamadasGetPorTabla[tabla] || 0) + 1;
    let resultado = tablas[tabla].filter(f => filtros.every(([c, cond]) => coincideFiltro(f, c, cond)));
    const params = new URLSearchParams(query ?? '');
    if (params.get('order') === 'id.asc') {
      resultado = [...resultado].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    }
    const offset = Number(params.get('offset') || 0);
    const limit = params.get('limit');
    resultado = resultado.slice(offset, limit ? offset + Number(limit) : undefined);
    return resultado;
  }

  sbFetch._tablas = tablas;
  sbFetch._llamadasGetPorTabla = llamadasGetPorTabla;
  return sbFetch;
}

/**
 * Envuelve un sbFetch de crearAlmacen() para que, a partir de la N-ésima
 * llamada GET a `tabla`, devuelva `null` — simulando un error HTTP de
 * Supabase (mismo contrato que el sbFetch global de index.js: null = error,
 * [] = éxito sin filas). Usado para probar que un error no se confunde con
 * "sin filas" en ninguna de las consultas batch.
 */
function conFalloEnTabla(sbFetchBase, { tabla, fallarApartirDeLlamada = 1 }) {
  let contador = 0;
  return async (qs, method = 'GET', body = null, extraHeaders = null) => {
    const [ruta] = qs.split('?');
    const nombreTabla = ruta.slice(1);
    if (method === 'GET' && nombreTabla === tabla) {
      contador += 1;
      if (contador >= fallarApartirDeLlamada) return null;
    }
    return sbFetchBase(qs, method, body, extraHeaders);
  };
}

function depsConsolidacion() {
  return {
    getTripDetail: async () => ({ conductor_cedula: null, conductor_nombre: null, planificado_por: null, paradas: [] }),
    controltSbFetch: async () => ({ data: null }),
    extraerTelefono: (tel) => tel || null,
  };
}

// ── encolarCandidatos ────────────────────────────────────────────────────────

test('encolarCandidatos: manifiesto activo nuevo (no estaba en el outbox) se encola', async () => {
  _resetMutexParaTests();
  const cache = { viajes: { data: [{ trip_number: 'IN018108', license_plate: 'ABC123', driver_name: 'Juan', city_origin: 'Bogotá', city_destination: 'Medellín' }] } };
  const sbFetch = crearAlmacen({});

  const r = await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });

  assert.equal(r.ok, true);
  assert.deepEqual(r.encolados, ['IN018108']);
  const fila = await obtenerPorManifiesto('IN018108', { sbFetch });
  assert.equal(fila.estado_viaje, 'activo');
  assert.equal(fila.estado_entrega, 'pendiente');
});

test('encolarCandidatos: manifiesto finalizado reciente (solo en cumplidos) se encola', async () => {
  _resetMutexParaTests();
  const cache = { viajes: { data: [] } };
  const fechaReciente = new Date(Date.now() - 60 * 60 * 1000).toISOString(); // 1h atrás
  const sbFetch = crearAlmacen({
    cumplidos: [{ id: 'IN099999', manifiesto: 'ORD-1', placa: 'XYZ', conductor: 'Pedro', origen: 'Cali', destino: 'Bogotá', fecha_finalizacion: fechaReciente }],
  });

  const r = await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });

  assert.deepEqual(r.encolados, ['IN099999']);
  const fila = await obtenerPorManifiesto('IN099999', { sbFetch });
  assert.equal(fila.estado_viaje, 'finalizado');
});

test('encolarCandidatos: manifiesto ya existente y SIN cambios no se reencola (evita envíos innecesarios)', async () => {
  _resetMutexParaTests();
  const cache = { viajes: { data: [{ trip_number: 'IN018108', license_plate: 'ABC123', driver_name: 'Juan', city_origin: 'Bogotá', city_destination: 'Medellín' }] } };
  const sbFetch = crearAlmacen({});

  const r1 = await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });
  assert.deepEqual(r1.encolados, ['IN018108']);

  _resetMutexParaTests();
  const r2 = await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });
  assert.deepEqual(r2.encolados, []);
  assert.deepEqual(r2.sinCambios, ['IN018108']);
});

test('encolarCandidatos: manifiesto modificado (cambia placa) se reencola con el nuevo payload', async () => {
  _resetMutexParaTests();
  const cache = { viajes: { data: [{ trip_number: 'IN018108', license_plate: 'ABC123', driver_name: 'Juan', city_origin: 'Bogotá', city_destination: 'Medellín' }] } };
  const sbFetch = crearAlmacen({});
  await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });

  cache.viajes.data[0].license_plate = 'NUEVA99';
  _resetMutexParaTests();
  const r2 = await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });

  assert.deepEqual(r2.encolados, ['IN018108']);
  const fila = await obtenerPorManifiesto('IN018108', { sbFetch });
  assert.equal(fila.payload.vehiculo.placa, 'NUEVA99');
});

// ── encolarCandidatos: requisito explícito — "sin cambios no escribe,
//    modificado sí sincroniza" (condición 6 de la fase 1 de optimización) ──

test('encolarCandidatos: NINGÚN manifiesto sin cambios genera escritura en el outbox (ni POST ni PATCH)', async () => {
  _resetMutexParaTests();
  const cache = {
    viajes: {
      data: [
        { trip_number: 'A', license_plate: 'AAA111', driver_name: 'Juan', city_origin: 'Bogotá', city_destination: 'Cali' },
        { trip_number: 'B', license_plate: 'BBB222', driver_name: 'Ana', city_origin: 'Cali', city_destination: 'Bogotá' },
        { trip_number: 'C', license_plate: 'CCC333', driver_name: 'Luis', city_origin: 'Medellín', city_destination: 'Cali' },
      ],
    },
  };
  const sbFetch = crearAlmacen({});

  // Primera corrida: los tres son nuevos, deben encolarse.
  const r1 = await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });
  assert.deepEqual([...r1.encolados].sort(), ['A', 'B', 'C']);
  assert.equal(sbFetch._tablas.manifiesto_sync_outbox.length, 3);

  // Segunda corrida: nada cambió. No debe haber NINGÚN encolado ni ninguna
  // fila nueva/alterada en el outbox — solo lecturas.
  const filasAntes = sbFetch._tablas.manifiesto_sync_outbox.map(f => ({ ...f }));
  _resetMutexParaTests();
  const r2 = await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });

  assert.deepEqual(r2.encolados, [], 'ningún manifiesto sin cambios debe reencolarse');
  assert.deepEqual([...r2.sinCambios].sort(), ['A', 'B', 'C']);
  assert.equal(sbFetch._tablas.manifiesto_sync_outbox.length, 3, 'no debe crearse ninguna fila nueva');
  assert.deepEqual(
    sbFetch._tablas.manifiesto_sync_outbox,
    filasAntes,
    'ninguna fila existente debe modificarse cuando no hay cambios de contenido'
  );
});

test('encolarCandidatos: entre varios candidatos, SOLO el que cambió genera escritura — los demás no', async () => {
  _resetMutexParaTests();
  const cache = {
    viajes: {
      data: [
        { trip_number: 'A', license_plate: 'AAA111', driver_name: 'Juan', city_origin: 'Bogotá', city_destination: 'Cali' },
        { trip_number: 'B', license_plate: 'BBB222', driver_name: 'Ana', city_origin: 'Cali', city_destination: 'Bogotá' },
      ],
    },
  };
  const sbFetch = crearAlmacen({});
  await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });

  const filaBAntes = { ...(await obtenerPorManifiesto('B', { sbFetch })) };

  cache.viajes.data[0].license_plate = 'CAMBIADA';
  _resetMutexParaTests();
  const r2 = await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });

  assert.deepEqual(r2.encolados, ['A'], 'solo A cambió, solo A debe reencolarse');
  assert.deepEqual(r2.sinCambios, ['B']);
  const filaBDespues = await obtenerPorManifiesto('B', { sbFetch });
  assert.deepEqual(filaBDespues, filaBAntes, 'B no debe tocarse para nada');
});

// ── encolarCandidatos: batch — el número de consultas de lectura ya no
//    crece linealmente con el número de candidatos (fase 1 de la
//    optimización: outbox + cumplidos + solicitudes + empresas_cliente en
//    lote, en vez de una consulta por candidato) ──────────────────────────

// Cada candidato trae su propia solicitud (con empresa_cliente_id cíclico
// entre 3 empresas), para que el batch de empresas_cliente también tenga
// algo real que resolver — no solo listas vacías.
function fixturesConNActivos(n) {
  const data = [];
  const solicitudes = [];
  for (let i = 0; i < n; i++) {
    data.push({
      trip_number: `T${i}`,
      license_plate: `PLACA${i}`,
      driver_name: `Conductor ${i}`,
      city_origin: 'Bogotá',
      city_destination: 'Cali',
    });
    solicitudes.push({
      id: `sol-${i}`,
      codigo_solicitud: `SOL-${i}`,
      estado: 'confirmado',
      empresa_cliente_id: `emp-${i % 3}`,
      controlt_trip_number: `T${i}`,
    });
  }
  const empresas = [
    { id: 'emp-0', razon_social: 'Empresa 0' },
    { id: 'emp-1', razon_social: 'Empresa 1' },
    { id: 'emp-2', razon_social: 'Empresa 2' },
  ];
  return { cache: { viajes: { data } }, solicitudes, empresas };
}

test('encolarCandidatos: las consultas GET a cumplidos/solicitudes/empresas_cliente/outbox no escalan con el número de candidatos', async () => {
  _resetMutexParaTests();
  const f1 = fixturesConNActivos(1);
  const sbFetch1 = crearAlmacen({ solicitudes: f1.solicitudes, empresas: f1.empresas });
  await encolarCandidatos({ cache: f1.cache, sbFetch: sbFetch1, ...depsConsolidacion() });
  const llamadas1 = { ...sbFetch1._llamadasGetPorTabla };

  _resetMutexParaTests();
  const f20 = fixturesConNActivos(20);
  const sbFetch20 = crearAlmacen({ solicitudes: f20.solicitudes, empresas: f20.empresas });
  await encolarCandidatos({ cache: f20.cache, sbFetch: sbFetch20, ...depsConsolidacion() });
  const llamadas20 = { ...sbFetch20._llamadasGetPorTabla };

  // Antes de la optimización, "solicitudes" y "empresas_cliente" recibían 1
  // consulta POR CANDIDATO dentro de obtenerInspeccionConsolidada, y
  // "manifiesto_sync_outbox" otra más (el lookup individual) — con 20
  // candidatos habría sido ~20 llamadas GET a cada una. "cumplidos" recibe
  // 2 llamadas fijas (el listado paginado de finalizados + el lote de
  // prefetch), nunca una por candidato. Lo que importa es que ninguna de
  // las 4 crece entre 1 y 20 candidatos.
  for (const tabla of ['cumplidos', 'solicitudes', 'empresas_cliente', 'manifiesto_sync_outbox']) {
    assert.ok(llamadas1[tabla] >= 1, `con 1 candidato, ${tabla} debe recibir al menos 1 GET`);
    assert.equal(
      llamadas20[tabla], llamadas1[tabla],
      `con 20 candidatos, ${tabla} debe recibir el mismo número de GET que con 1 (antes habría escalado a ~20)`
    );
    assert.ok(llamadas20[tabla] <= 2, `${tabla} no debe superar un puñado fijo de llamadas por lote`);
  }
});

test('encolarCandidatos: con prefetch, el cliente se resuelve igual que con la consulta individual (vía empresas_cliente)', async () => {
  _resetMutexParaTests();
  const cache = {
    viajes: {
      data: [{ trip_number: 'IN018108', license_plate: 'ABC123', driver_name: 'Juan', city_origin: 'Bogotá', city_destination: 'Medellín' }],
    },
  };
  const sbFetch = crearAlmacen({
    solicitudes: [{ id: 'sol-1', codigo_solicitud: 'SOL-001', estado: 'confirmado', empresa_cliente_id: 'emp-1', controlt_trip_number: 'IN018108' }],
    empresas: [{ id: 'emp-1', razon_social: 'Cliente Demo S.A.S.' }],
  });

  const r = await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });

  assert.deepEqual(r.encolados, ['IN018108']);
  const fila = await obtenerPorManifiesto('IN018108', { sbFetch });
  assert.equal(fila.payload.cliente.id, 'emp-1');
  assert.equal(fila.payload.cliente.nombre, 'Cliente Demo S.A.S.');
  assert.equal(fila.payload.solicitud.codigo_solicitud, 'SOL-001');
});

// ── listarCandidatos (paginación) — no debe perder candidatos cuando los
//    finalizados superan una sola página ──────────────────────────────────

test('encolarCandidatos: pagina /cumplidos sin perder candidatos cuando hay más finalizados que el tamaño de página', async () => {
  _resetMutexParaTests();
  const fechaReciente = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const cumplidos = [];
  for (let i = 0; i < 5; i++) {
    cumplidos.push({
      id: `FIN${i}`, manifiesto: `ORD-${i}`, placa: 'XYZ', conductor: 'Pedro',
      origen: 'Cali', destino: 'Bogotá', fecha_finalizacion: fechaReciente,
    });
  }
  const cache = { viajes: { data: [] } };
  const sbFetch = crearAlmacen({ cumplidos });

  // Tamaño de página deliberadamente chico (2) para forzar varias páginas
  // con solo 5 filas disponibles.
  const r = await encolarCandidatos({
    cache, sbFetch, tamanoPaginaCandidatos: 2, ...depsConsolidacion(),
  });

  assert.equal(r.candidatos, 5, 'las 5 filas finalizadas deben verse, repartidas en 3 páginas de a 2');
  assert.deepEqual(
    [...r.encolados].sort(),
    ['FIN0', 'FIN1', 'FIN2', 'FIN3', 'FIN4']
  );
});

test('encolarCandidatos: la paginación de finalizados usa cursor por id (keyset), nunca "offset"', async () => {
  _resetMutexParaTests();
  const fechaReciente = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const cumplidos = [];
  for (let i = 0; i < 5; i++) {
    cumplidos.push({ id: `FIN${i}`, placa: 'XYZ', fecha_finalizacion: fechaReciente });
  }
  const cache = { viajes: { data: [] } };
  const sbFetch = crearAlmacen({ cumplidos });

  const urlsVistas = [];
  const sbFetchEspia = async (qs, method = 'GET', body, headers) => {
    if (qs.startsWith('/cumplidos') && method === 'GET') urlsVistas.push(qs);
    return sbFetch(qs, method, body, headers);
  };

  await encolarCandidatos({ cache, sbFetch: sbFetchEspia, tamanoPaginaCandidatos: 2, ...depsConsolidacion() });

  // Las llamadas de listarCandidatos (finalizados) deben traer `id=gt.…`
  // como cursor a partir de la segunda página, y NUNCA `offset=`.
  // OJO: se filtra por el FILTRO `fecha_finalizacion=gte.`, no solo por la
  // palabra "fecha_finalizacion" — esa columna también aparece dentro del
  // `select=` de la consulta batch de prefetchConsolidacion (que NO es una
  // página de este listado) y un filtro más laxo la confundiría con una.
  const llamadasFinalizados = urlsVistas.filter(u => u.includes('fecha_finalizacion=gte.'));
  assert.ok(llamadasFinalizados.length >= 2, 'debieron hacerse varias páginas con tamanoPagina=2 y 5 filas');
  for (const url of llamadasFinalizados) {
    assert.ok(!url.includes('offset='), `no debe usarse offset en la paginación de finalizados: ${url}`);
  }
  assert.ok(llamadasFinalizados.slice(1).every(u => u.includes('id=gt.')), 'cada página después de la primera debe traer un cursor id=gt.…');
});

test('encolarCandidatos: la paginación keyset NO pierde candidatos aunque una fila ya leída deje de calificar entre páginas (offset sí los habría perdido)', async () => {
  _resetMutexParaTests();
  const fechaReciente = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const fechaVieja = new Date(Date.now() - 1000 * 60 * 60 * 24 * 365).toISOString(); // 1 año atrás, fuera de la ventana
  const cumplidos = [];
  for (let i = 0; i < 5; i++) {
    cumplidos.push({ id: `FIN${i}`, placa: 'XYZ', fecha_finalizacion: fechaReciente });
  }
  const cache = { viajes: { data: [] } };
  const base = crearAlmacen({ cumplidos });

  // Simula: justo después de leer la PRIMERA página (que trae FIN0 y FIN1),
  // FIN0 deja de calificar para la ventana (p. ej. un proceso externo
  // corrigió su fecha_finalizacion). Con offset/limit, la fila que antes
  // estaba en la posición 2 (FIN2) pasaría a ocupar la posición 1 —dentro
  // del rango [0,2) ya "consumido" por la página 1— y se perdería para
  // siempre. Con cursor por id, esto no puede pasar: la página siguiente
  // sigue pidiendo "id > FIN1", sin importar qué le pasó a FIN0.
  let primeraLlamadaFinalizados = true;
  const sbFetchConMutacion = async (qs, method = 'GET', body, headers) => {
    const resultado = await base(qs, method, body, headers);
    if (primeraLlamadaFinalizados && qs.startsWith('/cumplidos') && method === 'GET' && qs.includes('fecha_finalizacion')) {
      primeraLlamadaFinalizados = false;
      const fila = base._tablas.cumplidos.find(f => f.id === 'FIN0');
      if (fila) fila.fecha_finalizacion = fechaVieja;
    }
    return resultado;
  };

  const r = await encolarCandidatos({
    cache, sbFetch: sbFetchConMutacion, tamanoPaginaCandidatos: 2, ...depsConsolidacion(),
  });

  // FIN0 ya había sido leído en la página 1 (antes de la mutación) y se
  // mantiene como candidato de este tick — correcto, no se re-evalúa
  // retroactivamente. Lo que importa es que NINGÚN candidato posterior se
  // pierda: con offset/limit, la desaparición de FIN0 del filtro habría
  // corrido a FIN2 a la posición 1 (dentro del rango [0,2) ya consumido
  // por la página 1) y se habría salteado para siempre. Con cursor por
  // id, la página 2 sigue pidiendo "id > FIN1" sin importar qué pasó con
  // FIN0 — FIN2 se lee igual.
  assert.deepEqual(
    [...r.encolados].sort(),
    ['FIN0', 'FIN1', 'FIN2', 'FIN3', 'FIN4']
  );
});

test('encolarCandidatos: (limitación documentada de keyset) una fila que empieza a calificar DESPUÉS de que el cursor ya avanzó más allá de su id no se recoge en esta corrida — el siguiente ciclo periódico sí la recupera', async () => {
  _resetMutexParaTests();
  const fechaReciente = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const fechaVieja = new Date(Date.now() - 1000 * 60 * 60 * 24 * 365).toISOString(); // fuera de la ventana

  // D0 y D2 califican desde el inicio; D1 (id intermedio) NO califica
  // todavía — la página 1 (limit=2) la salta por completo y el cursor
  // queda en D2 (el id mayor de los dos que SÍ calificaron), no en D1.
  const cumplidos = [
    { id: 'D0', placa: 'X', fecha_finalizacion: fechaReciente },
    { id: 'D1', placa: 'X', fecha_finalizacion: fechaVieja },
    { id: 'D2', placa: 'X', fecha_finalizacion: fechaReciente },
  ];
  const cache = { viajes: { data: [] } };
  const base = crearAlmacen({ cumplidos });

  // Justo después de leer la página 1 (que ya dejó el cursor en D2, sin
  // haber "visto" a D1 porque entonces no calificaba), D1 empieza a
  // calificar. Como "D1" < "D2" (el cursor ya pasó de largo), ninguna
  // página siguiente (id > D2) puede volver a encontrarlo en ESTA corrida.
  let primeraLlamadaFinalizados = true;
  const sbFetchConMutacion = async (qs, method = 'GET', body, headers) => {
    const resultado = await base(qs, method, body, headers);
    if (primeraLlamadaFinalizados && qs.startsWith('/cumplidos') && method === 'GET' && qs.includes('fecha_finalizacion=gte.')) {
      primeraLlamadaFinalizados = false;
      const fila = base._tablas.cumplidos.find(f => f.id === 'D1');
      if (fila) fila.fecha_finalizacion = fechaReciente; // ahora sí calificaría
    }
    return resultado;
  };

  const r1 = await encolarCandidatos({
    cache, sbFetch: sbFetchConMutacion, tamanoPaginaCandidatos: 2, ...depsConsolidacion(),
  });

  // D1 queda fuera de ESTA corrida — es la limitación documentada, no un
  // bug: su id ya había quedado detrás del cursor cuando empezó a
  // calificar.
  assert.deepEqual([...r1.encolados].sort(), ['D0', 'D2']);

  // Siguiente ciclo periódico: listarCandidatos() se vuelve a llamar con
  // el cursor reiniciado en null (así corre cada vez — ver
  // tickEncolarManifiestos en index.js). D1 ya calificaba para cuando
  // arranca este segundo ciclo, así que ahora sí se recoge, sin ningún
  // tratamiento especial.
  _resetMutexParaTests();
  const r2 = await encolarCandidatos({
    cache, sbFetch: base, tamanoPaginaCandidatos: 2, ...depsConsolidacion(),
  });

  assert.deepEqual(r2.encolados, ['D1'], 'D1 debe recuperarse en el siguiente ciclo, dentro de la misma ventana');
  assert.deepEqual([...r2.sinCambios].sort(), ['D0', 'D2'], 'D0 y D2 ya estaban sincronizados, sin cambios');
});

// ── Resiliencia ante error de Supabase — un error HTTP (sbFetch → null) en
//    cualquiera de las consultas batch NUNCA debe interpretarse como "sin
//    filas": debe abortar el tick completo (sin escrituras parciales) y
//    dejar el mutex libre para el siguiente tick ──────────────────────────

test('encolarCandidatos: si falla la consulta paginada de finalizados, se aborta sin escrituras y el mutex queda libre', async () => {
  _resetMutexParaTests();
  const cache = { viajes: { data: [] } };
  const base = crearAlmacen({
    cumplidos: [{ id: 'FIN1', placa: 'X', fecha_finalizacion: new Date().toISOString() }],
  });
  const sbFetchConFallo = conFalloEnTabla(base, { tabla: 'cumplidos', fallarApartirDeLlamada: 1 });

  await assert.rejects(
    () => encolarCandidatos({ cache, sbFetch: sbFetchConFallo, ...depsConsolidacion() }),
    /Supabase devolvió error/,
  );
  assert.equal(base._tablas.manifiesto_sync_outbox.length, 0, 'un fallo de Supabase no debe dejar ninguna escritura parcial');

  // El mutex no debe quedar trabado: una corrida posterior sin fallos debe
  // funcionar normal (no debe devolver tick_en_curso).
  _resetMutexParaTests();
  const r2 = await encolarCandidatos({ cache, sbFetch: base, ...depsConsolidacion() });
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.encolados, ['FIN1']);
});

test('encolarCandidatos: si falla el prefetch batch (cumplidos) a mitad de camino, se aborta completo sin escrituras parciales', async () => {
  _resetMutexParaTests();
  const cache = {
    viajes: { data: [{ trip_number: 'A', license_plate: 'AAA', driver_name: 'Juan', city_origin: 'Bogotá', city_destination: 'Cali' }] },
  };
  const base = crearAlmacen({});
  // Llamada #1 a "cumplidos" = listarCandidatos (finalizados, OK, vacío).
  // Llamada #2 = prefetchConsolidacion → ESA falla.
  const sbFetchConFallo = conFalloEnTabla(base, { tabla: 'cumplidos', fallarApartirDeLlamada: 2 });

  await assert.rejects(
    () => encolarCandidatos({ cache, sbFetch: sbFetchConFallo, ...depsConsolidacion() }),
    /Supabase devolvió error/,
  );
  assert.equal(base._tablas.manifiesto_sync_outbox.length, 0, 'ningún manifiesto debe quedar encolado tras un fallo a mitad de camino');

  _resetMutexParaTests();
  const r2 = await encolarCandidatos({ cache, sbFetch: base, ...depsConsolidacion() });
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.encolados, ['A'], 'tras recuperarse Supabase, el siguiente tick debe procesar todo con normalidad');
});

test('encolarCandidatos: si falla el batch del outbox (manifiesto_sync_outbox), se aborta sin reencolar nada por error', async () => {
  _resetMutexParaTests();
  const cache = {
    viajes: { data: [{ trip_number: 'A', license_plate: 'AAA', driver_name: 'Juan', city_origin: 'Bogotá', city_destination: 'Cali' }] },
  };
  const base = crearAlmacen({});
  const sbFetchConFallo = conFalloEnTabla(base, { tabla: 'manifiesto_sync_outbox', fallarApartirDeLlamada: 1 });

  await assert.rejects(
    () => encolarCandidatos({ cache, sbFetch: sbFetchConFallo, ...depsConsolidacion() }),
    /Supabase devolvió error/,
  );
  assert.equal(base._tablas.manifiesto_sync_outbox.length, 0);
});

// ── enviarPendientes ─────────────────────────────────────────────────────────

test('enviarPendientes: lote con resultados mixtos marca cada manifiesto según SU propio resultado', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    outbox: [
      { manifiesto: 'A', estado_entrega: 'pendiente', proximo_intento_en: ahora, payload: { trip_number: 'A' }, intentos: 0 },
      { manifiesto: 'B', estado_entrega: 'pendiente', proximo_intento_en: ahora, payload: { trip_number: 'B' }, intentos: 0 },
    ],
  });
  const fetchFn = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ resultados: [
      { manifiesto: 'A', estado: 'ok' },
      { manifiesto: 'B', estado: 'error', detalle: 'dato inválido' },
    ] }),
  });

  const r = await enviarPendientes({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.equal(r.ok, true);
  assert.deepEqual(r.confirmados, ['A']);
  assert.equal(r.fallidos.length, 1);
  assert.equal(r.fallidos[0].manifiesto, 'B');

  const filaA = await obtenerPorManifiesto('A', { sbFetch });
  const filaB = await obtenerPorManifiesto('B', { sbFetch });
  assert.equal(filaA.estado_entrega, 'confirmado');
  assert.equal(filaB.estado_entrega, 'fallido');
});

test('enviarPendientes: persiste enlace_publico/ins_id del resultado de Portal V2 en el outbox (para whatsappEnvioEmisor)', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    outbox: [{ manifiesto: 'A', estado_entrega: 'pendiente', proximo_intento_en: ahora, payload: { trip_number: 'A' }, intentos: 0 }],
  });
  const fetchFn = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ resultados: [
      { manifiesto: 'A', estado: 'ok', enlace_publico: 'https://portal/tri/xyz', ins_id: 77 },
    ] }),
  });

  await enviarPendientes({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  const filaA = await obtenerPorManifiesto('A', { sbFetch });
  assert.equal(filaA.enlace_publico, 'https://portal/tri/xyz');
  assert.equal(filaA.ins_id, 77);
});

test('enviarPendientes: reenvío del mismo lote confirmado ya no aparece (idempotente, no se reenvía lo confirmado)', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    outbox: [{ manifiesto: 'A', estado_entrega: 'pendiente', proximo_intento_en: ahora, payload: { trip_number: 'A' }, intentos: 0 }],
  });
  const fetchFn = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ resultados: [{ manifiesto: 'A', estado: 'ok' }] }) });

  await enviarPendientes({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });
  _resetMutexParaTests();
  const r2 = await enviarPendientes({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.equal(r2.enviados, 0, 'una fila ya confirmada no debe volver a enviarse');
});

test('enviarPendientes: Portal V2 no disponible → todo el lote vuelve a fallido con backoff, nunca se marca confirmado', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    outbox: [{ manifiesto: 'A', estado_entrega: 'pendiente', proximo_intento_en: ahora, payload: { trip_number: 'A' }, intentos: 0 }],
  });
  const fetchFn = async () => { throw new Error('ECONNREFUSED'); };

  const r = await enviarPendientes({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto', fetchFn });

  assert.equal(r.ok, false);
  const fila = await obtenerPorManifiesto('A', { sbFetch });
  assert.equal(fila.estado_entrega, 'fallido');
  assert.equal(fila.intentos, 1);
  assert.ok(new Date(fila.proximo_intento_en).getTime() > Date.now(), 'debe programar un reintento futuro, no inmediato');
});

test('enviarPendientes: credenciales inválidas (401) → fallido, nunca confirmado', async () => {
  _resetMutexParaTests();
  const ahora = new Date().toISOString();
  const sbFetch = crearAlmacen({
    outbox: [{ manifiesto: 'A', estado_entrega: 'pendiente', proximo_intento_en: ahora, payload: { trip_number: 'A' }, intentos: 0 }],
  });
  const fetchFn = async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: 'Credenciales de servicio inválidas' }) });

  const r = await enviarPendientes({ sbFetch, baseUrl: 'https://portal.example', servicioKey: 'secreto-malo', fetchFn });

  assert.equal(r.ok, false);
  const fila = await obtenerPorManifiesto('A', { sbFetch });
  assert.equal(fila.estado_entrega, 'fallido');
});

// ── reconciliar ──────────────────────────────────────────────────────────────

test('reconciliar: reabre entregas estancadas (enviado, sin confirmar, viejas) para reintento', async () => {
  _resetMutexParaTests();
  const viejo = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const sbFetch = crearAlmacen({
    outbox: [{ manifiesto: 'A', estado_entrega: 'enviado', actualizado_en: viejo, payload: { trip_number: 'A' } }],
  });
  const cache = { viajes: { data: [] } };

  const r = await reconciliar({ cache, sbFetch, estancadoUmbralMs: 10 * 60 * 1000, ...depsConsolidacion() });

  assert.deepEqual(r.reabiertas, ['A']);
  const fila = await obtenerPorManifiesto('A', { sbFetch });
  assert.equal(fila.estado_entrega, 'pendiente');
});

test('reconciliar: no crea una segunda fila para un manifiesto que ya tiene outbox (evita duplicar)', async () => {
  _resetMutexParaTests();
  const cache = { viajes: { data: [{ trip_number: 'IN018108', license_plate: 'ABC123', driver_name: 'Juan', city_origin: 'Bogotá', city_destination: 'Medellín' }] } };
  const sbFetch = crearAlmacen({});
  await encolarCandidatos({ cache, sbFetch, ...depsConsolidacion() });

  _resetMutexParaTests();
  await reconciliar({ cache, sbFetch, ...depsConsolidacion() });

  assert.equal(sbFetch._tablas.manifiesto_sync_outbox.length, 1);
});
