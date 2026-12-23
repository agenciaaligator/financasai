// alert-watcher: edge function chamada por cron (pg_cron) a cada 5 minutos.
// Varre edge_function_errors buscando padroes criticos e dispara WhatsApp
// pro admin master quando necessario.
//
// Regra de disparo:
//   - 3+ erros do mesmo (integration, error_class) nos ultimos 10min
//   - NAO enviou ja um alerta do mesmo tipo nos ultimos 60min (dedupe)
//
// Resiliencia: nunca lanca excecao pra fora. Loga tudo no console.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.50.5";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

interface ErrorBucket {
  integration: string;
  error_class: string;
  operation: string | null;
  occurrences: number;
  last_seen: string;
  first_seen: string;
  affected_users: number;
}

async function sendWhatsAppAlert(
  phoneNumber: string,
  message: string
): Promise<{ ok: boolean; error?: string }> {
  const token = Deno.env.get("WHATSAPP_ACCESS_TOKEN");
  const phoneId = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID");
  if (!token || !phoneId) {
    return { ok: false, error: "WHATSAPP_ACCESS_TOKEN ou WHATSAPP_PHONE_NUMBER_ID nao configurado" };
  }

  try {
    const res = await fetch(
      `https://graph.facebook.com/v21.0/${phoneId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: phoneNumber,
          type: "text",
          text: { body: message },
        }),
        signal: AbortSignal.timeout(10000),
      }
    );
    if (!res.ok) {
      const txt = await res.text();
      return { ok: false, error: `${res.status}: ${txt.slice(0, 200)}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

function buildAlertMessage(b: ErrorBucket): string {
  const parts = [
    `🚨 *Alerta Dona Wilma*`,
    ``,
    `Integração: *${b.integration}*`,
    `Tipo de erro: *${b.error_class}*`,
    b.operation ? `Operação: ${b.operation}` : null,
    ``,
    `Ocorrências: *${b.occurrences}* nos últimos 10 min`,
    `Usuários afetados: ${b.affected_users}`,
    `Primeiro: ${new Date(b.first_seen).toLocaleString("pt-BR")}`,
    `Último: ${new Date(b.last_seen).toLocaleString("pt-BR")}`,
    ``,
    `Olha o painel admin ou os logs do Supabase Edge Functions.`,
  ].filter(Boolean);
  return parts.join("\n");
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  console.log("🔎 [alert-watcher] inicio");

  // 1) Busca buckets de erro criticos nos ultimos 10min
  const { data: buckets, error: bucketsErr } = await supabase
    .from("edge_function_errors")
    .select("integration, error_class, operation, created_at, user_id")
    .gte("created_at", new Date(Date.now() - 10 * 60 * 1000).toISOString());

  if (bucketsErr) {
    console.error("[alert-watcher] erro ao buscar erros:", bucketsErr);
    return new Response(JSON.stringify({ ok: false, error: bucketsErr.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  // Agrega por (integration, error_class)
  const groupMap = new Map<string, ErrorBucket>();
  for (const row of buckets ?? []) {
    const key = `${row.integration}|${row.error_class ?? "unknown"}`;
    const existing = groupMap.get(key);
    if (existing) {
      existing.occurrences += 1;
      if (row.created_at > existing.last_seen) existing.last_seen = row.created_at;
      if (row.created_at < existing.first_seen) existing.first_seen = row.created_at;
      if (row.user_id) existing.affected_users += 1;
    } else {
      groupMap.set(key, {
        integration: row.integration,
        error_class: row.error_class ?? "unknown",
        operation: row.operation ?? null,
        occurrences: 1,
        last_seen: row.created_at,
        first_seen: row.created_at,
        affected_users: row.user_id ? 1 : 0,
      });
    }
  }

  // Filtra so os criticos (3+)
  const critical = Array.from(groupMap.values()).filter((b) => b.occurrences >= 3);

  if (critical.length === 0) {
    console.log("✅ [alert-watcher] nenhum alerta critico");
    return new Response(JSON.stringify({ ok: true, alerts: 0 }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  // 2) Busca telefone do admin master (contato@aligator.com.br)
  const { data: masterRow, error: masterErr } = await supabase
    .from("profiles")
    .select("user_id, phone_number")
    .eq("email", "contato@aligator.com.br")
    .maybeSingle();

  if (masterErr || !masterRow?.phone_number) {
    console.warn("[alert-watcher] admin master nao encontrado ou sem phone:", masterErr);
    return new Response(JSON.stringify({ ok: false, error: "master sem phone_number" }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const adminPhone = masterRow.phone_number;
  const adminUserId = masterRow.user_id;

  // 3) Processa cada alerta critico — checa dedupe (60min) e dispara
  const results: Array<{ key: string; status: string; error?: string }> = [];

  for (const bucket of critical) {
    const dedupeKey = `${bucket.integration}|${bucket.error_class}`;

    // Checa se ja mandou mesmo alerta nos ultimos 60min
    const { data: recent } = await supabase
      .from("alert_notifications")
      .select("id")
      .eq("integration", bucket.integration)
      .eq("error_class", bucket.error_class)
      .gte("created_at", new Date(Date.now() - 60 * 60 * 1000).toISOString())
      .limit(1);

    if (recent && recent.length > 0) {
      console.log(`⏭️  [alert-watcher] dedupe: ${dedupeKey} ja alertado nos ultimos 60min`);
      results.push({ key: dedupeKey, status: "deduped" });
      continue;
    }

    const message = buildAlertMessage(bucket);
    const send = await sendWhatsAppAlert(adminPhone, message);

    // Registra no historico
    await supabase.from("alert_notifications").insert({
      integration: bucket.integration,
      error_class: bucket.error_class,
      occurrences: bucket.occurrences,
      affected_users: bucket.affected_users,
      message_sent: message,
      sent_to_phone: adminPhone,
      sent_to_user_id: adminUserId,
      delivery_status: send.ok ? "sent" : "failed",
      delivery_error: send.error ?? null,
    });

    results.push({
      key: dedupeKey,
      status: send.ok ? "sent" : "failed",
      error: send.error,
    });
  }

  console.log("✅ [alert-watcher] fim:", results);

  return new Response(JSON.stringify({ ok: true, alerts: results.length, results }), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
});
