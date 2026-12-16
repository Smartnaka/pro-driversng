import { Router } from 'express';
import {
  adminBootstrap,
  deactivateAccount,
  getMe,
  setPartnerRole,
  setPassword,
  updateMe,
} from '../controllers/auth.controller.ts';
import { requireAuth } from '../middleware/auth.middleware.ts';

export function createAccountRouter(): Router {
  const router = Router();

  router.get('/me', requireAuth, getMe);
  router.patch('/me', requireAuth, updateMe);
  router.post('/partner-role', requireAuth, setPartnerRole);
  router.post('/set-password', requireAuth, setPassword);
  router.post('/deactivate', requireAuth, deactivateAccount);
  router.post('/admin-bootstrap', requireAuth, adminBootstrap);

  return router;
}
