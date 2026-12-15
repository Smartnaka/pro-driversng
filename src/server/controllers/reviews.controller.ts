import type { Request, Response } from 'express';
import type { AuthRequest } from '../middleware/auth.middleware.ts';
import {
  reviewService,
  ReviewServiceError,
} from '../services/review.service.ts';
import { validateCreateReviewRequest } from '../validators/review.validator.ts';

export async function listPublicReviews(_req: Request, res: Response) {
  try {
    const payload = await reviewService.listPublicReviews();
    res.json(payload);
  } catch (err) {
    console.error('Public reviews error:', err);
    res.status(500).json({ error: 'Unable to load customer reviews.' });
  }
}

export async function createBookingReview(req: AuthRequest, res: Response) {
  try {
    const validation = validateCreateReviewRequest(req);
    if (!validation.ok) {
      return res.status(validation.status).json({ error: validation.error });
    }

    const payload = await reviewService.createBookingReview({
      bookingId: validation.data.bookingId,
      customerId: req.authUser!.id,
      rating: validation.data.rating,
      comment: validation.data.comment,
    });

    res.status(201).json(payload);
  } catch (err) {
    if (err instanceof ReviewServiceError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('Review submission error:', err);
    res.status(500).json({ error: 'Unable to submit review.' });
  }
}
