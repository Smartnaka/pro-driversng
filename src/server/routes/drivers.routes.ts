import { Router } from 'express';
import {
  createDriverAvailabilityBlock,
  decideDriverBooking,
  deleteDriverAvailabilityBlock,
  getDriverDashboard,
  getDriverDocumentFile,
  getPublicDriverProfile,
  listPublicDrivers,
  updateDriverProfile,
  updateDriverTripStatus,
  uploadDriverDocument,
} from '../controllers/drivers.controller.ts';
import { requireAuth, requireRole } from '../middleware/auth.middleware.ts';

export function createPublicDriversRouter(): Router {
  const router = Router();

  router.get('/', listPublicDrivers);
  router.get('/:id', getPublicDriverProfile);

  return router;
}

export function createDriverPortalRouter(): Router {
  const router = Router();

  router.get('/me', requireAuth, requireRole('DRIVER', 'ADMIN'), getDriverDashboard);
  router.patch(
    '/profile',
    requireAuth,
    requireRole('DRIVER', 'ADMIN'),
    updateDriverProfile
  );
  router.post(
    '/documents',
    requireAuth,
    requireRole('DRIVER', 'ADMIN'),
    uploadDriverDocument
  );
  router.post(
    '/availability',
    requireAuth,
    requireRole('DRIVER', 'ADMIN'),
    createDriverAvailabilityBlock
  );
  router.delete(
    '/availability/:id',
    requireAuth,
    requireRole('DRIVER', 'ADMIN'),
    deleteDriverAvailabilityBlock
  );
  router.post(
    '/bookings/:id/decision',
    requireAuth,
    requireRole('DRIVER', 'ADMIN'),
    decideDriverBooking
  );
  router.post(
    '/bookings/:id/status',
    requireAuth,
    requireRole('DRIVER', 'ADMIN'),
    updateDriverTripStatus
  );

  return router;
}

export function createDriverDocumentsRouter(): Router {
  const router = Router();

  router.get('/:id/file', requireAuth, getDriverDocumentFile);

  return router;
}
