import Stripe from "stripe";
import { AuditLog, Client, IClient, StripeEvent } from "../models";
import { StripeEventOutcome } from "../models/stripeEvent.model";
import { stripeService } from "./stripe.service";
import { stripeCobrosService } from "./stripe.cobros.service";

interface ChargeContext {
  stripeChargeId: string | null;
  stripeCustomerId: string | null;
  invoiceIdHint?: string;
  clientIdHint?: string;
  amount: number;
  currency: string;
  paidAt: Date;
  description?: string;
  receiptUrl?: string;
}

/**
 * El resultado siempre se persiste en StripeEvent SALVO cuando el procesamiento
 * revienta: ahí no se guarda nada y se responde 5xx para que Stripe reintente.
 */
async function record(
  event: Stripe.Event,
  outcome: StripeEventOutcome,
  detail?: string,
  extra?: { stripeChargeId?: string; paymentId?: unknown; motivo?: string; clientId?: unknown; stripeCustomerId?: string | null }
) {
  try {
    await StripeEvent.create({
      eventId: event.id,
      type: event.type,
      outcome,
      detail,
      stripeChargeId: extra?.stripeChargeId,
      paymentId: extra?.paymentId,
      motivo: extra?.motivo ?? null,
      clientId: extra?.clientId ?? null,
      stripeCustomerId: extra?.stripeCustomerId ?? null,
      processedAt: new Date(),
    });
  } catch (error) {
    // Índice único: otro worker ya registró este evento. No es un error.
    console.error("[stripe] No se pudo registrar el evento:", error);
  }
  return { eventId: event.id, outcome, detail };
}

async function contextFromCheckoutSession(session: Stripe.Checkout.Session): Promise<ChargeContext | null> {
  if (session.payment_status !== "paid") return null;

  const paymentIntentId =
    typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;

  return {
    stripeChargeId: paymentIntentId
      ? await stripeService.getChargeIdFromPaymentIntent(paymentIntentId)
      : null,
    stripeCustomerId: typeof session.customer === "string" ? session.customer : session.customer?.id || null,
    invoiceIdHint: session.metadata?.invoiceId,
    clientIdHint: session.metadata?.clientId,
    amount: (session.amount_total || 0) / 100,
    currency: (session.currency || "usd").toUpperCase(),
    paidAt: new Date(session.created * 1000),
  };
}

function contextFromCharge(charge: Stripe.Charge): ChargeContext | null {
  if (!charge.paid || charge.refunded) return null;

  return {
    stripeChargeId: charge.id,
    stripeCustomerId: typeof charge.customer === "string" ? charge.customer : charge.customer?.id || null,
    invoiceIdHint: charge.metadata?.invoiceId,
    clientIdHint: charge.metadata?.clientId,
    amount: charge.amount / 100,
    currency: charge.currency.toUpperCase(),
    paidAt: new Date(charge.created * 1000),
    description: charge.description || undefined,
    receiptUrl: charge.receipt_url || undefined,
  };
}

async function resolveClient(ctx: ChargeContext) {
  if (ctx.clientIdHint) {
    const byId = await Client.findById(ctx.clientIdHint);
    if (byId) return byId;
  }
  if (ctx.stripeCustomerId) {
    // El cliente puede tener varios perfiles de Stripe: matchea principal o duplicados.
    return Client.findOne({
      $or: [
        { stripeCustomerId: ctx.stripeCustomerId },
        { stripeCustomerIds: ctx.stripeCustomerId },
      ],
    });
  }
  return null;
}

/**
 * Aplica un cargo cobrado. Nunca registra dos veces: dedupe por id del cargo (como
 * stripeChargeId o referencia) y, si el mes ya estaba cubierto, el cargo queda en la
 * bandeja como "posible cobro duplicado" con aviso interno a financiero@bakano.ec.
 */
async function applyCharge(event: Stripe.Event, ctx: ChargeContext) {
  if (ctx.amount <= 0) {
    return record(event, "skipped", "Monto cero");
  }
  if (!ctx.stripeChargeId) {
    return record(event, "skipped", "Sin id de cargo: llega aparte como charge.succeeded");
  }

  const ya = await stripeCobrosService.yaAplicado(ctx.stripeChargeId);
  if (ya) {
    return record(event, "skipped", `El cargo ya estaba registrado como ${ya}`, { stripeChargeId: ctx.stripeChargeId });
  }

  const cargo = await stripeService.getCharge(ctx.stripeChargeId);

  let client: IClient | null = await resolveClient(ctx);
  if (!client && ctx.stripeCustomerId) {
    // Correo del perfil = correo de contacto de UN solo cliente activo: se vincula solo.
    client = await stripeCobrosService.autoVincularPorCorreo(ctx.stripeCustomerId, cargo.email);
  }
  if (!client) {
    await AuditLog.create({
      action: "stripe.charge_unmatched",
      entity: "StripeEvent",
      entityId: event.id,
      level: "warn",
      meta: {
        stripeCustomerId: ctx.stripeCustomerId,
        stripeChargeId: ctx.stripeChargeId,
        amount: ctx.amount,
        currency: ctx.currency,
      },
    });
    return record(
      event,
      "unmatched",
      `Cliente de Stripe sin vincular (${ctx.stripeCustomerId || "sin customer"}). Asígnalo en la bandeja de Stripe.`,
      { stripeChargeId: ctx.stripeChargeId, motivo: "sin_cliente", stripeCustomerId: ctx.stripeCustomerId }
    );
  }

  const r = await stripeCobrosService.aplicarCargo(client, cargo, {
    registradoPor: "Stripe",
    origen: "webhook",
    invoiceIdHint: ctx.invoiceIdHint,
  });

  if (r.tipo === "duplicado") {
    try {
      await stripeCobrosService.avisarDuplicado(client, cargo, r.detalle);
    } catch (error) {
      console.error("[stripe] No se pudo avisar el posible duplicado:", (error as Error).message);
    }
    return record(event, "unmatched", `Posible cobro duplicado: ${r.detalle}`, {
      stripeChargeId: ctx.stripeChargeId,
      motivo: "posible_duplicado",
      clientId: client._id,
      stripeCustomerId: ctx.stripeCustomerId,
    });
  }

  return record(event, r.tipo === "ya_aplicado" ? "skipped" : "processed", r.detalle, {
    stripeChargeId: ctx.stripeChargeId,
    paymentId: "paymentId" in r ? r.paymentId : undefined,
  });
}

async function handleEvent(event: Stripe.Event) {
  const already = await StripeEvent.findOne({ eventId: event.id });
  if (already) {
    return { eventId: event.id, outcome: already.outcome, detail: "Evento ya procesado" };
  }

  switch (event.type) {
    case "checkout.session.completed": {
      const ctx = await contextFromCheckoutSession(event.data.object);
      if (!ctx) return record(event, "skipped", "Checkout sin pago confirmado");
      return applyCharge(event, ctx);
    }
    case "charge.succeeded": {
      const ctx = contextFromCharge(event.data.object);
      if (!ctx) return record(event, "skipped", "Cargo no pagado o reembolsado");
      return applyCharge(event, ctx);
    }
    default:
      return record(event, "skipped", "Tipo de evento no manejado");
  }
}

export const stripeWebhookService = { handleEvent };
