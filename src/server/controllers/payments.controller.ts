import type { Request, Response } from 'express';
import type { AuthRequest } from '../middleware/auth.middleware.ts';
import { PaymentServiceError } from '../paystack.ts';
import { paymentService } from '../services/payment.service.ts';
import {
  parseInitializePaymentRequest,
  parsePaystackWebhookRequest,
  parseVerifyPaymentRequest,
} from '../validators/payment.validator.ts';

export async function initializePayment(req: AuthRequest, res: Response) {
  try {
    const { bookingId, appUrl } = parseInitializePaymentRequest(req);
    const result = await paymentService.initializePayment({
      bookingId,
      userId: req.authUser!.id,
      appUrl,
    });

    res.json(result);
  } catch (err) {
    if (err instanceof PaymentServiceError) {
      return res
        .status(err.statusCode)
        .json({ error: err.message, code: err.code });
    }
    console.error('Payment init error:', err);
    res.status(500).json({ error: 'Unable to initialize payment.' });
  }
}

export async function verifyPayment(req: AuthRequest, res: Response) {
  try {
    const { reference, sandboxConfirm } = parseVerifyPaymentRequest(req);
    const finalized = await paymentService.verifyPayment({
      reference,
      sandboxConfirm,
      userId: req.authUser!.id,
      userRole: req.authUser!.role,
    });

    res.json(finalized);
  } catch (err) {
    if (err instanceof PaymentServiceError) {
      return res
        .status(err.statusCode)
        .json({ error: err.message, code: err.code });
    }
    console.error('Payment verify error:', err);
    res.status(500).json({ error: 'Unable to verify payment.' });
  }
}

export async function handlePaystackWebhook(req: Request, res: Response) {
  try {
    const webhookInput = parsePaystackWebhookRequest(req);
    const outcome = await paymentService.handleWebhook(webhookInput);
    res.status(outcome.status).json(outcome.body);
  } catch (err) {
    if (err instanceof PaymentServiceError) {
      return res
        .status(err.statusCode)
        .json({ error: err.message, code: err.code });
    }
    console.error('Paystack webhook error:', err);
    res.status(500).json({ error: 'Webhook processing error.' });
  }
}

export async function listMyPayments(req: AuthRequest, res: Response) {
  try {
    const payload = await paymentService.listCustomerPayments(req.authUser!.id);
    res.json(payload);
  } catch (err) {
    console.error('List my payments error:', err);
    res.status(500).json({ error: 'Unable to load payment history.' });
  }
}
