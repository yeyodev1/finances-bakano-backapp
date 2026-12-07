import { Router } from "express";
import * as stripeController from "../controllers/stripe.controller";
import { authMiddleware } from "../middlewares/auth.middleware";
import { toHandler } from "../utils/expressHandler.util";
import { requireStaff } from "../middlewares/role.middleware";
import { validate } from "../middlewares/validate.middleware";
import { asignarSchema, descartarSchema, importChargesSchema, linkCustomerSchema } from "../validators/stripe.schema";

// El webhook NO va acá: necesita el body crudo y se monta directo en app.ts.

const auth = toHandler(authMiddleware);
const canWrite = requireStaff;

const stripeRouter = Router();
stripeRouter.use(auth);

stripeRouter.get("/status", stripeController.status);

// Cobros de Stripe: buscador, bandeja por asignar y ficha del cliente.
stripeRouter.get("/buscar", canWrite, stripeController.buscar);
stripeRouter.get("/por-asignar", canWrite, stripeController.porAsignar);
stripeRouter.get("/por-asignar/contar", stripeController.contarPorAsignar);
stripeRouter.post("/asignar", canWrite, validate(asignarSchema), stripeController.asignar);
stripeRouter.post("/por-asignar/:chargeId/descartar", canWrite, validate(descartarSchema), stripeController.descartar);
stripeRouter.get("/cliente/:clientId", stripeController.fichaCliente);
// Limpiezas de una sola vez (ver por defecto, aplicar=true escribe). Nunca tocan Stripe.
// Ver lo puede quien cobra; aplicar (escribe) es solo de superadmin: lo revisa el controlador.
stripeRouter.post("/mantenimiento/:que", canWrite, stripeController.mantenimiento);
stripeRouter.get("/import/customers", canWrite, stripeController.listCustomers);
stripeRouter.post(
  "/import/link",
  canWrite,
  validate(linkCustomerSchema),
  stripeController.linkCustomer
);
// Sin :stripeCustomerId quita TODOS los perfiles; con él, solo ese.
stripeRouter.delete("/import/link/:clientId", canWrite, stripeController.unlinkCustomer);
stripeRouter.delete(
  "/import/link/:clientId/:stripeCustomerId",
  canWrite,
  stripeController.unlinkCustomer
);
stripeRouter.post(
  "/import/charges",
  canWrite,
  validate(importChargesSchema),
  stripeController.importCharges
);

export default stripeRouter;
