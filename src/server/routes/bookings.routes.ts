import { Router } from 'express';
import {
  calculateQuote,
  cancelBooking,
  createBooking,
  getBookingDetail,
  listCustomerBookings,
  openBookingDispute,
} from '../controllers/bookings.controller.ts';
import { createBookingReview } from '../controllers/reviews.controller.ts';
import { requireAuth } from '../middleware/auth.middleware.ts';

export function createPricingRouter(): Router {
  const router = Router();

  router.post('/quote', calculateQuote);

  return router;
}

export function createBookingsRouter(): Router {
  const router = Router();

  router.post('/', requireAuth, createBooking);
  router.get('/', requireAuth, listCustomerBookings);
  router.get('/:id', requireAuth, getBookingDetail);
  router.post('/:id/cancel', requireAuth, cancelBooking);
  router.post('/:id/dispute', requireAuth, openBookingDispute);
  router.post('/:id/review', requireAuth, createBookingReview);

  return router;
}
