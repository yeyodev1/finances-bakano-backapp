import { FilterQuery } from "mongoose";
import { AuditLog, Client, IInvoice, Invoice, IPayment, Payment } from "../models";
import { saleLinkService } from "./sale.link.service";
import { CustomError } from "../errors/customError.error";
import { PaginatedResult, PaymentMethod, PaymentSource } from "../types/finance.types";
import { JwtPayload } from "../types/AuthRequest";
import { startOfDay } from "../utils/date.util";
import { cloudinaryService } from "./cloudinary.service";
import { emailService } from "./email.service";
import { metricsService } from "./metrics.service";
import { parteReferencia, repartir } from "./payment.allocation";
import { stripeService } from "./stripe.service";

const RECEIPT_FOLDER = "bakano-finanzas/comprobantes";
const OPEN_STATUSES = ["pending", "partial", "overdue"];

export interface RegisterPaymentInput {
  invoiceId: string;
  amount: number;
  paidAt?: Date | string;
  method?: PaymentMethod;
  reference?: string;
  notes?: string;
  receipt?: Buffer;
  /** Comprobante ya subido a Cloudinary (submissions del portal): se reutiliza, no se re-sube. */
  receiptUrl?: string;
  receiptPublicId?: string;
  source?: PaymentSource;
  stripeChargeId?: string;
  grossAmount?: number;
  feeAmount?: number;
  /** Actor de sistema (webhook, import) cuando no hay usuario JWT. */
  registeredByName?: string;
  /** Los backfills masivos no deben disparar un correo por cada cargo histórico. */
  skipEmail?: boolean;
  /** El cobro ya está cubierto y la persona confirmó que igual entra (saldo a favor). */
  confirmarExceso?: boolean;
}

const STRIPE_REF = /^(ch|py|pi)_[A-Za-z0-9]+$/;

/**
 * Id del cargo de Stripe de un pago: el explícito o el escrito en la referencia
 * (pagos registrados a mano con método stripe). Un pi_ se resuelve a su ch_ para
 * que el webhook lo reconozca y no lo registre dos veces.
 */
export async function cargoStripeDe(input: {
  stripeChargeId?: string;
  reference?: string;
  method?: string;
}): Promise<string | undefined> {
  if (input.stripeChargeId) return input.stripeChargeId;
  const ref = input.reference?.trim();
  if (input.method !== "stripe" || !ref || !STRIPE_REF.test(ref)) return undefined;
  if (!ref.startsWith("pi_")) return ref;
  try {
    return (await stripeService.getChargeIdFromPaymentIntent(ref)) || undefined;
  } catch {
    return undefined;
  }
}

/** Pago ya registrado con ese cargo, sea como id del cargo o como referencia. */
export function pagoConCargo(chargeIds: string | string[]) {
  const ids = (Array.isArray(chargeIds) ? chargeIds : [chargeIds]).filter(Boolean);
  return Payment.findOne({ $or: [{ stripeChargeId: { $in: ids } }, { reference: { $in: ids } }] });
}

/** Lo ya pagado de un cobro, para explicar por qué un pago nuevo lo pasaría. */
export async function detalleExceso(invoice: IInvoice, amount: number) {
  const pagos = await Payment.find({ invoiceId: invoice._id }).sort({ paidAt: 1 }).lean();
  const saldo = Number(Math.max(invoice.amount - (invoice.paidAmount || 0), 0).toFixed(2));
  const lista = pagos
    .map((p) => "$" + p.amount + " el " + p.paidAt.toISOString().slice(0, 10) + " (" + p.method + (p.reference ? " " + p.reference : "") + ")")
    .join(", ");
  const parte = invoice.splitLabel ? " (" + invoice.splitLabel + ")" : "";
  return {
    mensaje:
      "El cobro de " + invoice.period + parte + " de " + invoice.clientName + " es de $" + invoice.amount +
      " y ya tiene $" + (invoice.paidAmount || 0) + " pagados" + (lista ? ": " + lista : "") + ". " +
      "Este pago de $" + amount + " lo pasaría por $" + Number((amount - saldo).toFixed(2)) + ". " +
      "¿Es un cobro duplicado? Si de verdad es otro pago, confírmalo como saldo a favor o aplícalo al mes siguiente.",
    pagos: pagos.map((p) => ({
      id: String(p._id),
      monto: p.amount,
      fecha: p.paidAt,
      metodo: p.method,
      referencia: p.reference || null,
    })),
    saldo,
  };
}

export interface PaymentListQuery {
  clientId?: string;
  period?: string;
  method?: PaymentMethod;
  from?: Date | string;
  to?: Date | string;
  page?: number;
  limit?: number;
}

async function hasOverdueInvoices(clientId: unknown): Promise<boolean> {
  const count = await Invoice.countDocuments({
    clientId,
    status: { $in: OPEN_STATUSES },
    dueDate: { $lt: startOfDay(new Date()) },
  });
  return count > 0;
}

async function maybeReactivateWorkspace(clientId: unknown, invoiceId: unknown) {
  const client = await Client.findById(clientId);
  if (!client || !client.workspaceId || !client.deactivatedAt) return;
  if (await hasOverdueInvoices(client._id)) return;

  try {
    await metricsService.setWorkspaceActive(client.workspaceId, true, "Pago registrado");
    client.workspaceIsActive = true;
  } catch (error) {
    console.error("[payment] No se pudo reactivar el workspace:", error);
    return;
  }

  client.deactivatedAt = null;
  client.deactivationReason = undefined;
  await client.save();

  const invoice = await Invoice.findById(invoiceId);
  if (invoice) {
    invoice.deactivation = { ...invoice.deactivation, reactivatedAt: new Date() };
    await invoice.save();
  }

  try {
    await emailService.sendWorkspaceReactivated({ client, invoice });
  } catch (error) {
    console.error("[payment] Falló el email de reactivación:", error);
  }
}

async function register(input: RegisterPaymentInput, user?: JwtPayload) {
  const invoice = await Invoice.findById(input.invoiceId);
  if (!invoice) throw new CustomError("Factura no encontrada", 404);

  if (invoice.status === "cancelled" || invoice.status === "waived") {
    throw new CustomError("No puedes registrar pagos en una factura anulada o condonada", 409);
  }

  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new CustomError("El monto del pago debe ser mayor a cero", 400);
  }

  const client = await Client.findById(invoice.clientId);
  if (!client) throw new CustomError("Cliente no encontrado", 404);

  const stripeChargeId = await cargoStripeDe(input);
  if (stripeChargeId) {
    const existing = await pagoConCargo(stripeChargeId);
    if (existing) {
      throw new CustomError(
        `El cargo de Stripe ${stripeChargeId} ya está registrado (${existing.clientName}, $${existing.amount}, ${existing.paidAt.toISOString().slice(0, 10)})`,
        409
      );
    }
  }

  // Nunca pagar de más un cobro sin que alguien lo confirme: así entraban los cobros duplicados.
  if (invoice.paidAmount + amount > invoice.amount + 0.009 && !input.confirmarExceso) {
    const d = await detalleExceso(invoice, amount);
    throw new CustomError(d.mensaje, 409, { codigo: "PAGO_EN_EXCESO", detalle: d });
  }

  let receiptUrl = input.receiptUrl;
  let receiptPublicId = input.receiptPublicId;

  if (input.receipt) {
    const uploaded = await cloudinaryService.uploadBuffer(input.receipt, RECEIPT_FOLDER);
    receiptUrl = uploaded.url;
    receiptPublicId = uploaded.publicId;
  }

  const paidAt = input.paidAt ? new Date(input.paidAt) : new Date();
  if (Number.isNaN(paidAt.getTime())) {
    throw new CustomError("La fecha de pago es inválida", 400);
  }

  const payment = await Payment.create({
    invoiceId: invoice._id,
    clientId: client._id,
    clientName: client.name,
    period: invoice.period,
    amount,
    currency: invoice.currency,
    paidAt,
    method: input.method || client.paymentMethod,
    reference: input.reference,
    notes: input.notes,
    receiptUrl,
    receiptPublicId,
    source: input.source || "manual",
    stripeChargeId,
    grossAmount: input.grossAmount,
    feeAmount: input.feeAmount,
    registeredBy: user?._id,
    registeredByName: user?.name || input.registeredByName,
  });

  // Cobro anticipado con vencimiento futuro: no hay mora que regularizar, así que
  // no se toca el workspace.
  const isEarlyAdvance =
    Boolean(invoice.isAdvance) && startOfDay(invoice.dueDate) > startOfDay(new Date());

  invoice.paidAmount = Number((invoice.paidAmount + amount).toFixed(2));
  invoice.status = invoice.paidAmount >= invoice.amount ? "paid" : "partial";
  invoice.paidAt = paidAt;
  await invoice.save();

  // Si el cliente tiene una venta enlazada con cuota de este mismo mes, esa
  // cuota se da por cobrada: es el mismo dinero, no se persigue dos veces.
  if (invoice.status === "paid") {
    try {
      await saleLinkService.settleCoveredInstallments(
        client._id,
        invoice.period,
        paidAt,
        user?.name || input.registeredByName
      );
    } catch (error) {
      console.error("[payment] No se pudo cerrar la cuota de la venta enlazada:", error);
    }
  }

  if (!isEarlyAdvance) {
    await maybeReactivateWorkspace(client._id, invoice._id);
  }

  // Primer pago del cliente: métricas arranca a los de web y automatizaciones.
  // Los backfills (skipEmail) son historia, no arrancan nada.
  if (!input.skipEmail && client.workspaceId && (await Payment.countDocuments({ clientId: client._id })) === 1) {
    await metricsService.avisarArranque(
      client.workspaceId,
      "pago",
      `$${amount} el ${paidAt.toISOString().slice(0, 10)}`
    );
  }

  if (!input.skipEmail) {
    try {
      await emailService.sendPaymentRegistered({ invoice, payment, client });
    } catch (error) {
      console.error("[payment] Falló el email de pago registrado:", error);
    }
  }

  await AuditLog.create({
    action: "payment.register",
    entity: "Payment",
    entityId: payment._id.toString(),
    userId: user?._id,
    userName: user?.name,
    meta: {
      invoiceId: invoice._id.toString(),
      clientId: client._id.toString(),
      amount,
      period: invoice.period,
      invoiceStatus: invoice.status,
      isAdvance: Boolean(invoice.isAdvance),
    },
  });

  return { payment, invoice, isAdvance: Boolean(invoice.isAdvance) };
}

async function list(query: PaymentListQuery = {}): Promise<PaginatedResult<IPayment>> {
  const page = Math.max(query.page || 1, 1);
  const limit = Math.min(Math.max(query.limit || 50, 1), 200);

  const filter: FilterQuery<IPayment> = {};
  if (query.clientId) filter.clientId = query.clientId;
  if (query.period) filter.period = query.period;
  if (query.method) filter.method = query.method;

  if (query.from || query.to) {
    const range: Record<string, Date> = {};
    if (query.from) range.$gte = new Date(query.from);
    if (query.to) range.$lte = new Date(query.to);
    filter.paidAt = range;
  }

  const [items, total] = await Promise.all([
    Payment.find(filter)
      .populate("invoiceId", "period amount status dueDate splitIndex")
      .populate("clientId", "name contactName service workspaceImageUrl")
      .sort({ paidAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Payment.countDocuments(filter),
  ]);

  return { items, total, page, limit, pages: Math.ceil(total / limit) || 1 };
}

async function getById(id: string) {
  const payment = await Payment.findById(id).populate(
    "invoiceId",
    "period amount status dueDate splitIndex"
  );
  if (!payment) throw new CustomError("Pago no encontrado", 404);
  return payment;
}

async function remove(id: string, user?: JwtPayload, motivo?: string) {
  const payment = await Payment.findById(id);
  if (!payment) throw new CustomError("Pago no encontrado", 404);

  const invoice = await Invoice.findById(payment.invoiceId);

  if (invoice) {
    invoice.paidAmount = Math.max(Number((invoice.paidAmount - payment.amount).toFixed(2)), 0);

    if (invoice.paidAmount <= 0) {
      invoice.paidAmount = 0;
      invoice.paidAt = null;
      invoice.status = invoice.dueDate < startOfDay(new Date()) ? "overdue" : "pending";
    } else if (invoice.paidAmount < invoice.amount) {
      invoice.status = "partial";
    } else {
      invoice.status = "paid";
    }

    await invoice.save();
  }

  if (payment.receiptPublicId) {
    try {
      await cloudinaryService.destroy(payment.receiptPublicId);
    } catch (error) {
      console.error("[payment] No se pudo borrar el comprobante en Cloudinary:", error);
    }
  }

  await payment.deleteOne();

  await AuditLog.create({
    action: "payment.remove",
    entity: "Payment",
    entityId: id,
    userId: user?._id,
    userName: user?.name,
    level: "warn",
    meta: {
      invoiceId: payment.invoiceId?.toString(),
      clientId: payment.clientId?.toString(),
      amount: payment.amount,
      period: payment.period,
      ...(motivo ? { motivo } : {}),
    },
  });

  return { message: "Pago eliminado y factura recalculada" };
}

/**
 * Un solo pago que salda varios cobros del mismo cliente.
 *
 * Pasa siempre con los cobros divididos: el cliente debe 210 el 8 y 210 el 23,
 * pero transfiere los 420 de una. Antes había que registrar dos pagos a mano y
 * repartir el monto de cabeza.
 *
 * Se reparte de la cuota MÁS VIEJA a la más nueva —primero se salda la mora— y
 * se delega en `register` factura por factura para no duplicar sus efectos:
 * recálculo de estado, correo, auditoría y reactivación del workspace.
 */
async function settle(
  input: {
    clientId: string;
    amount: number;
    paidAt?: Date | string;
    method?: PaymentMethod;
    reference?: string;
    notes?: string;
    invoiceIds?: string[];
  },
  user?: JwtPayload
) {
  const client = await Client.findById(input.clientId);
  if (!client) throw new CustomError("Cliente no encontrado", 404);

  const remaining = Number(input.amount);
  if (!Number.isFinite(remaining) || remaining <= 0) {
    throw new CustomError("El monto del pago debe ser mayor a cero", 400);
  }

  const filter: FilterQuery<IInvoice> = {
    clientId: client._id,
    status: { $in: ["pending", "partial", "overdue"] },
  };
  if (input.invoiceIds?.length) filter._id = { $in: input.invoiceIds };

  const open = await Invoice.find(filter).sort({ dueDate: 1, splitIndex: 1 });
  if (!open.length) {
    throw new CustomError("Este cliente no tiene cobros pendientes.", 400);
  }

  const totalOpen = open.reduce(
    (acc, inv) => acc + Math.max(inv.amount - (inv.paidAmount || 0), 0),
    0
  );
  if (remaining > totalOpen + 0.009) {
    throw new CustomError(
      `El monto supera el saldo pendiente del cliente (${totalOpen.toFixed(2)}).`,
      400
    );
  }

  const applied: Array<{ invoiceId: string; period: string; amount: number; paymentId: string }> = [];

  for (const [i, { cobro: invoice, parte: portion }] of repartir(open, remaining).entries()) {
    const registrado = await register(
      {
        invoiceId: invoice._id.toString(),
        amount: portion,
        paidAt: input.paidAt,
        method: input.method,
        reference: input.reference && i > 0 ? parteReferencia(input.reference, i + 1) : input.reference,
        notes: input.notes,
      },
      user
    );

    applied.push({
      invoiceId: invoice._id.toString(),
      period: invoice.period,
      amount: portion,
      paymentId: registrado.payment._id.toString(),
    });
  }

  return {
    clientId: client._id.toString(),
    clientName: client.name,
    totalApplied: Number(applied.reduce((a, x) => a + x.amount, 0).toFixed(2)),
    invoicesSettled: applied.length,
    applied,
    message: `Pago repartido entre ${applied.length} cobro(s) de ${client.name}`,
  };
}

/**
 * Concilia un cargo de Stripe con un pago registrado A MANO. Caso real: la
 * mensualidad se registró manualmente (method stripe, sin charge id) y después
 * el import/webhook encuentra el cargo real — es el mismo dinero, no un pago
 * nuevo. Se adopta el cargo en el pago existente (charge id + recibo) en vez
 * de duplicarlo o mandarlo a consumo CRM. Solo matchea pagos con method
 * "stripe": una transferencia del mismo monto es plata distinta y no se toca.
 */
async function adoptStripeCharge(input: {
  clientId: unknown;
  stripeChargeId: string;
  amount: number;
  paidAt: Date;
  receiptUrl?: string;
}): Promise<IPayment | null> {
  const windowMs = 7 * 24 * 60 * 60 * 1000;

  const payment = await Payment.findOne({
    clientId: input.clientId,
    method: "stripe",
    stripeChargeId: null,
    amount: { $gte: input.amount - 0.01, $lte: input.amount + 0.01 },
    paidAt: {
      $gte: new Date(input.paidAt.getTime() - windowMs),
      $lte: new Date(input.paidAt.getTime() + windowMs),
    },
  }).sort({ paidAt: -1 });

  if (!payment) return null;

  payment.stripeChargeId = input.stripeChargeId;
  payment.source = "stripe";
  if (!payment.reference) payment.reference = input.stripeChargeId;
  if (!payment.receiptUrl && input.receiptUrl) payment.receiptUrl = input.receiptUrl;
  await payment.save();

  await AuditLog.create({
    action: "stripe.charge_reconciled",
    entity: "Payment",
    entityId: payment._id.toString(),
    userName: "Stripe",
    meta: {
      stripeChargeId: input.stripeChargeId,
      amount: input.amount,
      clientId: String(input.clientId),
    },
  });

  return payment;
}

export const paymentService = { register, settle, list, getById, remove, adoptStripeCharge };
