import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.util";
import { AuthRequest } from "../types/AuthRequest";
import { param } from "../utils/expressHandler.util";
import { CustomError } from "../errors/customError.error";
import { stripeService } from "../services/stripe.service";
import { stripeWebhookService } from "../services/stripe.webhook.service";
import { stripeImportService } from "../services/stripe.import.service";
import { stripeCobrosService } from "../services/stripe.cobros.service";
import { stripeMantenimientoService } from "../services/stripe.mantenimiento.service";


/**
 * Webhook público. Requiere el body crudo (se monta con express.raw en app.ts,
 * antes del express.json global) para poder verificar la firma.
 */
export const webhook = asyncHandler(async (req: Request, res: Response) => {
  const signature = req.headers["stripe-signature"];
  if (typeof signature !== "string") {
    throw new CustomError("Falta la cabecera stripe-signature", 400);
  }
  if (!Buffer.isBuffer(req.body)) {
    throw new CustomError("El webhook necesita el body crudo", 500);
  }

  const event = stripeService.constructWebhookEvent(req.body, signature);
  const result = await stripeWebhookService.handleEvent(event);

  res.status(200).json(result);
});

export const listCustomers = asyncHandler(async (_req: AuthRequest, res: Response) => {
  res.status(200).json({ customers: await stripeImportService.listCustomersWithSuggestions() });
});

export const linkCustomer = asyncHandler(async (req: AuthRequest, res: Response) => {
  const result = await stripeImportService.linkCustomer(req.body, req.user);
  // Al vincular, los cargos de ese perfil que esperaban en la bandeja se aplican (CRM a consumo).
  const pendientes = await stripeCobrosService.aplicarPendientesDelPerfil(result.client, req.body.stripeCustomerId, req.user);
  res.status(200).json({ ...result, pendientes });
});

export const buscar = asyncHandler(async (req: AuthRequest, res: Response) => {
  res.status(200).json(await stripeCobrosService.buscar(String(req.query.q || "")));
});

export const porAsignar = asyncHandler(async (req: AuthRequest, res: Response) => {
  res.status(200).json(await stripeCobrosService.porAsignar(Number(req.query.pagina) || 1));
});

export const contarPorAsignar = asyncHandler(async (_req: AuthRequest, res: Response) => {
  res.status(200).json(await stripeCobrosService.contarPorAsignar());
});

export const asignar = asyncHandler(async (req: AuthRequest, res: Response) => {
  res.status(200).json(await stripeCobrosService.asignar(req.body, req.user));
});

export const descartar = asyncHandler(async (req: AuthRequest, res: Response) => {
  res.status(200).json(await stripeCobrosService.descartar(param(req, "chargeId"), req.body?.motivo, req.user));
});

export const fichaCliente = asyncHandler(async (req: AuthRequest, res: Response) => {
  res.status(200).json(await stripeCobrosService.fichaStripe(param(req, "clientId")));
});

export const mantenimiento = asyncHandler(async (req: AuthRequest, res: Response) => {
  const aplicar = req.body?.aplicar === true;
  if (aplicar && req.user?.role !== "superadmin") throw new CustomError("Aplicar el mantenimiento es solo de superadmin; ver el reporte sí puedes.", 403);
  const que = param(req, "que");
  if (que === "cargos-en-referencia") return void res.status(200).json(await stripeMantenimientoService.cargosEnReferencia(aplicar));
  if (que === "recargas-crm") return void res.status(200).json(await stripeMantenimientoService.recargasComoPago(aplicar, req.user));
  if (que === "duplicados") return void res.status(200).json(await stripeMantenimientoService.reporteDuplicados());
  if (que === "crm-en-servicio") return void res.status(200).json(await stripeMantenimientoService.crmEnServicio());
  if (que === "suscripciones-repetidas") return void res.status(200).json(await stripeMantenimientoService.suscripcionesRepetidas());
  throw new CustomError("Mantenimiento desconocido", 404);
});


export const unlinkCustomer = asyncHandler(async (req: AuthRequest, res: Response) => {
  const stripeCustomerId = req.params.stripeCustomerId
    ? param(req, "stripeCustomerId")
    : undefined;
  res
    .status(200)
    .json(await stripeImportService.unlinkCustomer(param(req, "clientId"), stripeCustomerId, req.user));
});

export const importCharges = asyncHandler(async (req: AuthRequest, res: Response) => {
  res.status(200).json(await stripeImportService.importCharges(req.body.clientId, req.user));
});

export const status = asyncHandler(async (_req: AuthRequest, res: Response) => {
  res.status(200).json({
    configured: stripeService.isConfigured(),
    webhookConfigured: Boolean(process.env.STRIPE_WEBHOOK_SECRET),
  });
});
