import { Types } from "mongoose";
import { Client, IClient, Payment, User } from "../models";
import { CustomError } from "../errors/customError.error";
import { JwtPayload, UserRole } from "../types/AuthRequest";
import { clientLifecycleService } from "./client.lifecycle.service";
import { esRecargaCrm, mensualidadesDe } from "./crmConsumption.service";
import { stripeService } from "./stripe.service";
import { cargosEnRango } from "./stripe.rango.service";
import { MONTO_MINIMO_SERVICIO, clasificarCargo, enFinanzas, nombreComparable, pagoAManoDelCargo, rangoEcuador } from "./mcp.ventas.reglas";
import { stripeCobrosService } from "./stripe.cobros.service";

/**
 * Lo que se vendió en un rango, visto desde Finanzas y Stripe (MCP `ventas_cerradas`,
 * pedido de Diego 2026-12-09), y reactivar a un cliente dado de baja que vuelve.
 * Metrics junta esto con las llamadas de venta del CRM.
 */

const DIA = 86_400_000;
const dinero = (n: number | null | undefined) => Math.round((Number(n) || 0) * 100) / 100;

async function quien(email: string | undefined, superadminMetrics: boolean): Promise<{ payload: JwtPayload; role: UserRole }> {
  const correo = String(email || "").trim().toLowerCase();
  if (!correo) throw new CustomError("Falta la persona que hace la consulta.", 401);
  const user = await User.findOne({ email: correo, isActive: true }).select("_id name email role").lean();
  if (user) return { role: user.role as UserRole, payload: { _id: String(user._id), email: user.email, name: user.name, role: user.role as UserRole } };
  if (superadminMetrics) {
    return { role: "superadmin", payload: { _id: undefined as unknown as string, email: correo, name: `${correo} (superadmin Metrics)`, role: "superadmin" } };
  }
  throw new CustomError(`${correo} no tiene usuario activo en Bakano Finanzas.`, 403);
}

function clienteCorto(c: IClient | Record<string, any>) {
  return {
    id: String(c._id),
    nombre: c.name,
    deBaja: Boolean(c.isArchived),
    tipoCobro: c.billingType,
    monto: dinero(c.amount),
    metodo: c.paymentMethod,
    desde: c.startDate,
    workspaceId: c.workspaceId || null,
    contactoCorreo: c.contactEmail || null,
  };
}

async function ventas(email: string | undefined, entrada: { desde?: string; hasta?: string }, superadminMetrics = false) {
  await quien(email, superadminMetrics);
  let rango: { desde: Date; hasta: Date };
  try {
    rango = rangoEcuador(entrada.desde, entrada.hasta);
  } catch (e: any) {
    throw new CustomError(e.message, 400);
  }
  const { desde, hasta } = rango;

  // 1) Clientes que empezaron en el rango (altas), con lo que pagaron.
  // Los que no pagan (no_charge o $0) no son ventas (Phorus Studio, Joyería Simbad).
  const nuevos = (await Client.find({
    startDate: { $gte: new Date(desde.getTime() - 3 * DIA), $lte: hasta },
    billingType: { $ne: "no_charge" },
    amount: { $gt: 0 },
  }).lean()) as unknown as IClient[];

  // 2) Stripe del rango.
  const cargos = stripeService.isConfigured() ? await cargosEnRango(desde, hasta) : null;
  const exitosos = (cargos || []).filter((c) => c.estado === "succeeded" && !c.reembolsado);
  const grandes = exitosos.filter((c) => c.monto >= MONTO_MINIMO_SERVICIO);
  const cus = [...new Set(grandes.map((c) => c.customerId).filter(Boolean) as string[])];
  const correos = [...new Set(grandes.map((c) => (c.email || "").toLowerCase()).filter(Boolean))];
  const delStripe = (await Client.find({
    $or: [{ stripeCustomerId: { $in: cus } }, { stripeCustomerIds: { $in: cus } }, { contactEmail: { $in: correos } }],
  }).lean()) as unknown as IClient[];
  // Respaldo: el mismo nombre (único) o UN pago a mano con método stripe del mismo monto y fecha.
  const todos = (await Client.find({}).select("name startDate isArchived lifecycleHistory amount splits billingType paymentMethod workspaceId contactEmail stripeCustomerId stripeCustomerIds").lean()) as unknown as IClient[];
  const manuales = await Payment.find({ method: "stripe", paidAt: { $gte: new Date(desde.getTime() - 5 * DIA), $lte: new Date(hasta.getTime() + 5 * DIA) } })
    .select("clientId amount paidAt method reference stripeChargeId")
    .lean();
  const clientePorCargo = (c: { customerId: string | null; email: string | null; nombre: string | null; monto: number; fecha: Date }) => {
    const porStripe =
      delStripe.find((x) => c.customerId && (x.stripeCustomerId === c.customerId || (x.stripeCustomerIds || []).includes(c.customerId))) ||
      delStripe.find((x) => c.email && x.contactEmail === c.email.toLowerCase());
    if (porStripe) return porStripe;
    const nombre = nombreComparable(c.nombre);
    const mismos = nombre ? todos.filter((x) => nombreComparable(x.name) === nombre) : [];
    if (mismos.length === 1) return mismos[0];
    const pago = pagoAManoDelCargo(c, manuales.map((p) => ({ ...p, id: String(p._id) })));
    return pago ? todos.find((x) => String(x._id) === String(pago.clientId)) || null : null;
  };
  const reactivadoEn = (c: IClient) =>
    [...((c as any).lifecycleHistory || [])].reverse().find((h: any) => h.action === "reactivated")?.at ?? null;

  // Pagos de todos esos clientes (con margen de ±5 días para emparejar pagos a mano).
  const ids = todos.map((c) => c._id);
  const pagos = await Payment.find({ clientId: { $in: ids }, paidAt: { $gte: new Date(desde.getTime() - 5 * DIA), $lte: new Date(hasta.getTime() + 5 * DIA) } })
    .select("clientId amount paidAt method reference stripeChargeId period")
    .lean();
  const pagosDe = (id: unknown) =>
    pagos.filter((p) => String(p.clientId) === String(id)).map((p) => ({ id: String(p._id), amount: p.amount, paidAt: p.paidAt, stripeChargeId: p.stripeChargeId, reference: p.reference }));

  const filasStripe = [];
  for (const c of grandes) {
    const cliente = clientePorCargo(c);
    const lineas = await stripeService.chargeLines(c.paymentIntentId);
    if (esRecargaCrm({ monto: c.monto, textos: [c.descripcion, ...lineas], mensualidades: mensualidadesDe(cliente) })) continue;
    const fin = cliente ? enFinanzas(c, pagosDe(cliente._id)) : { estado: "falta" as const };
    filasStripe.push({
      chargeId: c.id,
      fecha: c.fecha,
      monto: dinero(c.monto),
      nombreEnStripe: c.nombre,
      correo: c.email,
      producto: lineas.join(" · ") || c.descripcion,
      tipo: clasificarCargo(cliente ? { startDate: cliente.startDate, isArchived: cliente.isArchived, reactivadoEn: reactivadoEn(cliente) } : null, desde),
      enFinanzas: fin.estado,
      pagoId: fin.pagoId ?? null,
      cliente: cliente ? clienteCorto(cliente) : null,
    });
  }

  return {
    rango: { desde, hasta },
    nuevos: nuevos.map((c) => {
      const mios = pagosDe(c._id).filter((p) => new Date(p.paidAt) <= new Date(hasta.getTime() + 5 * DIA));
      return { ...clienteCorto(c), cobrado: dinero(mios.reduce((s, p) => s + p.amount, 0)), pagos: mios.length };
    }),
    stripe: {
      conectado: cargos !== null,
      cargos: filasStripe,
      menoresIgnorados: exitosos.length - grandes.length,
      nota: `Sin cargos menores a $${MONTO_MINIMO_SERVICIO} ni recargas/planes del CRM.`,
    },
  };
}

async function reactivar(email: string | undefined, entrada: { cliente?: string; motivo?: string; confirmar?: boolean }, superadminMetrics = false) {
  const q = await quien(email, superadminMetrics);
  if (q.role !== "superadmin" && !superadminMetrics) throw new CustomError("Reactivar un cliente es solo de superadmin.", 403);
  const texto = String(entrada.cliente || "").trim();
  if (!texto) throw new CustomError("Dime qué cliente.", 400);
  const regex = { $regex: texto.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
  const candidatos = Types.ObjectId.isValid(texto)
    ? await Client.find({ $or: [{ _id: texto }, { workspaceId: texto }], isArchived: true })
    : await Client.find({ isArchived: true, $or: [{ name: regex }, { workspaceName: regex }, { contactName: regex }] }).limit(5);
  if (!candidatos.length) throw new CustomError(`No hay ningún cliente dado de baja que se parezca a "${texto}".`, 404);
  if (candidatos.length > 1) throw new CustomError(`Varios dados de baja coinciden: ${candidatos.map((c) => `${c.name} (${c._id})`).join(", ")}. Usa el id.`, 409);
  const c = candidatos[0];
  const motivo = String(entrada.motivo || "").trim();
  const vista = { cliente: clienteCorto(c), dadoDeBajaEl: c.archivedAt, motivoDeLaBaja: c.archiveReason ?? null };
  if (!entrada.confirmar) return { ...vista, vistaPrevia: true, siguiente: "Con motivo y confirmar=true se reactiva. Después registra el pago con finanzas_registrar_pago." };
  if (!motivo) throw new CustomError("Falta el motivo: por qué vuelve.", 400);
  await clientLifecycleService.reactivate(String(c._id), { notes: `${motivo} (MCP)` }, q.payload);
  return { ...vista, reactivado: true, siguiente: "Ya puedes registrar su pago (finanzas_registrar_pago) y, si cambió, su mensualidad (finanzas_ajustar_montos)." };
}

/** Ligar un cargo de Stripe a un cliente (la bandeja "Stripe por asignar"): si ya hay un pago a mano, lo adopta. */
async function asignarStripe(email: string | undefined, entrada: { cargo?: string; cliente?: string; confirmar?: boolean }, superadminMetrics = false) {
  const q = await quien(email, superadminMetrics);
  if (!["superadmin", "admin", "vendedor"].includes(q.role) && !superadminMetrics) throw new CustomError("Tu usuario de Finanzas solo puede consultar.", 403);
  const chargeId = String(entrada.cargo || "").trim();
  if (!/^ch_/.test(chargeId)) throw new CustomError("Dime el cargo de Stripe (ch_…).", 400);
  const texto = String(entrada.cliente || "").trim();
  if (!texto) throw new CustomError("Dime de qué cliente es.", 400);
  const regex = { $regex: texto.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
  const candidatos = Types.ObjectId.isValid(texto)
    ? await Client.find({ _id: texto })
    : await Client.find({ isArchived: { $ne: true }, $or: [{ name: regex }, { workspaceName: regex }] }).limit(5);
  if (!candidatos.length) throw new CustomError(`No encontré el cliente "${texto}".`, 404);
  if (candidatos.length > 1) throw new CustomError(`Varios coinciden: ${candidatos.map((c) => `${c.name} (${c._id})`).join(", ")}. Usa el id.`, 409);
  const c = candidatos[0];
  const cargo = await stripeService.getCharge(chargeId);
  const vista = { cargo: { id: cargo.id, monto: cargo.monto, fecha: cargo.fecha, nombreEnStripe: cargo.nombre, correo: cargo.email, estado: cargo.estado }, cliente: clienteCorto(c) };
  if (!entrada.confirmar) return { ...vista, vistaPrevia: true, siguiente: "Si es de este cliente, confirmar=true. Si ya tiene el pago a mano (método stripe), lo liga a ese pago; si no, registra el pago." };
  const r = await stripeCobrosService.asignar({ chargeId, clientId: String(c._id) }, q.payload);
  return { ...vista, listo: true, resultado: r.resultado, mensaje: r.mensaje };
}

export const mcpVentasService = { ventas, reactivar, asignarStripe };
