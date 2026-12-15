import type { Request } from 'express';
import { parsePositiveIntId } from '../utils/parsers.ts';

export type CreateReviewValidationResult =
  | {
      ok: true;
      data: {
        bookingId: number;
        rating: number;
        comment: string;
      };
    }
  | {
      ok: false;
      status: 400 | 404;
      error: string;
    };

export function validateCreateReviewRequest(
  req: Request
): CreateReviewValidationResult {
  const rawRating = Number(req.body?.rating || 5);
  const rating = Number.isFinite(rawRating)
    ? Math.min(5, Math.max(1, rawRating))
    : 5;
  const comment = String(req.body?.comment || '').trim();

  if (comment.length < 4) {
    return {
      ok: false,
      status: 400,
      error: 'Please enter a short review comment.',
    };
  }

  const bookingId = parsePositiveIntId(req.params.id);
  if (bookingId === null) {
    return {
      ok: false,
      status: 404,
      error: 'Booking not found.',
    };
  }

  return {
    ok: true,
    data: {
      bookingId,
      rating,
      comment,
    },
  };
}
