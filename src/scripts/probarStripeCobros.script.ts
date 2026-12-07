// Auto-chequeo de cobros de Stripe y alta con primer pago. `pnpm probar:stripe`
// Sin base: clasificación CRM, sugerencias, período en hora Ecuador, fechas de día y CONTRATO 1.
// Con DB_URI (solo lectura): idempotencia por id del cargo guardado como stripeChargeId o como referencia.
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { env } from "../config/env";
import { esRecargaCrm } from "../services/crmConsumption.service";
import { sugerir } from "../services/stripe.cobros.service";
import { primerPagoSchema } from "../services/client.alta.service";
import { periodoEc } from "../utils/date.util";
import { parteReferencia, repartir } from "../services/payment.allocation";
import { dayDateSchema } from "../validators/common.schema";

// 1. Recarga CRM vs mensualidad (casos reales del Stripe de Bakano, dic 2026).
const crm = (monto: number, textos: string[], mensualidades: number[] = [400]) => esRecargaCrm({ monto, textos, mensualidades });
assert.equal(crm(25, ["Subscription update", "1 × WhatsApp (at $25.00 / month)"]), true, "WhatsApp es CRM");
assert.equal(crm(1, ["Subscription update", "1 × BAKANO START (at $1.00 / month)"], [420]), true, "plan SaaS es CRM");
assert.equal(crm(10, ["Auto-Recharge for Sub-Account - Master Crepes of USD 10 was successfully added to the wallet"], [10]), true, "recarga de billetera siempre es CRM");
assert.equal(crm(420, ["Subscription update", "1 × MKT - Gestión de pauta y contenido soft"], [420]), false, "mensualidad de servicio");
assert.equal(crm(120, ["1 × $120 PAGO CRM BAKANO (at $120.00 / month)"], [120]), false, "si es SU mensualidad, es servicio aunque diga CRM");
assert.equal(crm(30, ["Subscription update"], [30]), false, "mensualidad baja de un cliente no es CRM");
assert.equal(crm(20, ["1 × SERVIDORES WEBS (at $20.00 / month)"]), false, "hosting es servicio");
assert.equal(crm(30, ["Subscription update"]), true, "sin pistas: menor a $50 es CRM (shortcut)");
assert.equal(crm(300, ["Subscription update"]), false, "sin pistas: $300 es servicio");

// 2. Sugerencias: vinculado/correo > nombre > monto.
const clientes = [
  { _id: "a", name: "Scarlett Cordova", contactEmail: "cordovaortiz8@gmail.com", amount: 400, stripeCustomerIds: [] },
  { _id: "b", name: "La Parrilla del Ñato", contactEmail: "otro@x.com", amount: 420, stripeCustomerIds: ["cus_P"] },
  { _id: "c", name: "Frutabar", amount: 400, stripeCustomerIds: [] },
];
let s = sugerir({ monto: 400, email: "CordovaOrtiz8@gmail.com", nombre: "Scarlett", customerId: "cus_X" }, clientes);
assert.equal(s[0].clientId, "a");
assert.match(s[0].motivo, /Mismo correo/);
assert.equal(s[1].clientId, "c", "Frutabar solo por monto, después");
s = sugerir({ monto: 1, email: null, nombre: "Sandro", customerId: "cus_P" }, clientes);
assert.equal(s[0].clientId, "b");
assert.match(s[0].motivo, /ya está vinculado/);
s = sugerir({ monto: 999, email: null, nombre: "La parrilla del Nato", customerId: null }, clientes);
assert.equal(s[0].clientId, "b");
assert.match(s[0].motivo, /Nombre parecido/);
assert.equal(sugerir({ monto: 7, email: null, nombre: "Zzz", customerId: null }, clientes).length, 0);

// 3. Período del cargo en hora Ecuador (Vercel corre en UTC).
assert.equal(periodoEc(new Date("2026-12-01T03:00:00Z")), "2026-11", "30 nov 22:00 en Ecuador es noviembre");
assert.equal(periodoEc(new Date("2026-12-01T05:00:00Z")), "2026-12");
assert.equal(periodoEc(new Date("2026-12-31T23:30:00Z")), "2026-12");

// 4. Fechas de día a mediodía de Ecuador (bug 6 dic que se veía 5 dic).
const d = dayDateSchema.parse("2026-12-06") as Date;
assert.equal(d.toISOString(), "2026-12-06T17:00:00.000Z");
assert.equal((dayDateSchema.parse("2026-12-06T08:00:00Z") as Date).toISOString(), "2026-12-06T08:00:00.000Z");

// 5. CONTRATO 1.
const ok = (v: unknown) => assert.equal(primerPagoSchema.safeParse(v).success, true, JSON.stringify(v));
const no = (v: unknown) => assert.equal(primerPagoSchema.safeParse(v).success, false, JSON.stringify(v));
ok({ tipo: "stripe", stripeChargeId: "ch_3UjoOt606jnHEf4n0XQfTT1L" });
ok({ tipo: "manual", monto: 400, fecha: "2026-12-06", metodo: "transferencia", referencia: "123" });
ok({ tipo: "acuerdo", fecha: "2026-12-15", monto: 400 });
ok({ tipo: "cortesia", motivo: "Canje con influencer" });
no({ tipo: "stripe", stripeChargeId: "pi_123" });
no({ tipo: "manual", monto: 0, fecha: "2026-12-06", metodo: "transferencia" });
no({ tipo: "manual", monto: 400, fecha: "06/12/2026", metodo: "transferencia" });
no({ tipo: "manual", monto: 400, fecha: "2026-12-06", metodo: "stripe" });
no({ tipo: "cortesia", motivo: "" });
no({ tipo: "regalo" });

// 6. Cargo que cubre un cobro dividido (La Capilla 125 + 125): se reparte y solo la parte 1 lleva el ch_.
const partes = repartir([{ period: "2026-12", status: "pending", amount: 125 }, { period: "2026-12", status: "pending", amount: 125 }] as never[], 250);
assert.deepEqual(partes.map((p) => p.parte), [125, 125]);
assert.equal(parteReferencia("ch_1", 2), "parte 2 de ch_1");
assert.equal(parteReferencia("TRX-9", 2), "TRX-9", "referencias que no son de Stripe se repiten igual");
assert.equal(/^(ch|pi|py)_/.test(parteReferencia("ch_1", 2)), false, "la parte 2 no se confunde con otro cargo");

async function idempotencia() {
  if (!env.dbUri) return console.log("probar:stripe sin DB_URI: se salta la idempotencia");
  const { pagoConCargo } = await import("../services/payment.service");
  const { Payment } = await import("../models");
  await mongoose.connect(env.dbUri, { serverSelectionTimeoutMS: 20000 });
  try {
    const conId = await Payment.findOne({ stripeChargeId: { $regex: /^ch_/ } }).lean();
    if (conId) assert.equal(String((await pagoConCargo(conId.stripeChargeId as string))?._id), String(conId._id), "por stripeChargeId");
    const conRef = await Payment.findOne({ reference: { $regex: /^ch_/ } }).lean();
    if (conRef) assert.ok(await pagoConCargo(conRef.reference as string), "por referencia");
    assert.equal(await pagoConCargo("ch_no_existe_jamas"), null);
  } finally {
    await mongoose.disconnect();
  }
}

idempotencia()
  .then(() => console.log("probar:stripe OK"))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
