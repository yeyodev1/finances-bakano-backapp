import { Client, Invoice, Payment } from "../models";
import { JwtPayload } from "../types/AuthRequest";
import { crmConsumptionService, esRecargaCrm, mensualidadesDe } from "./crmConsumption.service";
import { cargoStripeDe } from "./payment.service";
import { stripeService } from "./stripe.service";
import { cargoConLineas, enTandas } from "./stripe.cobros.service";

/**
 * Limpiezas de una sola vez para que no haya cobros duplicados (pedido de Diego,
 * 7 dic 2026). Todas corren en modo "ver" por defecto; solo escriben con aplicar=true.
 * Nada toca Stripe: ni reembolsos ni anulaciones allá.
 */

/** Pagos con método stripe y el ch_/pi_ escrito en la referencia pero sin stripeChargeId. */
async function cargosEnReferencia(aplicar = false) {
  const pagos = await Payment.find({
    method: "stripe",
    $or: [{ stripeChargeId: null }, { stripeChargeId: { $exists: false } }],
    reference: { $regex: /^(ch|py|pi)_/ },
  });
  const filas = [];
  for (const p of pagos) {
    const id = await cargoStripeDe({ reference: p.reference, method: "stripe" });
    const choque = id ? await Payment.findOne({ _id: { $ne: p._id }, stripeChargeId: id }).select("clientName amount").lean() : null;
    const fila = { pagoId: String(p._id), cliente: p.clientName, monto: p.amount, referencia: p.reference, cargo: id || null, choque: choque ? `${choque.clientName} $${choque.amount}` : null, aplicado: false };
    if (aplicar && id && !choque) {
      p.stripeChargeId = id;
      await p.save();
      fila.aplicado = true;
    }
    filas.push(fila);
  }
  return { total: filas.length, aplicados: filas.filter((f) => f.aplicado).length, filas };
}

/**
 * Recargas del CRM que quedaron como pago del servicio en cobros ya cubiertos.
 * Se verifica cada una en Stripe (descripción y producto) y que el cobro siga
 * pagado completo sin ella; si no, se deja y se reporta.
 */
async function recargasComoPago(aplicar = false, actor?: JwtPayload) {
  const pasados = await Payment.aggregate<{ _id: unknown; total: number }>([
    { $group: { _id: "$invoiceId", total: { $sum: "$amount" } } },
  ]);
  const invoices = await Invoice.find({ _id: { $in: pasados.map((p) => p._id) } }).lean();
  const sobrepagados = invoices.filter((inv) => {
    const total = pasados.find((p) => String(p._id) === String(inv._id))?.total || 0;
    return total > inv.amount + 0.009;
  });

  const filas = [];
  for (const inv of sobrepagados) {
    const pagos = await Payment.find({ invoiceId: inv._id }).sort({ amount: 1 });
    const client = await Client.findById(inv.clientId).lean();
    let pagado = pagos.reduce((a, p) => a + p.amount, 0);
    for (const p of pagos) {
      const cargoId = p.stripeChargeId || (/^ch_/.test(p.reference || "") ? p.reference : null);
      if (!cargoId || p.amount >= inv.amount) continue;
      const fila: Record<string, unknown> = {
        pagoId: String(p._id),
        cliente: p.clientName,
        periodo: p.period,
        monto: p.amount,
        cargo: cargoId,
        cobro: inv.amount,
        pagadoAntes: Math.round(pagado * 100) / 100,
      };
      let textos: string[] = [];
      try {
        const cargo = await stripeService.getCharge(cargoId);
        textos = [cargo.descripcion || "", ...(await stripeService.chargeLines(cargo.paymentIntentId))];
      } catch (error) {
        fila.veredicto = `No pude leerlo en Stripe: ${(error as Error).message}`;
        filas.push(fila);
        continue;
      }
      fila.stripe = textos.filter(Boolean).join(" · ");
      const crm = esRecargaCrm({ monto: p.amount, textos, mensualidades: mensualidadesDe(client) });
      const quedaPagado = pagado - p.amount >= inv.amount - 0.009;
      fila.veredicto = !crm ? "No parece recarga CRM: se deja" : !quedaPagado ? "El cobro quedaría pendiente: se deja" : "Recarga CRM: pasa a consumo";
      if (crm && quedaPagado) {
        if (aplicar) {
          await crmConsumptionService.reclassifyFromPayment(String(p._id), actor, "Recarga del CRM registrada como pago del servicio (limpieza de duplicados, dic 2026)");
          fila.aplicado = true;
        }
        pagado -= p.amount;
      }
      filas.push(fila);
    }
  }
  return { cobrosConExceso: sobrepagados.length, aplicados: filas.filter((f) => f.aplicado).length, filas };
}

/**
 * Solo lectura: pagos del servicio que en Stripe son del CRM (plan BAKANO START/PRO,
 * WhatsApp, recargas) aunque el cobro no esté pagado de más. Sacarlos deja el cobro
 * pendiente, así que no se tocan solos: los decide una persona (Anderson Boscán, dic 2026).
 */
async function crmEnServicio() {
  const pagos = await Payment.find({ stripeChargeId: { $regex: /^ch_/ } }).lean();
  const clientes = new Map((await Client.find({ _id: { $in: pagos.map((p) => p.clientId) } }).lean()).map((c) => [String(c._id), c]));
  const filas = await enTandas(pagos, 4, async (p) => {
    const { cargo, lineas } = await cargoConLineas(p.stripeChargeId as string);
    if (!cargo) return { pagoId: String(p._id), cliente: p.clientName, periodo: p.period, monto: p.amount, cargo: p.stripeChargeId, veredicto: "No pude leerlo en Stripe" };
    const textos = [cargo.descripcion || "", ...lineas];
    if (!esRecargaCrm({ monto: p.amount, textos, mensualidades: mensualidadesDe(clientes.get(String(p.clientId)) || null) })) return null;
    return { pagoId: String(p._id), cliente: p.clientName, periodo: p.period, monto: p.amount, cargo: p.stripeChargeId, stripe: textos.filter(Boolean).join(" · "), veredicto: "CRM aplicado como pago del servicio" };
  });
  const lista = filas.filter(Boolean) as Array<{ cliente: string; monto: number }>;
  const porCliente: Record<string, { pagos: number; total: number }> = {};
  for (const f of lista) {
    const k = f.cliente;
    porCliente[k] = porCliente[k] || { pagos: 0, total: 0 };
    porCliente[k].pagos++;
    porCliente[k].total = Math.round((porCliente[k].total + f.monto) * 100) / 100;
  }
  return { revisados: pagos.length, encontrados: lista.length, porCliente, filas: lista };
}

/**
 * Solo lectura: el mismo perfil de Stripe con dos o más suscripciones vivas del mismo
 * producto y monto. Eso cobra dos veces cada mes; anularla se hace a mano en Stripe.
 */
async function suscripcionesRepetidas() {
  const subs = await stripeService.allLiveSubscriptions();
  const grupos = new Map<string, typeof subs>();
  for (const s of subs) {
    const k = [s.customerId, s.producto, s.monto, s.intervalo].join("|");
    grupos.set(k, [...(grupos.get(k) || []), s]);
  }
  const repetidas = [...grupos.values()].filter((g) => g.length > 1);
  const ids = repetidas.map((g) => g[0].customerId);
  const clientes = await Client.find({ $or: [{ stripeCustomerId: { $in: ids } }, { stripeCustomerIds: { $in: ids } }] }).select("name stripeCustomerId stripeCustomerIds").lean();
  return {
    revisadas: subs.length,
    filas: repetidas.map((g) => ({
      customerId: g[0].customerId,
      cliente: clientes.find((c) => c.stripeCustomerId === g[0].customerId || (c.stripeCustomerIds || []).includes(g[0].customerId))?.name || null,
      producto: g[0].producto,
      monto: g[0].monto,
      intervalo: g[0].intervalo,
      cobraDeMasPorPeriodo: Math.round(g[0].monto * (g.length - 1) * 100) / 100,
      suscripciones: g.map((s) => ({ id: s.id, estado: s.estado, creada: s.creada, url: `https://dashboard.stripe.com/subscriptions/${s.id}` })),
    })),
  };
}

/**
 * Posibles duplicados hoy (solo lectura): dos cobros del mismo cliente y mes, cargos de
 * Stripe al mismo cliente por el mismo monto con menos de 3 días entre sí, y cobros
 * con más pagado que su monto.
 */
async function reporteDuplicados() {
  const mismoMes = await Invoice.aggregate<{ _id: { clientId: unknown; period: string }; n: number; cobros: Array<Record<string, unknown>> }>([
    { $match: { status: { $ne: "cancelled" } } },
    {
      $group: {
        _id: { clientId: "$clientId", period: "$period" },
        n: { $sum: 1 },
        cobros: { $push: { id: "$_id", cliente: "$clientName", parte: "$splitLabel", monto: "$amount", estado: "$status", anticipo: "$isAdvance" } },
      },
    },
    { $match: { n: { $gt: 1 } } },
  ]);
  const conPartes = new Set(
    (await Client.find({ "splits.1": { $exists: true } }).select("_id").lean()).map((c) => String(c._id))
  );
  const dosCobrosMismoMes = mismoMes
    .filter((g) => !conPartes.has(String(g._id.clientId)))
    .map((g) => ({ periodo: g._id.period, cobros: g.cobros }));

  const stripe = await Payment.find({ method: "stripe" }).sort({ clientId: 1, paidAt: 1 }).select("clientId clientName amount paidAt stripeChargeId reference period").lean();
  const cargosCercanos = [];
  for (let i = 1; i < stripe.length; i++) {
    const a = stripe[i - 1];
    const b = stripe[i];
    if (String(a.clientId) !== String(b.clientId) || Math.abs(a.amount - b.amount) > 0.009) continue;
    if (b.paidAt.getTime() - a.paidAt.getTime() < 3 * 86_400_000) {
      cargosCercanos.push({
        cliente: a.clientName,
        monto: a.amount,
        pagos: [a, b].map((p) => ({ id: String(p._id), fecha: p.paidAt, cargo: p.stripeChargeId || p.reference || null, periodo: p.period })),
      });
    }
  }

  const pasados = await Payment.aggregate<{ _id: unknown; total: number; n: number }>([
    { $group: { _id: "$invoiceId", total: { $sum: "$amount" }, n: { $sum: 1 } } },
  ]);
  const invoices = await Invoice.find({ _id: { $in: pasados.map((p) => p._id) } }).select("clientName period amount status").lean();
  const pagadosDeMas = invoices
    .map((inv) => {
      const p = pasados.find((x) => String(x._id) === String(inv._id))!;
      return { cobroId: String(inv._id), cliente: inv.clientName, periodo: inv.period, monto: inv.amount, pagado: Math.round(p.total * 100) / 100, pagos: p.n };
    })
    .filter((r) => r.pagado > r.monto + 0.009);

  return {
    resumen: {
      dosCobrosMismoMes: dosCobrosMismoMes.length,
      cargosStripeCercanos: cargosCercanos.length,
      cobrosPagadosDeMas: pagadosDeMas.length,
    },
    dosCobrosMismoMes,
    cargosCercanos,
    pagadosDeMas,
  };
}

export const stripeMantenimientoService = { cargosEnReferencia, recargasComoPago, reporteDuplicados, crmEnServicio, suscripcionesRepetidas };
