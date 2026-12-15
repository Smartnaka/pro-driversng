import { Router } from 'express';
import { listPublicReviews } from '../controllers/reviews.controller.ts';

export function createReviewsRouter(): Router {
  const router = Router();

  router.get('/public', listPublicReviews);

  return router;
}
