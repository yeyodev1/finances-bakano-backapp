import { z } from "zod";
import { IClient, IClientAlta, Invoice, Payment, PrimerPago } from "../models";
import { CustomError } from "../errors/customError.error";
import { PaymentMethod } from "../types/finance.types";
import { diaEcAFecha, periodoEc } from "../utils/date.util";
import { AltaEntorno } from "./metrics.service";
import { paymentService } from "./payment.service";
import { stripeCobrosService } from "./stripe.cobros.service";
import { StripeChargeRow, stripeService } from "./stripe.service";

/**
 * Alta de un cliente con su primer pago (pedido de Diego, 7 dic 2026): ningún
 * cliente ni entorno nace sin un pago registrado, un acuerdo de pago con fecha o
 * una cortesía (solo superadmin), y siempre queda quién lo creó y desde dónde.
 */

// Fase 1 del despliegue: se acepta sin exigirlo hasta que el MCP y el front lo manden.
export const EXIGIR_PRIMER_PAGO = false;

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "La fecha va como AAAA-MM-DD");

/** CONTRATO 1. */
export const primerPagoSchema = z.discriminatedUnion("tipo", [
  z.object({ tipo: z.literal("stripe"), stripeChargeId: z.string().trim().regex(/^ch_[A-Za-z0-9]+$/, "El cargo de Stripe va como ch_...") }),
  z.object({
    tipo: z.literal("manual"),
    monto: z.number().positive("El monto del pago tiene que ser mayor a cero"),
    fecha: dia,
    metodo: z.enum(["transferencia", "efectivo", "cheque", "transferencia_o_cheque", "otro"]),
    referencia: z.string().trim().optional(),
  }),
  z.object({ tipo: z.literal("acuerdo"), fecha: dia, monto: z.number().positive("El monto acordado tiene que ser mayor a cero") }),
  z.object({ tipo: z.literal("cortesia"), motivo: z.string().trim().min(3, "Di por qué es cortesía") }),
]);

export interface Creador {
  userId?: string | null;
  nombre: string;
  email?: string | null;
  esSuperadmin: boolean;
}

export interface PrimerPagoValidado {
  pago: PrimerPago;
  resumen: AltaEntorno["pago"];
  cargo?: StripeChargeRow;
}

const hoyEc = () => periodoDia(new Date());
function periodoDia(d: Date) {
  return new Date(d.getTime() - 5 * 3600 * 1000).toISOString().slice(0, 10);
}

/** Valida ANTES de crear el cliente para no dejar un alta a medias. */
export async function validarPrimerPago(
  raw: unknown,
  quien: Creador,
  cliente: { amount?: number; billingType?: string; name?: string }
): Promise<PrimerPagoValidado> {
  const parsed = primerPagoSchema.safeParse(raw);
  if (!parsed.success) throw new CustomError(`Primer pago inválido: ${parsed.error.issues.map((i) => i.message).join("; ")}`, 400);
  const pago = parsed.data as PrimerPago;

  if (pago.tipo === "cortesia") {
    if (!quien.esSuperadmin) throw new CustomError("Dar de alta sin pago (cortesía) es solo de superadmin.", 403);
    return { pago, resumen: { tipo: "cortesia", motivo: pago.motivo } };
  }

  if (pago.tipo === "acuerdo") {
    return { pago, resumen: { tipo: "acuerdo", monto: pago.monto, fecha: pago.fecha } };
  }

  if (pago.tipo === "manual") {
    if (pago.fecha > hoyEc()) throw new CustomError("La fecha del pago no puede ser futura.", 400);
    if (cliente.billingType === "monthly" && cliente.amount && pago.monto > cliente.amount + 0.009) {
      throw new CustomError(
        `El primer pago ($${pago.monto}) es mayor que la mensualidad ($${cliente.amount}). Registra la mensualidad aquí y el resto como pago aparte.`,
        400
      );
    }
    const ref = pago.referencia?.trim();
    if (ref) {
      const repetido = await Payment.findOne({ $or: [{ reference: ref }, { stripeChargeId: ref }] }).lean();
      if (repetido) throw new CustomError(`Ya hay un pago con la referencia ${ref} (${repetido.clientName}, $${repetido.amount}). No lo registro dos veces.`, 409);
    }
    return { pago, resumen: { tipo: "manual", monto: pago.monto, metodo: pago.metodo, fecha: pago.fecha, referencia: ref } };
  }

  const cargo = await stripeService.getCharge(pago.stripeChargeId);
  if (cargo.estado !== "succeeded" || cargo.reembolsado) throw new CustomError(`El cargo ${cargo.id} está ${cargo.estado}: no sirve como primer pago.`, 409);
  const ya = await stripeCobrosService.yaAplicado(cargo.id);
  if (ya) throw new CustomError(`Ese cargo ya está registrado como ${ya}.`, 409);
  return { pago, cargo, resumen: { tipo: "stripe", monto: cargo.monto, metodo: "stripe", fecha: periodoDia(cargo.fecha), referencia: cargo.id } };
}

export function armarAlta(quien: Creador, origen: IClientAlta["origen"], v: PrimerPagoValidado | null): IClientAlta | null {
  if (!v) return null;
  return {
    creadoPor: { userId: quien.userId || null, nombre: quien.nombre, email: quien.email || null },
    creadoEn: new Date(),
    origen,
    primerPago: { ...v.pago, ...v.resumen, tipo: v.pago.tipo } as IClientAlta["primerPago"],
  };
}

/** Aplica el primer pago ya con el cliente (y su entorno) creado. Devuelve qué pasó, en una línea. */
export async function aplicarPrimerPago(client: IClient, v: PrimerPagoValidado, actor?: { _id?: string; name?: string; email?: string; role?: string }) {
  const pago = v.pago;
  const jwt = actor?._id ? { _id: actor._id, name: actor.name, email: actor.email || "", role: (actor.role || "admin") as never } : undefined;

  if (pago.tipo === "cortesia") return `Cortesía: ${pago.motivo}`;

  if (pago.tipo === "acuerdo") {
    const fecha = diaEcAFecha(pago.fecha);
    const cobros = await stripeCobrosService.asegurarCobro(client, periodoEc(fecha), pago.monto, fecha, `Acuerdo de pago del alta: $${pago.monto} el ${pago.fecha}`);
    const abierto = cobros.find((c) => ["pending", "partial", "overdue"].includes(c.status));
    if (abierto) await Invoice.updateOne({ _id: abierto._id }, { dueDate: fecha });
    return `Acuerdo: paga $${pago.monto} el ${pago.fecha} (cobro pendiente con esa fecha).`;
  }

  if (pago.tipo === "manual") {
    const fecha = diaEcAFecha(pago.fecha);
    const periodo = periodoEc(fecha);
    const cobros = await stripeCobrosService.asegurarCobro(client, periodo, pago.monto, fecha, `Cobro del primer pago del alta`);
    const abiertos = cobros.filter((c) => ["pending", "partial", "overdue"].includes(c.status));
    await paymentService.settle(
      {
        clientId: String(client._id),
        amount: pago.monto,
        paidAt: fecha,
        method: pago.metodo as PaymentMethod,
        reference: pago.referencia,
        notes: "Primer pago del alta",
        invoiceIds: abiertos.map((c) => String(c._id)),
      },
      jwt
    );
    return `Primer pago: $${pago.monto} el ${pago.fecha} (${pago.metodo}) aplicado a ${periodo}.`;
  }

  const cargo = v.cargo as StripeChargeRow;
  if (cargo.customerId) await stripeCobrosService.vincularSiFalta(client, cargo.customerId, jwt);
  const r = await stripeCobrosService.aplicarCargo(client, cargo, { actor: jwt, registradoPor: actor?.name || "Alta", origen: "alta" });
  if (r.tipo !== "duplicado") await stripeCobrosService.cerrarEnBandeja(cargo.id, r, jwt);
  if (cargo.customerId) await stripeCobrosService.aplicarPendientesDelPerfil(client, cargo.customerId, jwt, cargo.id);
  return r.detalle;
}

/** (e) Método stripe con correo: si en Stripe hay UN solo perfil con ese correo y está libre, se vincula. */
export async function autoVincularAlCrear(client: IClient) {
  if (client.paymentMethod !== "stripe" || !client.contactEmail || client.stripeCustomerId || !stripeService.isConfigured()) return null;
  const perfiles = await stripeService.customersByEmail(client.contactEmail);
  if (perfiles.length !== 1) return null;
  const ok = await stripeCobrosService.vincularSiFalta(client, perfiles[0].id, undefined, true).catch(() => false);
  if (!ok) return null;
  await stripeCobrosService.aplicarPendientesDelPerfil(client, perfiles[0].id);
  return perfiles[0].id;
}

export const clientAltaService = { validarPrimerPago, armarAlta, aplicarPrimerPago, autoVincularAlCrear, primerPagoSchema, hoyEc };
