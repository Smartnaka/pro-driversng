import { Router } from 'express';
import {
  adminBootstrap,
  changePassword,
  confirmPasswordReset,
  deactivateAccount,
  firebaseSync,
  getMe,
  login,
  logout,
  logoutAll,
  register,
  requestPasswordReset,
  rotateSession,
  updateMe,
} from '../controllers/auth.controller.ts';
import { requireAuth } from '../middleware/auth.middleware.ts';

export function createAuthRouter(): Router {
  const router = Router();

  router.post('/register', register);
  router.post('/login', login);
  router.post('/firebase-sync', requireAuth, firebaseSync);
  router.post('/admin-bootstrap', requireAuth, adminBootstrap);
  router.post('/password-reset/request', requestPasswordReset);
  router.post('/password-reset/confirm', confirmPasswordReset);
  router.get('/me', requireAuth, getMe);
  router.post('/logout', logout);
  router.post('/logout-all', requireAuth, logoutAll);
  router.post('/session/rotate', requireAuth, rotateSession);
  router.patch('/me', requireAuth, updateMe);
  router.post('/me/password', requireAuth, changePassword);
  router.post('/me/deactivate', requireAuth, deactivateAccount);

  return router;
}
