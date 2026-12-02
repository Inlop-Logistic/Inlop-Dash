import { useState, useEffect, useCallback, useMemo } from "react";
import type { CumplidoRecord } from "../types";
import type { TabCumplidos } from "../constants";
import { REFRESH_INTERVAL_MS, tabCount } from "../constants";
import { listarCumplidos, type FiltrosCumplidos } from "../services/api";
import { useFiltrosComunes } from "@/hooks/useFiltrosComunes";

export function useCumplidos() {
  const [data, setData] = useState<CumplidoRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { busqueda, setBusqueda, fechaDesde, fechaHasta, setFechaRango, limpiarBase } = useFiltrosComunes();
  const [tabActivo, setTabActivo] = useState<TabCumplidos>("todos");
  const [lineaNegocioFiltro, setLineaNegocioFiltro] = useState("");
  const [clienteFiltro, setClienteFiltro] = useState("");
  const [pagina, setPagina] = useState(1);
  const [tamPagina, setTamPagina] = useState(50);
  const [panelId, setPanelId] = useState<string | null>(null);
  const [clientes] = useState<string[]>([]);
  const [tabCounts, setTabCounts] = useState<Record<string, number>>({});

  const filtros: FiltrosCumplidos = useMemo(() => ({
    page: pagina, pageSize: tamPagina, busqueda, desde: fechaDesde, hasta: fechaHasta,
    cliente: clienteFiltro, lineaNegocio: lineaNegocioFiltro, tab: tabActivo,
  }), [pagina, tamPagina, busqueda, fechaDesde, fechaHasta, clienteFiltro, lineaNegocioFiltro, tabActivo]);

  const cargar = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const result = await listarCumplidos(filtros);
      setData(result.data);
      setTotal(result.pagination.total);
      setTabCounts({ todos: result.pagination.total });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error al cargar cumplidos");
    } finally { setLoading(false); }
  }, [filtros]);

  useEffect(() => { setPagina(1); }, [busqueda, fechaDesde, fechaHasta, clienteFiltro, lineaNegocioFiltro, tabActivo, tamPagina]);
  useEffect(() => {
    const timer = setTimeout(() => { void cargar(); }, busqueda ? 300 : 0);
    return () => clearTimeout(timer);
  }, [cargar]);
  useEffect(() => {
    const id = setInterval(() => { void cargar(); }, REFRESH_INTERVAL_MS);
    return () => clearInterval(id);
  }, [cargar]);

  const filtradas = data;
  const paginadas = data;
  const totalPaginas = Math.max(1, Math.ceil(total / tamPagina));
  const kpis = useMemo(() => ({
    total, pendientes: data.filter(c => !c.fecha_cumplido).length,
    finalizados: data.filter(c => !!c.fecha_cumplido).length,
    cumplidos: data.filter(c => c.estado_documental === "aprobado").length,
    liquidados: data.filter(c => c.estado_documental === "listo_facturacion").length,
    facturados: 0,
  }), [data, total]);
  const hayFiltros = busqueda !== "" || fechaDesde !== "" || fechaHasta !== "" ||
    lineaNegocioFiltro !== "" || clienteFiltro !== "" || tabActivo !== "todos";
  const limpiarFiltros = useCallback(() => {
    limpiarBase(); setLineaNegocioFiltro(""); setClienteFiltro(""); setTabActivo("todos"); setPagina(1);
  }, [limpiarBase]);
  const panelCumplido = useMemo(() => panelId ? data.find(c => c.trip_number === panelId) ?? null : null, [panelId, data]);
  const getTabCount = (tabId: string) => tabCounts[tabId] ?? (tabId === tabActivo ? total : tabCount(data, tabId));


  // ── Limpiar todos los filtros ─────────────────────────────────────────────
  const hayFiltros =
    busqueda !== "" || fechaDesde !== "" || fechaHasta !== "" ||
    lineaNegocioFiltro !== "" || clienteFiltro !== "" || tabActivo !== "todos";

  const limpiarFiltros = useCallback(() => {
    limpiarBase();
    setLineaNegocioFiltro("");
    setClienteFiltro("");
    setTabActivo("todos");
    setPagina(1);
  }, [limpiarBase]);

  // ── Panel ─────────────────────────────────────────────────────────────────
  const panelCumplido = useMemo(
    () => (panelId ? (data.find(c => c.trip_number === panelId) ?? null) : null),
    [panelId, data],
  );

  const getTabCount = (tabId: string) => tabCount(data, tabId);

  return {
    data, loading, error,
    filtradas, paginadas, kpis, clientes,
    busqueda, setBusqueda,
    tabActivo, setTabActivo,
    lineaNegocioFiltro, setLineaNegocioFiltro,
    clienteFiltro, setClienteFiltro,
    fechaDesde, fechaHasta, setFechaRango,
    pagina, setPagina,
    tamPagina, setTamPagina,
    totalPaginas,
    hayFiltros, limpiarFiltros,
    panelId, setPanelId, panelCumplido,
    cargar, getTabCount,
  };
}
