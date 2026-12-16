import type { Express } from 'express';
import { createAccountRouter } from './account.routes.ts';
import { createAdminRouter } from './admin.routes.ts';
import {
  createBookingsRouter,
  createPricingRouter,
} from './bookings.routes.ts';
import { registerDocsRoutes } from './docs.routes.ts';
import {
  createDriverDocumentsRouter,
  createDriverPortalRouter,
  createPublicDriversRouter,
} from './drivers.routes.ts';
import { createNotificationsRouter } from './notifications.routes.ts';
import { createOwnersRouter } from './owners.routes.ts';
import { createPaymentsRouter } from './payments.routes.ts';
import { createReviewsRouter } from './reviews.routes.ts';
import { createSystemRouter } from './system.routes.ts';
import {
  createOwnerVehiclesRouter,
  createPublicVehiclesRouter,
} from './vehicles.routes.ts';

export function registerApiRoutes(app: Express): void {
  app.use('/api', createSystemRouter());
  app.use('/api/account', createAccountRouter());
  app.use('/api/notifications', createNotificationsRouter());
  app.use('/api/drivers', createPublicDriversRouter());
  app.use('/api/driver', createDriverPortalRouter());
  app.use('/api/driver-documents', createDriverDocumentsRouter());
  app.use('/api/cars', createPublicVehiclesRouter());
  app.use('/api/owner/vehicles', createOwnerVehiclesRouter());
  app.use('/api/owner', createOwnersRouter());
  app.use('/api/pricing', createPricingRouter());
  app.use('/api/bookings', createBookingsRouter());
  app.use('/api/payments', createPaymentsRouter());
  app.use('/api/reviews', createReviewsRouter());
  app.use('/api/admin', createAdminRouter());

  registerDocsRoutes(app);
}
