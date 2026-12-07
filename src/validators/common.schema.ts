import { z } from "zod";

export const objectIdSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{24}$/, "Identificador inválido");

export const idParamSchema = z.object({ id: objectIdSchema });

export const periodSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Período inválido. Formato esperado YYYY-MM");

export const booleanish = z
  .union([z.boolean(), z.enum(["true", "false", "1", "0"])])
  .transform((value) => value === true || value === "true" || value === "1");

export const paginationSchema = {
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
};

export const dateSchema = z.coerce.date({ message: "Fecha inválida" });

/**
 * Fecha de calendario (inicio, baja, cobro): "AAAA-MM-DD" se guarda a mediodía de
 * Ecuador (17:00Z). Con z.coerce.date quedaba a las 00:00Z y en Ecuador se veía el
 * día anterior (bug del 6 dic que se mostraba 5 dic).
 */
export const dayDateSchema = z.preprocess(
  (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T12:00:00-05:00` : v),
  z.coerce.date({ message: "Fecha inválida" })
);
