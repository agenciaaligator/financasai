-- Registra pedidos de usuarios que caem fora do escopo atual da Dona Wilma
-- (saldo-alvo, alerta por valor, transferencia, investimento, conta compartilhada).
-- Serve de input pro roadmap de features.

CREATE TABLE IF NOT EXISTS public.scope_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  request_type text NOT NULL CHECK (
    request_type IN (
      'saldo_alvo',
      'alerta_valor',
      'transferencia',
      'investimento',
      'conta_compartilhada',
      'categoria_wa_create',
      'outro'
    )
  ),
  user_message text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_scope_requests_user_created
  ON public.scope_requests (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_scope_requests_type_created
  ON public.scope_requests (request_type, created_at DESC);

ALTER TABLE public.scope_requests ENABLE ROW LEVEL SECURITY;

-- Usuario ve apenas os proprios pedidos
DROP POLICY IF EXISTS "Users read own scope_requests" ON public.scope_requests;
CREATE POLICY "Users read own scope_requests"
  ON public.scope_requests
  FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

-- Service role e admin podem ler tudo (via bypass RLS do service key)
-- Inserts vem do edge function com service role, nao precisa policy de insert
