import type { Request } from 'express';
import { getAppUrl } from '../config/env.ts';

export function parseInitializePaymentRequest(req: Request) {
  const bookingId = Number(req.body?.bookingId);
  const appUrl = getAppUrl() || `${req.protocol}://${req.get('host')}`;
  return { bookingId, appUrl };
}

export function parseVerifyPaymentRequest(req: Request) {
  const reference = String(req.body?.reference || '').trim();
  const sandboxConfirm = Boolean(req.body?.sandboxConfirm);
  return { reference, sandboxConfirm };
}

export function parsePaystackWebhookRequest(req: Request) {
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  return {
    rawBody,
    signatureHeader: req.headers['x-paystack-signature'],
    parsedBody: req.body,
  };
}
