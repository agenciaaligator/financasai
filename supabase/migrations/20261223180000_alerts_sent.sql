-- Tabela de alertas enviados pro admin via WhatsApp.
-- Objetivo: deduplicar alertas — nao mandar o mesmo alerta multiplas vezes
-- em 1h. Permite auditoria tambem (quando o admin foi avisado).

CREATE TABLE IF NOT EXISTS public.alert_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),

  -- Chave logica: integration + error_class juntas identificam o "tipo" de alerta
  integration text NOT NULL,
  error_class text NOT NULL,

  -- Resumo do que foi enviado
  occurrences int NOT NULL,
  affected_users int,
  message_sent text,

  -- Pra quem foi
  sent_to_phone text,
  sent_to_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,

  -- Status do envio
  delivery_status text DEFAULT 'sent',  -- sent | failed
  delivery_error text
);

CREATE INDEX IF NOT EXISTS idx_alert_notif_dedupe
  ON public.alert_notifications (integration, error_class, created_at DESC);

ALTER TABLE public.alert_notifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins read alert_notifications" ON public.alert_notifications;
CREATE POLICY "Admins read alert_notifications"
  ON public.alert_notifications
  FOR SELECT
  TO authenticated
  USING (
    has_role(auth.uid(), 'admin'::app_role)
    OR is_master_user(auth.uid())
  );

-- Service role bypassa RLS pra inserir.

COMMENT ON TABLE public.alert_notifications IS
  'Alertas de erro enviados ao admin via WhatsApp. Usada pra deduplicar (nao mandar 2x o mesmo tipo em 1h) e auditar historico de alertas.';
