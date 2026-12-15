import { Router } from 'express';
import {
  addOwnerVehicleImage,
  createOwnerVehicle,
  deleteOwnerVehicle,
  deleteOwnerVehicleImage,
  getPublicVehicleDetails,
  listPublicVehicles,
  updateOwnerVehicle,
} from '../controllers/vehicles.controller.ts';
import { requireAuth, requireRole } from '../middleware/auth.middleware.ts';

export function createPublicVehiclesRouter(): Router {
  const router = Router();

  router.get('/', listPublicVehicles);
  router.get('/:id', getPublicVehicleDetails);

  return router;
}

export function createOwnerVehiclesRouter(): Router {
  const router = Router();

  router.post(
    '/',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    createOwnerVehicle
  );
  router.patch(
    '/:id',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    updateOwnerVehicle
  );
  router.post(
    '/:id/images',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    addOwnerVehicleImage
  );
  router.delete(
    '/:id/images/:imageId',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    deleteOwnerVehicleImage
  );
  router.delete(
    '/:id',
    requireAuth,
    requireRole('VEHICLE_OWNER', 'ADMIN'),
    deleteOwnerVehicle
  );

  return router;
}
