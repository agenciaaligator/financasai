import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import Stripe from "https://esm.sh/stripe@18.5.0";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, stripe-signature",
};

const logStep = (step: string, details?: any) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : '';
  console.log(`[STRIPE-WEBHOOK] ${step}${detailsStr}`);
};

async function sendWhatsAppMessage(to: string, message: string): Promise<boolean> {
  const token = Deno.env.get("WHATSAPP_ACCESS_TOKEN");
  const phoneId = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID");
  if (!token || !phoneId) {
    console.error("[STRIPE-WEBHOOK] WhatsApp credentials missing, skipping affiliate notification");
    return false;
  }
  const cleanTo = to.startsWith("+") ? to.substring(1) : to;
  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: cleanTo,
        type: "text",
        text: { body: message },
      }),
    });
    if (!res.ok) {
      console.error("[STRIPE-WEBHOOK] WhatsApp API error:", res.status, await res.text());
      return false;
    }
    return true;
  } catch (e) {
    console.error("[STRIPE-WEBHOOK] WhatsApp send error:", e);
    return false;
  }
}

async function handleCheckoutCompleted(
  supabaseAdmin: any,
  stripe: any,
  session: any
) {
  const subscriptionId = session.subscription as string;
  const customerEmail = (session.customer_email || session.customer_details?.email || '').toLowerCase().trim();
  const clientReferenceId = session.client_reference_id;
  const stripeCustomerId = session.customer as string;

  logStep("Processing checkout session", { 
    sessionId: session.id, 
    email: customerEmail,
    clientReferenceId,
    customerId: stripeCustomerId
  });

  if (!subscriptionId) {
    logStep("No subscription ID - one-time payment?");
    return { success: true, message: "No subscription to process" };
  }

  // ========== IDEMPOTENCY CHECK ==========
  const { data: existingSub } = await supabaseAdmin
    .from('user_subscriptions')
    .select('id, user_id')
    .eq('stripe_subscription_id', subscriptionId)
    .maybeSingle();

  if (existingSub) {
    logStep("IDEMPOTENT: Subscription already processed", { subscriptionId, userId: existingSub.user_id });
    return { success: true, skipped: true, userId: existingSub.user_id };
  }

  // ========== FIND USER ==========
  let userId: string | null = null;

  // Priority 1: client_reference_id (set by our create-checkout)
  if (clientReferenceId) {
    const { data: userData } = await supabaseAdmin.auth.admin.getUserById(clientReferenceId);
    if (userData?.user) {
      userId = userData.user.id;
      logStep("User found via client_reference_id", { userId });
    }
  }

  // Priority 2: email lookup
  if (!userId && customerEmail) {
    const { data: existingUserData } = await supabaseAdmin.auth.admin.getUserByEmail(customerEmail);
    if (existingUserData?.user) {
      userId = existingUserData.user.id;
      logStep("User found via email", { userId, email: customerEmail });
    }
  }

  if (!userId) {
    logStep("ERROR: No user found for checkout", { email: customerEmail, clientReferenceId });
    throw new Error(`No user found for checkout. Email: ${customerEmail}, clientReferenceId: ${clientReferenceId}`);
  }

  // ========== CHECK EXISTING SUBSCRIPTION ==========
  const { data: userSub } = await supabaseAdmin
    .from('user_subscriptions')
    .select('id, status, stripe_customer_id')
    .eq('user_id', userId)
    .maybeSingle();

  if (userSub?.status === 'active') {
    logStep("User already has active subscription - updating stripe_customer_id only", { userId });
    if (userSub.stripe_customer_id !== stripeCustomerId) {
      await supabaseAdmin
        .from('user_subscriptions')
        .update({ stripe_customer_id: stripeCustomerId })
        .eq('id', userSub.id);
    }
    return { success: true, userId, alreadyActive: true };
  }

  // ========== SUBSCRIPTION SETUP ==========
  const subscription = await stripe.subscriptions.retrieve(subscriptionId, {
    expand: ['latest_invoice']
  }) as any;

  const priceId = subscription.items.data[0]?.price.id;
  const billingCycle = subscription.items.data[0]?.price.recurring?.interval === 'year' ? 'yearly' : 'monthly';

  const periodStart = subscription.current_period_start || subscription.billing_cycle_anchor || subscription.created;
  let periodEnd = subscription.current_period_end;
  
  if (!periodEnd && periodStart) {
    const latestInvoice = subscription.latest_invoice;
    if (latestInvoice && latestInvoice.period_end) {
      periodEnd = latestInvoice.period_end;
    } else {
      const interval = subscription.items?.data?.[0]?.price?.recurring?.interval;
      const startDate = new Date(periodStart * 1000);
      if (interval === 'year') {
        startDate.setFullYear(startDate.getFullYear() + 1);
      } else {
        startDate.setMonth(startDate.getMonth() + 1);
      }
      periodEnd = Math.floor(startDate.getTime() / 1000);
    }
  }

  const currentPeriodStartISO = periodStart && typeof periodStart === 'number'
    ? new Date(periodStart * 1000).toISOString()
    : new Date().toISOString();
  const currentPeriodEndISO = periodEnd && typeof periodEnd === 'number'
    ? new Date(periodEnd * 1000).toISOString()
    : null;

  // Find matching plan
  let planId: string | null = null;
  const { data: plan } = await supabaseAdmin
    .from('subscription_plans')
    .select('*')
    .or(`stripe_price_id_monthly.eq.${priceId},stripe_price_id_yearly.eq.${priceId}`)
    .maybeSingle();

  if (plan) {
    planId = plan.id;
  } else {
    logStep("WARNING: No matching plan for priceId, using fallback");
    const { data: fallbackPlan } = await supabaseAdmin
      .from('subscription_plans')
      .select('id')
      .eq('role', 'premium')
      .eq('is_active', true)
      .limit(1)
      .maybeSingle();
    planId = fallbackPlan?.id;
  }

  logStep("Subscription details", { subscriptionId, priceId, billingCycle, planFound: !!planId });

  if (planId) {
    const { error: subError } = await supabaseAdmin
      .from('user_subscriptions')
      .upsert({
        user_id: userId,
        plan_id: planId,
        stripe_subscription_id: subscriptionId,
        stripe_customer_id: stripeCustomerId,
        stripe_price_id: priceId,
        status: subscription.status === 'active' || subscription.status === 'trialing' ? 'active' : subscription.status,
        billing_cycle: billingCycle,
        current_period_start: currentPeriodStartISO,
        current_period_end: currentPeriodEndISO,
        payment_gateway: 'stripe',
        cancelled_at: null,
      }, { onConflict: 'user_id' });

    if (subError) {
      logStep("Error upserting subscription", { error: subError.message });
      // Re-throw so the webhook returns 500 and Stripe retries. Returning 200
      // silently here would leave the user paid but without an active subscription.
      throw new Error(`Failed to upsert user_subscriptions: ${subError.message}`);
    }
    logStep("Subscription created/updated successfully");
  }

  // ========== ROLE UPDATE (with master/admin protection) ==========
  const { data: isMasterUser } = await supabaseAdmin
    .from('master_users')
    .select('user_id')
    .eq('user_id', userId)
    .maybeSingle();

  const { data: existingRole } = await supabaseAdmin
    .from('user_roles')
    .select('role')
    .eq('user_id', userId)
    .maybeSingle();

  if (isMasterUser || existingRole?.role === 'admin') {
    logStep("User is master/admin - preserving privileges");
  } else {
    await supabaseAdmin.from('user_roles').delete().eq('user_id', userId);
    await supabaseAdmin.from('user_roles').insert({ user_id: userId, role: 'premium', expires_at: null });
    logStep("User role updated to premium");
  }

  // ========== COMISSAO DE AFILIADO (1o pagamento apenas) ==========
  try {
    const { data: profile } = await supabaseAdmin
      .from('profiles')
      .select('referral_code, email')
      .eq('user_id', userId)
      .maybeSingle();

    // Fallback: se a escrita não-bloqueante em profiles.referral_code (feita no
    // signup) não completou a tempo, usa o metadata gravado direto no Stripe
    // via create-checkout como segunda fonte da verdade.
    const referralCode = profile?.referral_code || (subscription.metadata?.referral_code as string | undefined);

    if (referralCode) {
      const { data: affiliate } = await supabaseAdmin
        .from('affiliates')
        .select('*')
        .eq('referral_code', referralCode)
        .eq('active', true)
        .maybeSingle();

      if (affiliate) {
        const unitAmountCents = subscription.items?.data?.[0]?.price?.unit_amount ?? 0;
        const amountPaid = unitAmountCents / 100;
        const commissionValue = billingCycle === 'yearly'
          ? affiliate.commission_value_yearly
          : affiliate.commission_value_monthly;
        const commissionAmount = affiliate.commission_type === 'percent'
          ? Math.round(amountPaid * (Number(commissionValue) / 100) * 100) / 100
          : Number(commissionValue);

        const { error: refError } = await supabaseAdmin
          .from('affiliate_referrals')
          .insert({
            affiliate_id: affiliate.id,
            referred_user_id: userId,
            referred_email: profile.email,
            plan_name: plan?.name ?? null,
            amount_paid: amountPaid,
            commission_amount: commissionAmount,
          });

        if (refError) {
          // Violação de unicidade (referred_user_id) = já processado antes, ignora.
          logStep("Affiliate referral insert skipped/failed", { error: refError.message });
        } else {
          logStep("Affiliate commission recorded", { affiliateId: affiliate.id, commissionAmount });

          if (affiliate.phone_number) {
            const planLabel = billingCycle === 'yearly' ? 'anual' : 'mensal';
            await sendWhatsAppMessage(
              affiliate.phone_number,
              `🎉 Boa, ${affiliate.name}! Seu link de indicação (${affiliate.referral_code}) gerou uma nova venda ` +
              `(plano ${planLabel}). Sua comissão de R$ ${commissionAmount.toFixed(2)} já está registrada e será paga em breve. Continue divulgando! 💙`
            );
          }
        }
      }
    }
  } catch (e) {
    // Nunca deve derrubar o fluxo principal de pagamento por causa da comissao.
    logStep("Affiliate commission error (non-blocking)", { error: e instanceof Error ? e.message : String(e) });
  }

  return { success: true, userId, alreadyActive: false };
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabaseAdmin = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { persistSession: false } }
  );

  try {
    logStep("Webhook received");

    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
    const webhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET");
    
    if (!stripeKey) throw new Error("STRIPE_SECRET_KEY is not set");
    if (!webhookSecret) {
      logStep("CRITICAL: STRIPE_WEBHOOK_SECRET not configured - refusing to process");
      return new Response(JSON.stringify({ error: "Webhook secret not configured" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    
    const stripe = new Stripe(stripeKey, { apiVersion: "2025-08-27.basil" });
    
    const body = await req.text();
    const signature = req.headers.get("stripe-signature");
    
    if (!signature) {
      logStep("SECURITY: Request rejected - missing stripe-signature header");
      return new Response(JSON.stringify({ error: "Missing signature" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    
    let event: Stripe.Event;
    try {
      event = await stripe.webhooks.constructEventAsync(body, signature, webhookSecret);
      logStep("Webhook signature verified");
    } catch (err) {
      logStep("SECURITY: Webhook signature verification failed", { error: err.message });
      return new Response(JSON.stringify({ error: "Invalid signature" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    logStep("Event type", { type: event.type });

    // ========== checkout.session.completed ==========
    if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;
      const result = await handleCheckoutCompleted(supabaseAdmin, stripe, session);
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ========== customer.subscription.updated ==========
    if (event.type === "customer.subscription.updated") {
      const subscription = event.data.object as Stripe.Subscription;
      logStep("Processing subscription update", { subscriptionId: subscription.id, status: subscription.status });

      const isEffectivelyActive =
        subscription.status === 'active' || subscription.status === 'trialing';
      const normalizedStatus = isEffectivelyActive ? 'active' : subscription.status;

      const { error } = await supabaseAdmin
        .from('user_subscriptions')
        .update({
          status: normalizedStatus,
          current_period_start: subscription.current_period_start
            ? new Date(subscription.current_period_start * 1000).toISOString()
            : new Date().toISOString(),
          current_period_end: subscription.current_period_end
            ? new Date(subscription.current_period_end * 1000).toISOString()
            : null,
          cancel_at_period_end: subscription.cancel_at_period_end,
        })
        .eq('stripe_subscription_id', subscription.id);

      if (error) logStep("Error updating subscription", { error: error.message });
      else logStep("Subscription updated successfully");

      // ========== ROLE SYNC (quando status muda pra algo nao-ativo) ==========
      // Se o Stripe mandou incomplete_expired, unpaid, canceled, past_due etc,
      // precisamos baixar o role pra 'free' (antes o deleted era o unico que
      // fazia isso — e tem casos que nunca chega o .deleted, so o .updated).
      // Master/admin continuam protegidos; past_due respeita o grace period
      // (3 dias) ja implementado no front/agent, entao mantemos premium ate
      // o periodo expirar via check periodico — aqui so tratamos unpaid/
      // incomplete_expired/canceled como downgrade imediato.
      const downgradeStatuses = ['canceled', 'cancelled', 'unpaid', 'incomplete_expired'];
      if (!isEffectivelyActive && downgradeStatuses.includes(subscription.status)) {
        logStep('Subscription status indicates revocation, syncing role', { status: subscription.status });

        const { data: sub } = await supabaseAdmin
          .from('user_subscriptions')
          .select('user_id')
          .eq('stripe_subscription_id', subscription.id)
          .maybeSingle();

        if (sub?.user_id) {
          const { data: isMaster } = await supabaseAdmin
            .from('master_users')
            .select('user_id')
            .eq('user_id', sub.user_id)
            .maybeSingle();

          const { data: currentRole } = await supabaseAdmin
            .from('user_roles')
            .select('role')
            .eq('user_id', sub.user_id)
            .maybeSingle();

          if (!isMaster && currentRole?.role !== 'admin') {
            await supabaseAdmin
              .from('user_roles')
              .update({ role: 'free' })
              .eq('user_id', sub.user_id);
            logStep('User role reverted to free via subscription.updated');
          } else {
            logStep('User is master/admin — role NOT changed');
          }
        }
      }

      // Caso oposto: usuario voltou pra active (ex: pagou unpaid). Promove
      // de volta pra premium se nao for master/admin (idempotente).
      if (isEffectivelyActive) {
        const { data: sub } = await supabaseAdmin
          .from('user_subscriptions')
          .select('user_id')
          .eq('stripe_subscription_id', subscription.id)
          .maybeSingle();

        if (sub?.user_id) {
          const { data: isMaster } = await supabaseAdmin
            .from('master_users')
            .select('user_id')
            .eq('user_id', sub.user_id)
            .maybeSingle();

          const { data: currentRole } = await supabaseAdmin
            .from('user_roles')
            .select('role')
            .eq('user_id', sub.user_id)
            .maybeSingle();

          if (!isMaster && currentRole?.role !== 'admin' && currentRole?.role !== 'premium') {
            await supabaseAdmin
              .from('user_roles')
              .update({ role: 'premium' })
              .eq('user_id', sub.user_id);
            logStep('User role restored to premium via subscription.updated');
          }
        }
      }

      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ========== customer.subscription.deleted ==========
    if (event.type === "customer.subscription.deleted") {
      const subscription = event.data.object as Stripe.Subscription;
      logStep("Processing subscription cancellation", { subscriptionId: subscription.id });

      await supabaseAdmin
        .from('user_subscriptions')
        .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
        .eq('stripe_subscription_id', subscription.id);

      const { data: sub } = await supabaseAdmin
        .from('user_subscriptions')
        .select('user_id')
        .eq('stripe_subscription_id', subscription.id)
        .single();

      if (sub?.user_id) {
        const { data: isMaster } = await supabaseAdmin
          .from('master_users')
          .select('user_id')
          .eq('user_id', sub.user_id)
          .maybeSingle();
        
        const { data: currentRole } = await supabaseAdmin
          .from('user_roles')
          .select('role')
          .eq('user_id', sub.user_id)
          .maybeSingle();

        if (!isMaster && currentRole?.role !== 'admin') {
          await supabaseAdmin
            .from('user_roles')
            .update({ role: 'free' })
            .eq('user_id', sub.user_id);
          logStep("User role reverted to free");
        }
      }

      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ========== invoice.paid ==========
    if (event.type === "invoice.paid") {
      const invoice = event.data.object as Stripe.Invoice;
      const subscriptionId = invoice.subscription as string;
      
      logStep("Processing invoice paid", { invoiceId: invoice.id, subscriptionId });

      if (subscriptionId) {
        const { data: sub, error } = await supabaseAdmin
          .from('user_subscriptions')
          .update({ status: 'active' })
          .eq('stripe_subscription_id', subscriptionId)
          .select('user_id')
          .maybeSingle();

        if (!error && sub?.user_id) {
          const { data: isMaster } = await supabaseAdmin
            .from('master_users')
            .select('user_id')
            .eq('user_id', sub.user_id)
            .maybeSingle();

          const { data: currentRole } = await supabaseAdmin
            .from('user_roles')
            .select('role')
            .eq('user_id', sub.user_id)
            .maybeSingle();

          if (!isMaster && currentRole?.role !== 'admin') {
            await supabaseAdmin.from('user_roles').delete().eq('user_id', sub.user_id);
            await supabaseAdmin.from('user_roles').insert({ user_id: sub.user_id, role: 'premium', expires_at: null });
            logStep("User role restored to premium after payment");
          }
        }
      }

      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ========== invoice.payment_failed ==========
    if (event.type === "invoice.payment_failed") {
      const invoice = event.data.object as Stripe.Invoice;
      const subscriptionId = invoice.subscription as string;
      
      logStep("Processing invoice payment failed", { invoiceId: invoice.id, subscriptionId });

      if (subscriptionId) {
        await supabaseAdmin
          .from('user_subscriptions')
          .update({ status: 'past_due' })
          .eq('stripe_subscription_id', subscriptionId);
        logStep("Subscription marked as past_due");
      }

      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ========== charge.refunded ==========
    // Stripe never cancels a subscription because of a refund, so a refunded
    // customer would otherwise keep access and keep being billed.
    if (event.type === "charge.refunded") {
      const charge = event.data.object as Stripe.Charge;

      if (charge.amount_refunded < charge.amount) {
        logStep("Partial refund - keeping subscription", { chargeId: charge.id });
        return new Response(JSON.stringify({ success: true, partial: true }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const invoiceId = charge.invoice as string | null;
      if (!invoiceId) {
        logStep("Refunded charge has no invoice - not a subscription payment");
        return new Response(JSON.stringify({ success: true, skipped: true }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const invoice = await stripe.invoices.retrieve(invoiceId) as any;
      const subscriptionId = invoice.subscription as string | null;

      if (!subscriptionId) {
        logStep("Refunded invoice has no subscription", { invoiceId });
        return new Response(JSON.stringify({ success: true, skipped: true }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Stop future billing. Already-cancelled subscriptions throw; that's fine.
      try {
        await stripe.subscriptions.cancel(subscriptionId);
        logStep("Stripe subscription cancelled after refund", { subscriptionId });
      } catch (e) {
        logStep("Could not cancel subscription (may already be cancelled)", {
          subscriptionId,
          error: e instanceof Error ? e.message : String(e),
        });
      }

      // Ending the period as well: 'cancelled' on its own still grants access
      // until current_period_end, which is wrong once the money went back.
      const revokedAt = new Date().toISOString();
      const { data: revoked } = await supabaseAdmin
        .from('user_subscriptions')
        .update({ status: 'cancelled', cancelled_at: revokedAt, current_period_end: revokedAt })
        .eq('stripe_subscription_id', subscriptionId)
        .select('user_id')
        .maybeSingle();

      if (revoked?.user_id) {
        const { data: isMaster } = await supabaseAdmin
          .from('master_users')
          .select('user_id')
          .eq('user_id', revoked.user_id)
          .maybeSingle();

        const { data: currentRole } = await supabaseAdmin
          .from('user_roles')
          .select('role')
          .eq('user_id', revoked.user_id)
          .maybeSingle();

        if (!isMaster && currentRole?.role !== 'admin') {
          await supabaseAdmin.from('user_roles').delete().eq('user_id', revoked.user_id);
          await supabaseAdmin.from('user_roles').insert({ user_id: revoked.user_id, role: 'free', expires_at: null });
        }
        logStep("Access revoked after refund", { userId: revoked.user_id });
      }

      return new Response(JSON.stringify({ success: true, revoked: !!revoked }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Unhandled event
    logStep("Unhandled event type", { type: event.type });
    return new Response(JSON.stringify({ received: true }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logStep("ERROR in stripe-webhook", { message: errorMessage });
    return new Response(JSON.stringify({ error: errorMessage }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
