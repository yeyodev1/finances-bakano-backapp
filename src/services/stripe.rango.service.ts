import Stripe from "stripe";
import { env } from "../config/env";
import { StripeChargeRow } from "./stripe.service";

/**
 * Cargos de TODA la cuenta de Stripe en un rango de fechas (no por cliente), para
 * cruzar lo vendido con Finanzas (MCP ventas_cerradas). Solo lectura.
 * Cliente propio y perezoso, como stripe.service (que no exporta el suyo).
 */
let cliente: Stripe | null = null;

function stripe(): Stripe | null {
  if (!env.stripe.secretKey) return null;
  if (!cliente) cliente = new Stripe(env.stripe.secretKey);
  return cliente;
}

/** Tope de cargos leídos por consulta: de sobra para 92 días (hoy ~200 por mes). */
const TOPE = 2000;

export async function cargosEnRango(desde: Date, hasta: Date): Promise<StripeChargeRow[] | null> {
  const s = stripe();
  if (!s) return null;
  const filas: StripeChargeRow[] = [];
  const pagina = s.charges.list({
    created: { gte: Math.floor(desde.getTime() / 1000), lte: Math.floor(hasta.getTime() / 1000) },
    limit: 100,
    expand: ["data.customer"],
  });
  for await (const ch of pagina) {
    const customer = ch.customer && typeof ch.customer !== "string" && !("deleted" in ch.customer && ch.customer.deleted) ? (ch.customer as Stripe.Customer) : null;
    filas.push({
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
    });
    if (filas.length >= TOPE) break;
  }
  return filas;
}
