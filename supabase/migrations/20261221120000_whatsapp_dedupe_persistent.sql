-- Tabela de idempotência para o processamento de mensagens do WhatsApp.
-- O Meta retransmite o webhook quando não recebe HTTP 200 em ~20s (até 3 vezes).
-- Esta tabela com PRIMARY KEY no message_id (wamid) garante que, mesmo
-- em cold start de edge function, retransmissões não resultam em inserts duplicados
-- de transactions, commitments, etc.

CREATE TABLE IF NOT EXISTS public.whatsapp_processed_messages (
  message_id text PRIMARY KEY,
  processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_wpm_processed_at
  ON public.whatsapp_processed_messages (processed_at);

ALTER TABLE public.whatsapp_processed_messages ENABLE ROW LEVEL SECURITY;

-- Sem policies para anon/authenticated: só service_role (edge functions) acessa.
