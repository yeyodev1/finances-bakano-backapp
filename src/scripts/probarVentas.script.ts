// Auto-chequeo de las reglas de ventas_cerradas (sin base ni Stripe). `pnpm probar:ventas`
import assert from "node:assert/strict";
import { clasificarCargo, enFinanzas, nombreComparable, pagoAManoDelCargo, rangoEcuador } from "../services/mcp.ventas.reglas";

const d = (t: string) => new Date(`${t}T12:00:00-05:00`);
const desde = new Date("2026-11-30T00:00:00-05:00");

// Tipo de cargo (casos reales de la semana del 30 nov 2026).
assert.equal(clasificarCargo(null, desde), "sin_cliente");
assert.equal(clasificarCargo({ startDate: d("2026-08-04"), isArchived: true }, desde), "reingreso"); // Donatus
assert.equal(clasificarCargo({ startDate: d("2026-12-01") }, desde), "venta_nueva"); // SIACON
assert.equal(clasificarCargo({ startDate: d("2026-11-28") }, desde), "venta_nueva"); // 2 días antes: margen de 3
assert.equal(clasificarCargo({ startDate: d("2026-06-10") }, desde), "renovacion"); // FILTT

// Donatus ya reactivado (8 dic): sigue siendo reingreso; reactivado hace meses no.
assert.equal(clasificarCargo({ startDate: d("2026-08-04"), reactivadoEn: d("2026-12-09") }, desde), "reingreso");
assert.equal(clasificarCargo({ startDate: d("2026-08-04"), reactivadoEn: d("2026-09-01") }, desde), "renovacion");
assert.equal(nombreComparable("Donatus "), nombreComparable("DONATUS"));
assert.equal(nombreComparable("ALEBARRETOSTUDIO"), nombreComparable("Ale Barreto Studio"));

// Cargo sin cliente por Stripe → el pago a mano (método stripe) del mismo monto y fecha.
const manual = (id: string, monto: number, dia: string, extra = {}) => ({ id, clientId: id, amount: monto, paidAt: d(dia), method: "stripe", ...extra });
assert.equal(pagoAManoDelCargo({ monto: 500, fecha: d("2026-12-03") }, [manual("ale", 500, "2026-12-03")])?.id, "ale");
assert.equal(pagoAManoDelCargo({ monto: 500, fecha: d("2026-12-03") }, [manual("a", 500, "2026-12-03"), manual("b", 500, "2026-12-04")]), null); // ambiguo
assert.equal(pagoAManoDelCargo({ monto: 500, fecha: d("2026-12-03") }, [manual("t", 500, "2026-12-03", { method: "transferencia" })]), null);
assert.equal(pagoAManoDelCargo({ monto: 500, fecha: d("2026-12-03") }, [manual("l", 500, "2026-12-03", { stripeChargeId: "ch_otro" })]), null);

// ¿Está en Finanzas?
const cargo = { id: "ch_1", monto: 450, fecha: d("2026-12-01") };
assert.deepEqual(enFinanzas(cargo, [{ id: "p1", amount: 450, paidAt: d("2026-12-01"), stripeChargeId: "ch_1" }]), { estado: "ligado", pagoId: "p1" });
assert.deepEqual(enFinanzas(cargo, [{ id: "p2", amount: 450, paidAt: d("2026-12-01"), reference: "ch_1" }]), { estado: "ligado", pagoId: "p2" });
// SIACON: registrado a mano con el recibo 2692-5646 → el cargo sigue en "Stripe por asignar".
assert.deepEqual(enFinanzas(cargo, [{ id: "p3", amount: 450, paidAt: d("2026-12-02"), reference: "2692-5646" }]), { estado: "pagado_a_mano", pagoId: "p3" });
assert.equal(enFinanzas(cargo, [{ id: "p4", amount: 450, paidAt: d("2026-12-08") }]).estado, "falta"); // 7 días: no es el mismo
assert.equal(enFinanzas(cargo, [{ id: "p5", amount: 400, paidAt: d("2026-12-01") }]).estado, "falta"); // otro monto
assert.equal(enFinanzas(cargo, [{ id: "p6", amount: 450, paidAt: d("2026-12-01"), stripeChargeId: "ch_otro" }]).estado, "falta"); // es de otro cargo
assert.equal(enFinanzas(cargo, []).estado, "falta"); // Donatus 8 dic

// Rango en hora de Ecuador. Por defecto: lunes de la semana pasada → hoy.
const r = rangoEcuador(undefined, undefined, new Date("2026-12-09T20:00:00Z")); // mié 9 dic 15:00 EC
assert.equal(r.desde.toISOString(), "2026-11-30T05:00:00.000Z");
assert.equal(r.hasta.toISOString(), "2026-12-10T04:59:59.999Z");
const lunes = rangoEcuador(undefined, undefined, new Date("2026-12-07T15:00:00Z")); // lun 7 dic
assert.equal(lunes.desde.toISOString(), "2026-11-30T05:00:00.000Z");
assert.throws(() => rangoEcuador("2026-12-10", "2026-12-01"), /después/);
assert.throws(() => rangoEcuador("2026-01-01", "2026-12-01"), /Máximo/);
assert.throws(() => rangoEcuador("9/12/2026", undefined), /AAAA-MM-DD/);

console.log("probar:ventas OK");
