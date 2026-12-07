import { z } from "zod";
import { objectIdSchema } from "./common.schema";

export const linkCustomerSchema = z.object({
  clientId: objectIdSchema,
  stripeCustomerId: z
    .string()
    .trim()
    .regex(/^cus_[A-Za-z0-9]+$/, "El customer de Stripe debe tener la forma cus_..."),
});

export const importChargesSchema = z.object({
  clientId: objectIdSchema,
});

export const asignarSchema = z.object({
  chargeId: z.string().trim().regex(/^ch_[A-Za-z0-9]+$/, "El cargo de Stripe debe tener la forma ch_..."),
  clientId: objectIdSchema,
  /** Solo si el mes del cargo ya está pagado y la persona lo elige. */
  destino: z.enum(["mes_siguiente", "saldo_a_favor"]).optional(),
});

export const descartarSchema = z.object({
  motivo: z.string().trim().min(3, "Di por qué lo sacas de la bandeja."),
});
