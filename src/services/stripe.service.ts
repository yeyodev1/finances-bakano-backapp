import Stripe from "stripe";
import { env } from "../config/env";
import { CustomError } from "../errors/customError.error";

/**
 * Cliente de Stripe. Mismo patrón que mercury/metrics: singleton perezoso que
 * solo se instancia si la clave está configurada, para que el resto de la app
 * funcione igual sin Stripe.
 *
 * La clave puede ser sk_ o rk_ (restricted). Con una restricted hacen falta al
 * menos: Customers (read), Charges (read) y Checkout Sessions (write).
 */

let client: Stripe | null = null;

function isConfigured(): boolean {
  return Boolean(env.stripe.secretKey);
}

function getClient(): Stripe {
  if (!isConfigured()) {
    throw new CustomError("Stripe no está configurado en el servidor", 503);
  }
  if (!client) {
    client = new Stripe(env.stripe.secretKey);
  }
  return client;
}

export interface StripeCustomerSummary {
  stripeCustomerId: string;
  name: string;
  email?: string;
  created: Date;
}

async function listCustomers(): Promise<StripeCustomerSummary[]> {
  const stripe = getClient();
  const customers: StripeCustomerSummary[] = [];

  for await (const customer of stripe.customers.list({ limit: 100 })) {
    customers.push({
      stripeCustomerId: customer.id,
      name: customer.name || customer.email || customer.id,
      email: customer.email || undefined,
      created: new Date(customer.created * 1000),
    });
  }

  return customers;
}

export interface StripeChargeSummary {
  stripeChargeId: string;
  amount: number;
  currency: string;
  paidAt: Date;
  description?: string;
  receiptUrl?: string;
}

/** Solo cargos cobrados de verdad: pagados y no reembolsados. */
async function listCharges(stripeCustomerId: string): Promise<StripeChargeSummary[]> {
  const stripe = getClient();
  const charges: StripeChargeSummary[] = [];

  for await (const charge of stripe.charges.list({ customer: stripeCustomerId, limit: 100 })) {
    if (!charge.paid || charge.refunded) continue;
    charges.push({
      stripeChargeId: charge.id,
      amount: charge.amount / 100,
      currency: charge.currency.toUpperCase(),
      paidAt: new Date(charge.created * 1000),
      description: charge.description || undefined,
      receiptUrl: charge.receipt_url || undefined,
    });
  }

  return charges.sort((a, b) => a.paidAt.getTime() - b.paidAt.getTime());
}

/** Suscripción de Stripe resumida: lo que el equipo y el cliente necesitan ver. */
export interface StripeSubscriptionSummary {
  id: string;
  estado: string;
  producto: string;
  monto: number;
  moneda: string;
  intervalo: string | null;
  proximoCobro: Date | null;
  /** Día del mes en que cobra (hora Ecuador), del ancla de la suscripción. */
  diaCobro: number | null;
  tarjeta: { marca: string; ultimos4: string; vence: string } | null;
}

export interface StripeChargeRow {
  id: string;
  monto: number;
  moneda: string;
  fecha: Date;
  estado: string;
  reembolsado: boolean;
  descripcion: string | null;
  paymentIntentId: string | null;
  customerId: string | null;
  email: string | null;
  nombre: string | null;
  reciboUrl: string | null;
}

export interface StripeCustomerRow {
  id: string;
  nombre: string;
  email: string | null;
  telefono: string | null;
  descripcion: string | null;
  creado: Date;
}

const VIVAS = ["active", "trialing", "past_due", "unpaid"];
const EC_OFFSET_MS = 5 * 3600 * 1000;

function cardOf(pm: Stripe.PaymentMethod | string | null | undefined) {
  if (!pm || typeof pm === "string" || !pm.card) return null;
  const { brand, last4, exp_month, exp_year } = pm.card;
  return { marca: brand, ultimos4: last4, vence: `${String(exp_month).padStart(2, "0")}/${String(exp_year).slice(-2)}` };
}

function customerRow(c: Stripe.Customer): StripeCustomerRow {
  return {
    id: c.id,
    nombre: c.name || c.email || c.id,
    email: c.email || null,
    telefono: c.phone || null,
    descripcion: c.description || null,
    creado: new Date(c.created * 1000),
  };
}

function chargeRow(ch: Stripe.Charge): StripeChargeRow {
  const customer = ch.customer && typeof ch.customer !== "string" && !("deleted" in ch.customer && ch.customer.deleted) ? (ch.customer as Stripe.Customer) : null;
  return {
    id: ch.id,
    monto: ch.amount / 100,
    moneda: ch.currency.toUpperCase(),
    fecha: new Date(ch.created * 1000),
    estado: ch.refunded ? "reembolsado" : ch.status,
    reembolsado: ch.refunded,
    descripcion: ch.description || null,
    paymentIntentId: typeof ch.payment_intent === "string" ? ch.payment_intent : ch.payment_intent?.id || null,
    customerId: typeof ch.customer === "string" ? ch.customer : ch.customer?.id || null,
    email: customer?.email || ch.billing_details?.email || null,
    nombre: customer?.name || ch.billing_details?.name || null,
    reciboUrl: ch.receipt_url || null,
  };
}

/** Búsqueda por correo o nombre (Search API) más el match exacto por correo, que no tiene demora de indexado. */
async function searchCustomers(q: string): Promise<StripeCustomerRow[]> {
  const stripe = getClient();
  const term = q.trim().replace(/["\\]/g, "");
  if (term.length < 3) return [];
  const found = new Map<string, StripeCustomerRow>();
  if (term.includes("@")) {
    for (const c of (await stripe.customers.list({ email: term.toLowerCase(), limit: 10 })).data) found.set(c.id, customerRow(c));
  }
  const search = await stripe.customers.search({ query: `email~"${term}" OR name~"${term}"`, limit: 10 });
  for (const c of search.data) found.set(c.id, customerRow(c));
  return [...found.values()];
}

/** Perfiles con ese correo exacto (para vincular solo cuando hay uno). */
async function customersByEmail(email: string): Promise<StripeCustomerRow[]> {
  const correo = email.trim().toLowerCase();
  if (!correo) return [];
  const { data } = await getClient().customers.list({ email: correo, limit: 10 });
  return data.map(customerRow);
}

async function getCustomer(id: string): Promise<StripeCustomerRow | null> {
  const c = await getClient().customers.retrieve(id);
  return "deleted" in c && c.deleted ? null : customerRow(c as Stripe.Customer);
}

const productNames = new Map<string, string>();
async function productName(stripe: Stripe, product: string | Stripe.Product | Stripe.DeletedProduct | null | undefined) {
  if (!product) return "Suscripción";
  if (typeof product !== "string") return "name" in product && product.name ? product.name : "Suscripción";
  if (!productNames.has(product)) productNames.set(product, (await stripe.products.retrieve(product)).name);
  return productNames.get(product) as string;
}

/** Suscripciones vivas del perfil, con producto, monto, próximo cobro, día de cobro y tarjeta. */
async function listSubscriptions(customerId: string): Promise<StripeSubscriptionSummary[]> {
  const stripe = getClient();
  const { data } = await stripe.subscriptions.list({
    customer: customerId,
    status: "all",
    limit: 20,
    expand: ["data.default_payment_method"],
  });
  const vivas = data.filter((s) => VIVAS.includes(s.status));
  let tarjetaCliente: ReturnType<typeof cardOf> | undefined;
  const out: StripeSubscriptionSummary[] = [];
  for (const sub of vivas) {
    const item = sub.items.data[0];
    const price = item?.price;
    let tarjeta = cardOf(sub.default_payment_method as Stripe.PaymentMethod | null);
    if (!tarjeta) {
      if (tarjetaCliente === undefined) {
        const pms = await stripe.paymentMethods.list({ customer: customerId, type: "card", limit: 1 });
        tarjetaCliente = cardOf(pms.data[0]);
      }
      tarjeta = tarjetaCliente;
    }
    const anchor = new Date(sub.billing_cycle_anchor * 1000 - EC_OFFSET_MS);
    out.push({
      id: sub.id,
      estado: sub.status,
      producto: (await Promise.all(sub.items.data.map((i) => productName(stripe, i.price.product)))).join(" + "),
      monto: sub.items.data.reduce((acc, i) => acc + ((i.price.unit_amount || 0) * (i.quantity || 1)) / 100, 0),
      moneda: (price?.currency || "usd").toUpperCase(),
      intervalo: price?.recurring?.interval || null,
      proximoCobro: item?.current_period_end ? new Date(item.current_period_end * 1000) : null,
      diaCobro: anchor.getUTCDate(),
      tarjeta,
    });
  }
  return out;
}

/** Todas las suscripciones vivas de la cuenta (solo lectura), para buscar repetidas en un mismo perfil. */
async function allLiveSubscriptions() {
  const stripe = getClient();
  const out: Array<{ id: string; customerId: string; estado: string; producto: string; monto: number; intervalo: string | null; creada: Date }> = [];
  for (const status of ["active", "trialing", "past_due"] as const) {
    for await (const sub of stripe.subscriptions.list({ status, limit: 100 })) {
      out.push({
        id: sub.id,
        customerId: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
        estado: sub.status,
        producto: (await Promise.all(sub.items.data.map((i) => productName(stripe, i.price.product)))).join(" + "),
        monto: sub.items.data.reduce((acc, i) => acc + ((i.price.unit_amount || 0) * (i.quantity || 1)) / 100, 0),
        intervalo: sub.items.data[0]?.price?.recurring?.interval || null,
        creada: new Date(sub.created * 1000),
      });
    }
  }
  return out;
}

/** Últimos cargos del perfil, de cualquier estado (el equipo también quiere ver los fallidos). */
async function recentCharges(customerId: string, limit = 5): Promise<StripeChargeRow[]> {
  const { data } = await getClient().charges.list({ customer: customerId, limit });
  return data.map(chargeRow);
}

async function getCharge(chargeId: string): Promise<StripeChargeRow> {
  try {
    return chargeRow(await getClient().charges.retrieve(chargeId, { expand: ["customer"] }));
  } catch (error) {
    throw new CustomError(`No encontré el cargo ${chargeId} en Stripe`, 404, error);
  }
}

/**
 * Qué se cobró: las líneas de la factura de Stripe detrás del cargo ("1 × WhatsApp (at $25.00 / month)").
 * Sirve para distinguir una recarga o plan del CRM de la mensualidad del servicio.
 */
async function chargeLines(paymentIntentId: string | null): Promise<string[]> {
  if (!paymentIntentId) return [];
  try {
    const { data } = await getClient().invoicePayments.list({
      payment: { type: "payment_intent", payment_intent: paymentIntentId },
      limit: 1,
      expand: ["data.invoice"],
    });
    const invoice = data[0]?.invoice;
    if (!invoice || typeof invoice === "string" || ("deleted" in invoice && invoice.deleted)) return [];
    return (invoice as Stripe.Invoice).lines.data.map((l) => l.description || "").filter(Boolean);
  } catch {
    return [];
  }
}

export interface CheckoutSessionInput {
  invoiceId: string;
  clientId: string;
  stripeCustomerId?: string | null;
  amount: number;
  currency: string;
  description: string;
  successUrl: string;
  cancelUrl: string;
}

async function createCheckoutSession(input: CheckoutSessionInput): Promise<{ url: string; sessionId: string }> {
  const stripe = getClient();

  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    customer: input.stripeCustomerId || undefined,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: input.currency.toLowerCase(),
          unit_amount: Math.round(input.amount * 100),
          product_data: { name: input.description },
        },
      },
    ],
    metadata: { invoiceId: input.invoiceId, clientId: input.clientId },
    payment_intent_data: {
      metadata: { invoiceId: input.invoiceId, clientId: input.clientId },
    },
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
  });

  if (!session.url) {
    throw new CustomError("Stripe no devolvió la URL de pago", 502);
  }

  return { url: session.url, sessionId: session.id };
}

/** Verifica la firma del webhook y devuelve el evento. El body debe ser el raw Buffer. */
function constructWebhookEvent(rawBody: Buffer, signature: string): Stripe.Event {
  if (!env.stripe.webhookSecret) {
    throw new CustomError("STRIPE_WEBHOOK_SECRET no está configurado", 503);
  }
  try {
    return getClient().webhooks.constructEvent(rawBody, signature, env.stripe.webhookSecret);
  } catch (error) {
    throw new CustomError("Firma de webhook de Stripe inválida", 400, error);
  }
}

/** Resuelve el charge (ch_...) detrás de un PaymentIntent, para deduplicar. */
async function getChargeIdFromPaymentIntent(paymentIntentId: string): Promise<string | null> {
  const stripe = getClient();
  const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
  const latest = intent.latest_charge;
  if (!latest) return null;
  return typeof latest === "string" ? latest : latest.id;
}

/**
 * Configuracion del Billing Portal restringida a SOLO cambiar la tarjeta.
 * El portal por defecto de Stripe deja cancelar la suscripcion y editar datos
 * del customer; el cliente de Bakano solo debe poder actualizar su metodo de
 * pago. Se crea una vez y se reusa (identificada por metadata.app).
 */
let cardUpdateConfigId: string | null = null;

async function getCardUpdateConfigId(stripe: Stripe): Promise<string> {
  if (cardUpdateConfigId) return cardUpdateConfigId;

  const existing = await stripe.billingPortal.configurations.list({ limit: 100, active: true });
  const found = existing.data.find((c) => c.metadata?.app === "finances-bakano-card-update");
  if (found) {
    cardUpdateConfigId = found.id;
    return found.id;
  }

  const created = await stripe.billingPortal.configurations.create({
    business_profile: { headline: "Bakano · Actualiza tu tarjeta" },
    features: {
      payment_method_update: { enabled: true },
      invoice_history: { enabled: false },
      customer_update: { enabled: false },
      subscription_cancel: { enabled: false },
      subscription_update: { enabled: false },
    },
    metadata: { app: "finances-bakano-card-update" },
  });
  cardUpdateConfigId = created.id;
  return created.id;
}

/** Sesion del portal que aterriza directo en la pantalla de cambiar tarjeta. */
async function createCardUpdateSession(
  stripeCustomerId: string,
  returnUrl: string
): Promise<{ url: string }> {
  const stripe = getClient();
  const configuration = await getCardUpdateConfigId(stripe);

  const session = await stripe.billingPortal.sessions.create({
    customer: stripeCustomerId,
    configuration,
    return_url: returnUrl,
    flow_data: { type: "payment_method_update" },
  });

  return { url: session.url };
}

export const stripeService = {
  allLiveSubscriptions,
  isConfigured,
  listCustomers,
  searchCustomers,
  customersByEmail,
  getCustomer,
  listSubscriptions,
  recentCharges,
  getCharge,
  chargeLines,
  listCharges,
  createCheckoutSession,
  createCardUpdateSession,
  constructWebhookEvent,
  getChargeIdFromPaymentIntent,
};
