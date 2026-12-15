import { Router } from 'express';
import {
  approveAdminVehicle,
  deactivateAdminBootstrap,
  getAdminAuditLogs,
  getAdminBootstrapStatus,
  getAdminOverview,
  refundAdminBooking,
  updateAdminBooking,
  updateAdminUser,
  updateCommissionSettings,
  verifyAdminDriver,
  verifyAdminOwner,
} from '../controllers/admin.controller.ts';
import { requireAuth, requireRole } from '../middleware/auth.middleware.ts';
import {
  adminIpFloodRateLimit,
  adminMutationRateLimit,
  adminReadRateLimit,
  adminSensitiveRateLimit,
} from '../middleware/rate-limit.middleware.ts';

export function createAdminRouter(): Router {
  const router = Router();

  router.use(adminIpFloodRateLimit);

  router.get(
    '/overview',
    requireAuth,
    requireRole('ADMIN'),
    adminReadRateLimit,
    getAdminOverview
  );

  router.post(
    '/drivers/:id/verify',
    requireAuth,
    requireRole('ADMIN'),
    adminMutationRateLimit,
    verifyAdminDriver
  );

  router.post(
    '/owners/:id/verify',
    requireAuth,
    requireRole('ADMIN'),
    adminMutationRateLimit,
    verifyAdminOwner
  );

  router.post(
    '/vehicles/:id/approve',
    requireAuth,
    requireRole('ADMIN'),
    adminMutationRateLimit,
    approveAdminVehicle
  );

  router.patch(
    '/bookings/:id',
    requireAuth,
    requireRole('ADMIN'),
    adminMutationRateLimit,
    updateAdminBooking
  );

  router.post(
    '/bookings/:id/refund',
    requireAuth,
    requireRole('ADMIN'),
    adminSensitiveRateLimit,
    refundAdminBooking
  );

  router.patch(
    '/users/:id',
    requireAuth,
    requireRole('ADMIN'),
    adminSensitiveRateLimit,
    updateAdminUser
  );

  router.get(
    '/bootstrap/status',
    requireAuth,
    requireRole('ADMIN'),
    adminSensitiveRateLimit,
    getAdminBootstrapStatus
  );

  router.post(
    '/bootstrap/deactivate',
    requireAuth,
    requireRole('ADMIN'),
    adminSensitiveRateLimit,
    deactivateAdminBootstrap
  );

  router.get(
    '/audit-logs',
    requireAuth,
    requireRole('ADMIN'),
    adminSensitiveRateLimit,
    getAdminAuditLogs
  );

  router.patch(
    '/settings/commission',
    requireAuth,
    requireRole('ADMIN'),
    adminSensitiveRateLimit,
    updateCommissionSettings
  );

  return router;
}
