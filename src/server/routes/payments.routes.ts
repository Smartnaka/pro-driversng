import { Router } from 'express';
import {
  handlePaystackWebhook,
  initializePayment,
  listMyPayments,
  verifyPayment,
} from '../controllers/payments.controller.ts';
import { requireAuth } from '../middleware/auth.middleware.ts';

export function createPaymentsRouter(): Router {
  const router = Router();

  router.post('/initialize', requireAuth, initializePayment);
  router.post('/verify', requireAuth, verifyPayment);
  router.post('/webhook/paystack', handlePaystackWebhook);
  router.get('/my', requireAuth, listMyPayments);

  return router;
}
