import { Router } from 'express';
import {
  createOwnerAvailabilityBlock,
  decideOwnerBooking,
  getOwnerDashboard,
  updateOwnerProfile,
} from '../controllers/owners.controller.ts';
import { requireAuth, requireRole } from '../middleware/auth.middleware.ts';

export function createOwnersRouter(): Router {
  const router = Router();

  router.get(
    '/me',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    getOwnerDashboard
  );
  router.patch(
    '/profile',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    updateOwnerProfile
  );
  router.post(
    '/availability',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    createOwnerAvailabilityBlock
  );
  router.post(
    '/bookings/:id/decision',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    decideOwnerBooking
  );

  return router;
}
