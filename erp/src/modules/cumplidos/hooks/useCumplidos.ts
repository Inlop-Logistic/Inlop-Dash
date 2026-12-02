import { useState, useEffect, useCallback, useMemo } from "react";
import type { CumplidoRecord } from "../types";
import type { TabCumplidos } from "../constants";
import { REFRESH_INTERVAL_MS } from "../constants";
import { listarCumplidos, type FiltrosCumplidos } from "../services/api";
import { useFiltrosComunes } from "@/hooks/useFiltrosComunes";

type KpisServidor = { total:number; pendientes:number; finalizados:number; cumplidos:number; liquidados:number; facturados:number };

export function useCumplidos() {
  const [data, setData] = useState<CumplidoRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [clientes, setClientes] = useState<string[]>([]);
  const [tabCounts, setTabCounts] = useState<Record<string, number>>({});
  const [kpisServidor, setKpisServidor] = useState<KpisServidor>({ total:0, pendientes:0, finalizados:0, cumplidos:0, liquidados:0, facturados:0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { busqueda, setBusqueda, fechaDesde, fechaHasta, setFechaRango, limpiarBase } = useFiltrosComunes();
  const [tabActivo, setTabActivo] = useState<TabCumplidos>("todos");
  const [lineaNegocioFiltro, setLineaNegocioFiltro] = useState("");
  const [clienteFiltro, setClienteFiltro] = useState("");
  const [pagina, setPagina] = useState(1);
  const [tamPagina, setTamPagina] = useState(50);
  const [panelId, setPanelId] = useState<string | null>(null);
  const [panelRemoto, setPanelRemoto] = useState<CumplidoRecord | null>(null);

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
      setClientes(result.clientes ?? []);
      setTabCounts(result.tabCounts ?? {});
      setKpisServidor(result.kpis);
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

  const totalPaginas = Math.max(1, Math.ceil(total / tamPagina));
  const kpis = kpisServidor;
  const hayFiltros = busqueda !== "" || fechaDesde !== "" || fechaHasta !== "" ||
    lineaNegocioFiltro !== "" || clienteFiltro !== "" || tabActivo !== "todos";
  const limpiarFiltros = useCallback(() => {
    limpiarBase(); setLineaNegocioFiltro(""); setClienteFiltro(""); setTabActivo("todos"); setPagina(1);
  }, [limpiarBase]);
  const panelEnPagina = useMemo(() => panelId ? data.find(c => c.trip_number === panelId) ?? null : null, [panelId, data]);
  useEffect(() => {
    if (!panelId || panelEnPagina) { setPanelRemoto(null); return; }
    let cancelado = false;
    void listarCumplidos({
      page: 1, pageSize: 10, busqueda: panelId, desde: "", hasta: "",
      cliente: "", lineaNegocio: "", tab: "todos",
    }).then(result => {
      if (!cancelado) setPanelRemoto(result.data.find(c => c.trip_number === panelId) ?? null);
    }).catch(() => { if (!cancelado) setPanelRemoto(null); });
    return () => { cancelado = true; };
  }, [panelId, panelEnPagina]);
  const panelCumplido = panelEnPagina ?? panelRemoto;
  const getTabCount = (tabId: string) => tabId === "todos" ? (tabCounts.todos ?? kpisServidor.total) : (tabCounts[tabId] ?? 0);

  return {
    data, loading, error, filtradas: data, paginadas: data, kpis, clientes,
    total, busqueda, setBusqueda, tabActivo, setTabActivo,
    lineaNegocioFiltro, setLineaNegocioFiltro, clienteFiltro, setClienteFiltro,
    fechaDesde, fechaHasta, setFechaRango, pagina, setPagina, tamPagina, setTamPagina,
    totalPaginas, hayFiltros, limpiarFiltros, panelId, setPanelId, panelCumplido,
    cargar, getTabCount,
  };
}
