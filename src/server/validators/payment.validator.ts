import type { Request } from 'express';
import { getFrontendUrl } from '../config/env.ts';
import { isOriginAllowedForCors } from '../middleware/cors.middleware.ts';

export function parseInitializePaymentRequest(req: Request) {
  const bookingId = Number(req.body?.bookingId);
  const rawOrigin = Array.isArray(req.headers.origin)
    ? req.headers.origin[0]
    : req.headers.origin;
  const trustedOrigin =
    rawOrigin && isOriginAllowedForCors(rawOrigin, req.headers)
      ? new URL(rawOrigin.trim()).origin
      : undefined;
  const appUrl =
    getFrontendUrl() || trustedOrigin || `${req.protocol}://${req.get('host')}`;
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
