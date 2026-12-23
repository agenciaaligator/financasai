import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const logStep = (step: string, details?: any) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[MERCADOPAGO-WEBHOOK] ${step}${detailsStr}`);
};

/**
 * Erro interno (nosso lado: DB, env var missing, bug).
 * Faz o webhook retornar 500 pro MP, que vai retentar a notificacao.
 * Erros do payload (parse ruim, external_reference invalido) NAO sao
 * InternalError — ja que MP retentar o mesmo payload malformado nao
 * resolve.
 */
class InternalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InternalError";
  }
}

/**
 * Valida a assinatura HMAC-SHA256 do webhook Mercado Pago.
 * Docs: https://www.mercadopago.com.br/developers/pt/docs/your-integrations/notifications/webhooks
 *
 * Formato esperado:
 *   Header x-signature: "ts=TIMESTAMP,v1=HASH"
 *   Header x-request-id: GUID
 *   Secret: setado em MERCADOPAGO_WEBHOOK_SECRET
 *
 * String a hashear: "id:DATA_ID;request-id:REQUEST_ID;ts:TS;"
 *
 * Se o secret NAO estiver configurado, loga aviso e deixa passar
 * (modo fallback pra nao quebrar producao enquanto a configuracao
 * nao e feita no dashboard do MP).
 */
async function validateMPSignature(
  req: Request,
  dataId: string
): Promise<{ ok: boolean; reason?: string }> {
  const secret = Deno.env.get("MERCADOPAGO_WEBHOOK_SECRET");

  if (!secret) {
    logStep("⚠️  MERCADOPAGO_WEBHOOK_SECRET nao configurado — sinatura NAO validada (modo fallback)");
    return { ok: true, reason: "no-secret-configured" };
  }

  const signatureHeader = req.headers.get("x-signature");
  const requestId = req.headers.get("x-request-id");

  if (!signatureHeader || !requestId) {
    return { ok: false, reason: "missing-headers" };
  }

  // Parse "ts=NNN,v1=HASH"
  const parts = signatureHeader.split(",").reduce((acc, p) => {
    const [k, v] = p.trim().split("=");
    if (k && v) acc[k] = v;
    return acc;
  }, {} as Record<string, string>);

  const ts = parts["ts"];
  const v1 = parts["v1"];

  if (!ts || !v1) {
    return { ok: false, reason: "malformed-signature-header" };
  }

  const manifest = `id:${dataId};request-id:${requestId};ts:${ts};`;

  // HMAC-SHA256 do manifest com o secret
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, encoder.encode(manifest));
  const sigHex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  if (sigHex !== v1) {
    return { ok: false, reason: "signature-mismatch" };
  }

  return { ok: true };
}

async function sendWhatsAppMessage(to: string, message: string): Promise<boolean> {
  const token = Deno.env.get("WHATSAPP_ACCESS_TOKEN");
  const phoneId = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID");
  if (!token || !phoneId) return false;
  const cleanTo = to.startsWith("+") ? to.substring(1) : to;
  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: cleanTo,
        type: "text",
        text: { body: message },
      }),
    });
    if (!res.ok) {
      logStep("WhatsApp API error", { status: res.status, body: await res.text() });
      return false;
    }
    return true;
  } catch (e) {
    logStep("WhatsApp send error", { error: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { persistSession: false } }
  );

  try {
    const body = await req.json();
    logStep("Webhook received", { type: body.type, action: body.action });

    // Mercado Pago sends different notification formats.
    // Checkout Pro / IPN: { type: "payment", data: { id: "123" } }
    // Webhooks v2: { action: "payment.created", data: { id: "123" } }
    let paymentId: string | null = null;

    if (body.data?.id) {
      paymentId = String(body.data.id);
    } else if (body.id && body.topic === "payment") {
      paymentId = String(body.id);
    }

    if (!paymentId) {
      logStep("Not a payment notification, ignoring");
      return new Response(JSON.stringify({ ok: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // --- Valida assinatura HMAC ANTES de qualquer trabalho caro ---
    const sig = await validateMPSignature(req, paymentId);
    if (!sig.ok) {
      logStep("❌ Assinatura MP invalida — request descartado", { reason: sig.reason });
      return new Response(JSON.stringify({ error: "invalid signature" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // --- Fetch payment details from Mercado Pago ---
    const mpToken = Deno.env.get("MERCADOPAGO_ACCESS_TOKEN");
    if (!mpToken) throw new InternalError("MERCADOPAGO_ACCESS_TOKEN not set");

    const paymentRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
      headers: { Authorization: `Bearer ${mpToken}` },
    });

    if (!paymentRes.ok) {
      logStep("Failed to fetch payment", { status: paymentRes.status });
      return new Response(JSON.stringify({ error: "Failed to fetch payment" }), {
        status: 200, // Return 200 so MP doesn't retry endlessly
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const payment = await paymentRes.json();
    // Nao logar external_reference aqui — contem email do usuario (LGPD).
    // Vai ser desserializado e os campos seguros logados logo abaixo.
    logStep("Payment fetched", { id: payment.id, status: payment.status });

    // Money went back to the payer — revoke the access it had granted.
    if (["refunded", "cancelled", "charged_back"].includes(payment.status)) {
      // Ending the period too: 'cancelled' alone still grants access until
      // current_period_end, which is wrong once the money has been returned.
      const revokedAt = new Date().toISOString();
      const { data: revoked } = await supabase
        .from("user_subscriptions")
        .update({ status: "cancelled", cancelled_at: revokedAt, current_period_end: revokedAt })
        .eq("mercadopago_subscription_id", String(paymentId))
        .select("user_id")
        .maybeSingle();

      if (revoked?.user_id) {
        const { data: isMasterUser } = await supabase
          .from("master_users")
          .select("user_id")
          .eq("user_id", revoked.user_id)
          .maybeSingle();

        const { data: currentRole } = await supabase
          .from("user_roles")
          .select("role")
          .eq("user_id", revoked.user_id)
          .maybeSingle();

        if (!isMasterUser && currentRole?.role !== "admin") {
          await supabase.from("user_roles").delete().eq("user_id", revoked.user_id);
          await supabase.from("user_roles").insert({ user_id: revoked.user_id, role: "free", expires_at: null });
        }
        logStep("Subscription revoked", { status: payment.status, userId: revoked.user_id });
      }

      return new Response(JSON.stringify({ ok: true, status: payment.status, revoked: !!revoked }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (payment.status !== "approved") {
      logStep("Payment not approved, skipping", { status: payment.status });
      return new Response(JSON.stringify({ ok: true, status: payment.status }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // --- Parse external_reference ---
    let refData: { userId: string; email: string; planId: string; cycle: string; referralCode: string | null };
    try {
      refData = JSON.parse(payment.external_reference);
    } catch {
      // Nao logar o raw aqui — pode conter dados sensiveis.
      logStep("Could not parse external_reference (invalid JSON)");
      return new Response(JSON.stringify({ error: "Invalid external_reference" }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { userId, planId, cycle, referralCode } = refData;
    logStep("Parsed reference", { userId, planId, cycle, referralCode });

    // --- Idempotency: check if already processed ---
    const { data: existingSub } = await supabase
      .from("user_subscriptions")
      .select("id, mercadopago_subscription_id")
      .eq("user_id", userId)
      .maybeSingle();

    if (existingSub?.mercadopago_subscription_id === String(paymentId)) {
      logStep("Payment already processed, skipping");
      return new Response(JSON.stringify({ ok: true, already_processed: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // --- Calculate subscription period ---
    const now = new Date();
    const periodEnd = new Date(now);
    if (cycle === "yearly") {
      periodEnd.setFullYear(periodEnd.getFullYear() + 1);
    } else {
      periodEnd.setMonth(periodEnd.getMonth() + 1);
    }

    // --- Activate subscription ---
    const { error: subError } = await supabase
      .from("user_subscriptions")
      .upsert(
        {
          user_id: userId,
          plan_id: planId,
          status: "active",
          billing_cycle: cycle,
          current_period_start: now.toISOString(),
          current_period_end: periodEnd.toISOString(),
          payment_gateway: "mercadopago",
          mercadopago_subscription_id: String(paymentId),
          stripe_subscription_id: null,
          stripe_customer_id: null,
          stripe_price_id: null,
          cancelled_at: null,
        },
        { onConflict: "user_id" }
      );

    if (subError) {
      logStep("Error upserting subscription", { error: subError.message });
      // Erro de DB → InternalError pra retornar 500 e MP retentar
      throw new InternalError(`DB upsert user_subscriptions failed: ${subError.message}`);
    }
    logStep("Subscription activated via Pix");

    // --- Update user role to premium ---
    const { data: isMasterUser } = await supabase
      .from("master_users")
      .select("user_id")
      .eq("user_id", userId)
      .maybeSingle();

    const { data: existingRole } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .maybeSingle();

    if (isMasterUser || existingRole?.role === "admin") {
      logStep("User is master/admin - preserving privileges");
    } else {
      await supabase.from("user_roles").delete().eq("user_id", userId);
      await supabase.from("user_roles").insert({ user_id: userId, role: "premium", expires_at: null });
      logStep("User role updated to premium");
    }

    // --- Affiliate commission (same logic as stripe-webhook) ---
    try {
      const { data: profile } = await supabase
        .from("profiles")
        .select("referral_code, email, phone_number")
        .eq("user_id", userId)
        .maybeSingle();

      const finalReferralCode = profile?.referral_code || referralCode;

      if (finalReferralCode) {
        const { data: affiliate } = await supabase
          .from("affiliates")
          .select("*")
          .eq("referral_code", finalReferralCode)
          .eq("active", true)
          .maybeSingle();

        if (affiliate) {
          const amountPaid = payment.transaction_amount ?? 0;
          const commissionValue = cycle === "yearly"
            ? affiliate.commission_value_yearly
            : affiliate.commission_value_monthly;
          const commissionAmount = affiliate.commission_type === "percent"
            ? Math.round(amountPaid * (Number(commissionValue) / 100) * 100) / 100
            : Number(commissionValue);

          const { data: plan } = await supabase
            .from("subscription_plans")
            .select("name")
            .eq("id", planId)
            .maybeSingle();

          const { error: refError } = await supabase
            .from("affiliate_referrals")
            .insert({
              affiliate_id: affiliate.id,
              referred_user_id: userId,
              referred_email: profile?.email || refData.email,
              plan_name: plan?.name ?? null,
              amount_paid: amountPaid,
              commission_amount: commissionAmount,
            });

          if (refError) {
            logStep("Affiliate referral insert skipped/failed", { error: refError.message });
          } else {
            logStep("Affiliate commission recorded", { affiliateId: affiliate.id, commissionAmount });
            if (affiliate.phone_number) {
              const planLabel = cycle === "yearly" ? "anual" : "mensal";
              await sendWhatsAppMessage(
                affiliate.phone_number,
                `🎉 Boa, ${affiliate.name}! Seu link de indicação (${affiliate.referral_code}) gerou uma nova venda ` +
                `(plano ${planLabel}, via Pix). Sua comissão de R$ ${commissionAmount.toFixed(2)} já está registrada. Continue divulgando! 💙`
              );
            }
          }
        }
      }
    } catch (e) {
      logStep("Affiliate commission error (non-blocking)", { error: e instanceof Error ? e.message : String(e) });
    }

    return new Response(JSON.stringify({ ok: true, userId, status: "activated" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const isInternal = error instanceof InternalError;
    logStep("ERROR", { message: msg, internal: isInternal });

    // Erro NOSSO (DB, env var, bug) → 500 pra MP retentar.
    // Erro do payload (JSON ruim, tipo nao esperado) → 200 pra MP nao
    // retentar o mesmo payload malformado.
    return new Response(JSON.stringify({ error: isInternal ? "internal error" : msg }), {
      status: isInternal ? 500 : 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
