import { FilterQuery } from "mongoose";
import { AuditLog, CrmConsumption, ICrmConsumption, Invoice, Payment } from "../models";
import { CustomError } from "../errors/customError.error";
import { PaginatedResult } from "../types/finance.types";
import { JwtPayload } from "../types/AuthRequest";
import { startOfPeriod, endOfPeriod, isValidPeriod } from "../utils/date.util";
import { paymentService } from "./payment.service";

// shortcut: sin descripción ni producto que lo diga, un cargo menor a $50 se toma como CRM.
export const CRM_MAX_AMOUNT = 50;
export const isCrmCharge = (amount: number) => amount < CRM_MAX_AMOUNT;

/** Recarga de la billetera del CRM (GoHighLevel): siempre es CRM, aunque coincida con una mensualidad. */
const RECARGA_CRM = /auto-?recharge|wallet|sub-account/i;
/** Productos del CRM en el Stripe de Bakano (revisado en prod, dic 2026): planes SaaS, WhatsApp, "PAGO CRM". */
const PRODUCTO_CRM = /\bcrm\b|whatsapp|bakano (start|pro|growth)|lc phone|reselling/i;
/** Productos de servicio: mensualidad de marketing, webs, automatizaciones, hosting, pagos únicos. */
const PRODUCTO_SERVICIO = /servicio|mkt|pauta|web|automatizaci|hosting|servidor|pago [uú]nico/i;

/**
 * ¿El cargo es del CRM (recarga, plan o add-on) y no del servicio de Bakano?
 * Lo que es CRM se guarda como consumo y NUNCA salda un cobro del servicio.
 * Orden: recarga explícita > monto igual a la mensualidad del cliente (servicio) >
 * producto del CRM > producto de servicio > monto menor a $50.
 */
export function esRecargaCrm(c: {
  monto: number;
  /** Descripción del cargo y líneas de su factura de Stripe. */
  textos?: Array<string | null | undefined>;
  /** Mensualidad y cuotas del cliente, si se conoce. */
  mensualidades?: number[];
}): boolean {
  const texto = (c.textos || []).filter(Boolean).join(" · ");
  if (RECARGA_CRM.test(texto)) return true;
  if ((c.mensualidades || []).some((m) => m > 0 && Math.abs(m - c.monto) < 0.01)) return false;
  if (PRODUCTO_CRM.test(texto)) return true;
  if (PRODUCTO_SERVICIO.test(texto)) return false;
  return isCrmCharge(c.monto);
}

/** Mensualidad y cuotas del cliente, para no tomar una mensualidad baja como recarga. */
export function mensualidadesDe(client: { amount?: number; splits?: Array<{ amount: number }> } | null | undefined): number[] {
  if (!client) return [];
  return [client.amount || 0, ...(client.splits || []).map((s) => s.amount)].filter((m) => m > 0);
}

export interface CrmChargeInput {
  clientId: unknown;
  clientName: string;
  stripeCustomerId?: string | null;
  stripeChargeId: string;
  amount: number;
  currency: string;
  paidAt: Date;
  description?: string;
  receiptUrl?: string;
  source: "stripe_webhook" | "stripe_import";
}

/** Guarda un cargo como consumo CRM. Idempotente: si ya existe (acá o como Payment), no duplica. */
async function record(input: CrmChargeInput): Promise<{ created: boolean; doc?: ICrmConsumption }> {
  const [asPayment, asConsumption] = await Promise.all([
    Payment.findOne({ $or: [{ stripeChargeId: input.stripeChargeId }, { reference: input.stripeChargeId }] }),
    CrmConsumption.findOne({ stripeChargeId: input.stripeChargeId }),
  ]);
  if (asPayment || asConsumption) return { created: false, doc: asConsumption || undefined };

  const doc = await CrmConsumption.create({
    clientId: input.clientId,
    clientName: input.clientName,
    stripeCustomerId: input.stripeCustomerId || undefined,
    stripeChargeId: input.stripeChargeId,
    amount: input.amount,
    currency: input.currency,
    paidAt: input.paidAt,
    description: input.description,
    receiptUrl: input.receiptUrl,
    source: input.source,
  });

  return { created: true, doc };
}

export interface CrmListQuery {
  clientId?: string;
  period?: string;
  page?: number;
  limit?: number;
}

async function list(query: CrmListQuery = {}): Promise<
  PaginatedResult<ICrmConsumption> & {
    totals: { total: number; currentMonth: number; byClient: Array<{ clientId: string; clientName: string; total: number; count: number }> };
  }
> {
  const filter: FilterQuery<ICrmConsumption> = {};
  if (query.clientId) filter.clientId = query.clientId;
  if (query.period && isValidPeriod(query.period)) {
    filter.paidAt = { $gte: startOfPeriod(query.period), $lte: endOfPeriod(query.period) };
  }

  const page = Math.max(query.page || 1, 1);
  const limit = Math.min(Math.max(query.limit || 50, 1), 200);

  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const [items, total, sums, monthSum, byClient] = await Promise.all([
    CrmConsumption.find(filter)
      .sort({ paidAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    CrmConsumption.countDocuments(filter),
    CrmConsumption.aggregate([{ $match: filter }, { $group: { _id: null, total: { $sum: "$amount" } } }]),
    CrmConsumption.aggregate([
      { $match: { ...filter, paidAt: { $gte: monthStart } } },
      { $group: { _id: null, total: { $sum: "$amount" } } },
    ]),
    CrmConsumption.aggregate([
      { $match: filter },
      {
        $group: {
          _id: "$clientId",
          clientName: { $first: "$clientName" },
          total: { $sum: "$amount" },
          count: { $sum: 1 },
        },
      },
      { $sort: { total: -1 } },
    ]),
  ]);

  return {
    items,
    total,
    page,
    limit,
    pages: Math.ceil(total / limit) || 1,
    totals: {
      total: Number((sums[0]?.total || 0).toFixed(2)),
      currentMonth: Number((monthSum[0]?.total || 0).toFixed(2)),
      byClient: byClient.map((c) => ({
        clientId: c._id.toString(),
        clientName: c.clientName,
        total: Number(c.total.toFixed(2)),
        count: c.count,
      })),
    },
  };
}

/**
 * Reclasifica: el cargo era una mensualidad. Se registra como Payment en la
 * factura indicada (con todos sus efectos) y sale de consumo CRM.
 */
async function applyToInvoice(id: string, invoiceId: string, user?: JwtPayload) {
  const doc = await CrmConsumption.findById(id);
  if (!doc) throw new CustomError("Consumo no encontrado", 404);

  const { payment, invoice } = await paymentService.register(
    {
      invoiceId,
      amount: doc.amount,
      paidAt: doc.paidAt,
      method: "stripe",
      reference: doc.stripeChargeId,
      notes: doc.description ? `Reclasificado desde consumo CRM: ${doc.description}` : "Reclasificado desde consumo CRM",
      stripeChargeId: doc.stripeChargeId,
      source: "stripe",
    },
    user
  );

  await doc.deleteOne();

  await AuditLog.create({
    action: "crm.applied_to_invoice",
    entity: "CrmConsumption",
    entityId: id,
    userId: user?._id,
    userName: user?.name,
    meta: { stripeChargeId: doc.stripeChargeId, invoiceId, amount: doc.amount },
  });

  return { payment, invoice, message: `Cargo aplicado a la factura como pago de ${doc.clientName}` };
}

async function remove(id: string, user?: JwtPayload) {
  const doc = await CrmConsumption.findById(id);
  if (!doc) throw new CustomError("Consumo no encontrado", 404);

  await doc.deleteOne();

  await AuditLog.create({
    action: "crm.removed",
    entity: "CrmConsumption",
    entityId: id,
    userId: user?._id,
    userName: user?.name,
    level: "warn",
    meta: { stripeChargeId: doc.stripeChargeId, amount: doc.amount, clientName: doc.clientName },
  });

  return { message: "Consumo eliminado del registro" };
}

/**
 * Lo inverso de applyToInvoice: un cargo del CRM que se registró como pago del
 * servicio vuelve a consumo CRM y su cobro se recalcula. Solo si el cobro sigue
 * pagado completo sin ese pago (nunca deja un cobro pendiente por esto).
 */
async function reclassifyFromPayment(paymentId: string, user?: JwtPayload, motivo?: string) {
  const payment = await Payment.findById(paymentId);
  if (!payment) throw new CustomError("Pago no encontrado", 404);
  const chargeId = payment.stripeChargeId || (/^ch_/.test(payment.reference || "") ? payment.reference : null);
  if (!chargeId) throw new CustomError("Ese pago no tiene un cargo de Stripe: no es una recarga del CRM.", 400);

  const invoice = await Invoice.findById(payment.invoiceId);
  if (invoice && invoice.paidAmount - payment.amount < invoice.amount - 0.009) {
    throw new CustomError(
      `Si saco el pago de $${payment.amount}, el cobro ${invoice.period} de ${payment.clientName} queda pendiente: no lo reclasifico.`,
      409
    );
  }

  await paymentService.remove(String(payment._id), user, motivo || "Era una recarga del CRM, no el pago del servicio");
  const doc = await CrmConsumption.create({
    clientId: payment.clientId,
    clientName: payment.clientName,
    stripeChargeId: chargeId,
    amount: payment.amount,
    currency: payment.currency,
    paidAt: payment.paidAt,
    description: payment.notes || "Recarga CRM reclasificada desde un pago",
    receiptUrl: payment.receiptUrl,
    source: "stripe_import",
  });

  await AuditLog.create({
    action: "crm.reclassified_from_payment",
    entity: "CrmConsumption",
    entityId: String(doc._id),
    userId: user?._id,
    userName: user?.name,
    meta: { paymentId, stripeChargeId: chargeId, invoiceId: String(payment.invoiceId), amount: payment.amount, period: payment.period, motivo },
  });
  return doc;
}

export const crmConsumptionService = { record, list, applyToInvoice, remove, reclassifyFromPayment };
