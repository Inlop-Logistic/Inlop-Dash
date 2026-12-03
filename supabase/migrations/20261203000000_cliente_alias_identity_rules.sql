-- Identity Rules used by services/customerResolver.js and the Customer Workspace.
-- The legacy SQL definition existed under /sql but was not part of the ordered
-- Supabase migrations, leaving the runtime querying a missing PostgREST table.
CREATE TABLE IF NOT EXISTS public.cliente_alias (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  empresa_cliente_id uuid        NOT NULL REFERENCES public.empresas_cliente(id),
  nombre_raw         text        NOT NULL,
  nombre_normalizado text        NOT NULL,
  integracion        text        NOT NULL DEFAULT 'controlt',
  creado_via         text        NOT NULL DEFAULT 'merge',
  activo             boolean     NOT NULL DEFAULT true,
  observacion        text,
  creado_en          timestamptz NOT NULL DEFAULT now(),
  creado_por         text
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ca_nombre_integracion_activo
  ON public.cliente_alias (nombre_normalizado, integracion)
  WHERE activo = true;

CREATE INDEX IF NOT EXISTS idx_ca_empresa
  ON public.cliente_alias (empresa_cliente_id);

-- La tabla se consulta y modifica exclusivamente desde el backend con service_role.
-- Sin políticas para anon/authenticated: el cliente no accede directamente.
ALTER TABLE public.cliente_alias ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE public.cliente_alias IS
  'Mapeo N:1 de nombres externos de integraciones hacia empresas_cliente.';
