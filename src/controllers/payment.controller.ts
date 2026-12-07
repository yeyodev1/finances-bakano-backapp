import { Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.util";
import { paymentService, PaymentListQuery } from "../services/payment.service";
import { AuthRequest } from "../types/AuthRequest";
import { param } from "../utils/expressHandler.util";

export const list = asyncHandler(async (req: AuthRequest, res: Response) => {
  res.status(200).json(await paymentService.list(req.query as PaymentListQuery));
});

export const register = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { invoiceId, amount, paidAt, method, reference, notes, confirmarExceso } = req.body;

  const result = await paymentService.register(
    {
      invoiceId,
      amount,
      paidAt,
      method,
      reference,
      notes,
      confirmarExceso: confirmarExceso === true || confirmarExceso === "true",
      receipt: req.file?.buffer,
    },
    req.user
  );

  res.status(201).json(result);
});

/** Registra un pago único que salda varios cobros del mismo cliente. */
export const settle = asyncHandler(async (req: AuthRequest, res: Response) => {
  res.status(201).json(await paymentService.settle(req.body, req.user));
});

export const getById = asyncHandler(async (req: AuthRequest, res: Response) => {
  res.status(200).json(await paymentService.getById(param(req, "id")));
});

export const remove = asyncHandler(async (req: AuthRequest, res: Response) => {
  res.status(200).json(await paymentService.remove(param(req, "id"), req.user));
});
