import type { Express } from 'express';
import { createAuthRouter } from './auth.routes.ts';
import {
  createBookingsRouter,
  createPricingRouter,
} from './bookings.routes.ts';
import { registerDocsRoutes } from './docs.routes.ts';
import { registerLegacyApiRoutes } from './legacy-api.ts';
import { createNotificationsRouter } from './notifications.routes.ts';
import { createPaymentsRouter } from './payments.routes.ts';
import { createReviewsRouter } from './reviews.routes.ts';
import { createSystemRouter } from './system.routes.ts';

export function registerApiRoutes(app: Express): void {
  app.use('/api', createSystemRouter());
  app.use('/api/auth', createAuthRouter());
  app.use('/api/notifications', createNotificationsRouter());
  app.use('/api/pricing', createPricingRouter());
  app.use('/api/bookings', createBookingsRouter());
  app.use('/api/payments', createPaymentsRouter());
  app.use('/api/reviews', createReviewsRouter());

  registerLegacyApiRoutes(app);
  registerDocsRoutes(app);
}


