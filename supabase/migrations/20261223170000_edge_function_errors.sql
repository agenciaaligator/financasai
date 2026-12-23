-- Tabela de logs de erros das edge functions.
-- Objetivo: ter visibilidade sobre falhas em tempo real sem ter que abrir
-- Supabase Edge Logs toda hora. Permite alertas e dashboard admin.
--
-- Uso tipico: toda falha de OCR, Gemini, Meta API, OpenAI, etc. e inserida
-- aqui. Erros criticos (3+ em 10min do mesmo tipo) disparam WhatsApp pro admin.

CREATE TABLE IF NOT EXISTS public.edge_function_errors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),

  -- Qual funcao e qual integracao externa
  function_name text NOT NULL,       -- ex: 'whatsapp-agent'
  integration text NOT NULL,         -- ex: 'gemini-vision', 'gemini-nlp', 'meta-api', 'openai'
  operation text,                    -- ex: 'ocr-nota-fiscal', 'parse-mensagem', 'send-whatsapp'

  -- Contexto do erro
  error_class text,                  -- ex: 'timeout', 'rate-limit', 'auth', '4xx', '5xx', 'network'
  error_message text,                -- mensagem completa do erro
  http_status int,                   -- quando aplicavel
  duration_ms int,                   -- quanto tempo a chamada durou antes de falhar

  -- A quem afetou (sem travar: se nao souber, deixa null)
  user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  phone_number text,

  -- Para correlacionar com logs do Supabase
  request_id text,

  -- Extras livres (modelo usado, tentativa no, etc)
  metadata jsonb DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_efe_created_at ON public.edge_function_errors (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_efe_integration_class ON public.edge_function_errors (integration, error_class, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_efe_user ON public.edge_function_errors (user_id, created_at DESC) WHERE user_id IS NOT NULL;

-- RLS: so service role escreve, admins leem.
ALTER TABLE public.edge_function_errors ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins read edge_function_errors" ON public.edge_function_errors;
CREATE POLICY "Admins read edge_function_errors"
  ON public.edge_function_errors
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_roles ur
      WHERE ur.user_id = auth.uid()
        AND ur.role IN ('admin', 'master')
    )
  );

-- Service role bypassa RLS, nao precisa policy de INSERT.

-- View util: erros das ultimas 24h agregados por integracao + classe
CREATE OR REPLACE VIEW public.edge_errors_recent AS
SELECT
  integration,
  error_class,
  operation,
  count(*) AS occurrences,
  min(created_at) AS first_seen,
  max(created_at) AS last_seen,
  count(DISTINCT user_id) AS affected_users,
  round(avg(duration_ms)) AS avg_duration_ms
FROM public.edge_function_errors
WHERE created_at > now() - INTERVAL '24 hours'
GROUP BY integration, error_class, operation
ORDER BY occurrences DESC;

GRANT SELECT ON public.edge_errors_recent TO authenticated;

-- RPC pra inserir erro (edge function chama via rpc em vez de insert direto,
-- pra a assinatura ficar explicita e nao vazar schema).
CREATE OR REPLACE FUNCTION public.log_edge_error(
  p_function_name text,
  p_integration text,
  p_operation text DEFAULT NULL,
  p_error_class text DEFAULT NULL,
  p_error_message text DEFAULT NULL,
  p_http_status int DEFAULT NULL,
  p_duration_ms int DEFAULT NULL,
  p_user_id uuid DEFAULT NULL,
  p_phone_number text DEFAULT NULL,
  p_request_id text DEFAULT NULL,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_id uuid;
BEGIN
  INSERT INTO public.edge_function_errors (
    function_name, integration, operation,
    error_class, error_message, http_status, duration_ms,
    user_id, phone_number, request_id, metadata
  ) VALUES (
    p_function_name, p_integration, p_operation,
    p_error_class, p_error_message, p_http_status, p_duration_ms,
    p_user_id, p_phone_number, p_request_id, p_metadata
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.log_edge_error FROM public;
GRANT EXECUTE ON FUNCTION public.log_edge_error TO service_role;

COMMENT ON TABLE public.edge_function_errors IS
  'Log centralizado de erros de edge functions. Preenchido via RPC log_edge_error pelas edges. Admin ve em /admin/health.';
