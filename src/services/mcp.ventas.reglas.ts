/**
 * Reglas puras de "lo que se vendió" (MCP ventas_cerradas, pedido de Diego 2026-12-09):
 * qué es cada cargo de Stripe y si ya está en Finanzas. Sin base ni Stripe: se
 * prueban con `pnpm probar:ventas`.
 */

const DIA = 86_400_000;
/** Un pago a mano cuenta como el mismo cargo si está a ±4 días y ±$1. */
export const TOLERANCIA_DIAS = 4;
export const TOLERANCIA_MONTO = 1;
/** Cargos más chicos son planes o recargas del CRM, no mensualidades. */
export const MONTO_MINIMO_SERVICIO = 50;
/** Rango máximo de una consulta (Stripe se lee completo en ese rango). */
export const DIAS_MAXIMOS = 92;

export type TipoCargo = "venta_nueva" | "reingreso" | "renovacion" | "sin_cliente";
export type EstadoEnFinanzas = "ligado" | "pagado_a_mano" | "falta";

export interface ClienteDelCargo {
  startDate: Date;
  isArchived?: boolean;
  /** Última reactivación (vuelve tras una baja): también es reingreso. */
  reactivadoEn?: Date | null;
}

export interface PagoDelCliente {
  id: string;
  amount: number;
  paidAt: Date;
  stripeChargeId?: string | null;
  reference?: string | null;
}

/**
 * - sin cliente en Finanzas → `sin_cliente`
 * - cliente dado de baja que vuelve a pagar, o reactivado en el rango → `reingreso`
 * - cliente que empezó dentro del rango (con 3 días de margen) → `venta_nueva`
 * - el resto → `renovacion`
 */
export function clasificarCargo(cliente: ClienteDelCargo | null, desde: Date): TipoCargo {
  if (!cliente) return "sin_cliente";
  if (cliente.isArchived) return "reingreso";
  if (cliente.reactivadoEn && new Date(cliente.reactivadoEn).getTime() >= desde.getTime() - 3 * DIA) return "reingreso";
  if (new Date(cliente.startDate).getTime() >= desde.getTime() - 3 * DIA) return "venta_nueva";
  return "renovacion";
}

/**
 * ¿El cargo ya está en Finanzas?
 * - `ligado`: un pago lleva el id del cargo (stripeChargeId o referencia).
 * - `pagado_a_mano`: un pago del mismo cliente por el mismo monto a ±4 días, sin cargo
 *   de Stripe (alguien lo registró a mano: el cargo queda en "Stripe por asignar").
 * - `falta`: no hay nada.
 */
export function enFinanzas(
  cargo: { id: string; monto: number; fecha: Date },
  pagos: PagoDelCliente[]
): { estado: EstadoEnFinanzas; pagoId?: string } {
  const ligado = pagos.find((p) => p.stripeChargeId === cargo.id || p.reference === cargo.id);
  if (ligado) return { estado: "ligado", pagoId: ligado.id };
  const aMano = pagos.find(
    (p) =>
      !(p.stripeChargeId || "").startsWith("ch_") &&
      Math.abs(p.amount - cargo.monto) <= TOLERANCIA_MONTO &&
      Math.abs(new Date(p.paidAt).getTime() - new Date(cargo.fecha).getTime()) <= TOLERANCIA_DIAS * DIA
  );
  if (aMano) return { estado: "pagado_a_mano", pagoId: aMano.id };
  return { estado: "falta" };
}

/** Desde/hasta en hora de Ecuador (UTC−5): AAAA-MM-DD → [00:00, 23:59:59.999]. */
export function rangoEcuador(desdeTxt: string | undefined, hastaTxt: string | undefined, ahora = new Date()): { desde: Date; hasta: Date } {
  const leer = (t: string, fin: boolean) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) throw new Error(`Fecha inválida: "${t}" (usa AAAA-MM-DD)`);
    return new Date(`${t}T${fin ? "23:59:59.999" : "00:00:00.000"}-05:00`);
  };
  const hoyEc = new Date(ahora.getTime() - 5 * 3_600_000).toISOString().slice(0, 10);
  const hasta = leer(hastaTxt || hoyEc, true);
  let desde: Date;
  if (desdeTxt) desde = leer(desdeTxt, false);
  else {
    // Por defecto: el lunes de la semana pasada (semana pasada + esta).
    const h = new Date(`${hoyEc}T12:00:00-05:00`);
    const dow = (h.getUTCDay() + 6) % 7; // lunes = 0
    desde = leer(new Date(h.getTime() - (dow + 7) * DIA).toISOString().slice(0, 10), false);
  }
  if (desde > hasta) throw new Error("`desde` es después de `hasta`.");
  if (hasta.getTime() - desde.getTime() > DIAS_MAXIMOS * DIA) throw new Error(`Máximo ${DIAS_MAXIMOS} días por consulta.`);
  return { desde, hasta };
}

/** Nombre comparable: sin tildes, mayúsculas, espacios ni signos ("Donatus " = "DONATUS"). */
export function nombreComparable(t: string | null | undefined): string {
  return String(t || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/**
 * Cargo sin cliente por Stripe: ¿hay UN pago a mano (método stripe, sin cargo ligado)
 * del mismo monto y fecha? Entonces el cargo es de ese cliente (Ale Barreto, Tequecrunchese).
 */
export function pagoAManoDelCargo<T extends PagoDelCliente & { method?: string; clientId: unknown }>(
  cargo: { monto: number; fecha: Date },
  pagos: T[]
): T | null {
  const candidatos = pagos.filter(
    (p) =>
      p.method === "stripe" &&
      !(p.stripeChargeId || "").startsWith("ch_") &&
      !(p.reference || "").startsWith("ch_") &&
      Math.abs(p.amount - cargo.monto) <= TOLERANCIA_MONTO &&
      Math.abs(new Date(p.paidAt).getTime() - new Date(cargo.fecha).getTime()) <= TOLERANCIA_DIAS * DIA
  );
  return candidatos.length === 1 ? candidatos[0] : null;
}
