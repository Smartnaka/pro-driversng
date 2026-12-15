import {
  reviewRepository,
  type ReviewRepository,
} from '../repositories/review.repository.ts';

export class ReviewServiceError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'ReviewServiceError';
    this.statusCode = statusCode;
  }
}

export class ReviewService {
  constructor(private readonly repo: ReviewRepository = reviewRepository) {}

  async listPublicReviews() {
    const rows = await this.repo.findPublicReviews(6);
    return { reviews: rows };
  }

  async createBookingReview(params: {
    bookingId: number;
    customerId: number;
    rating: number;
    comment: string;
  }) {
    const booking = await this.repo.findBookingById(params.bookingId);
    if (!booking || booking.customerId !== params.customerId) {
      throw new ReviewServiceError(404, 'Booking not found.');
    }

    if (booking.status !== 'COMPLETED') {
      throw new ReviewServiceError(
        400,
        'You can review a booking once it is completed.'
      );
    }

    const existingId = await this.repo.findExistingReviewIdByBookingId(
      booking.id
    );
    if (existingId !== null) {
      throw new ReviewServiceError(
        409,
        'You have already reviewed this trip.'
      );
    }

    const created = await this.repo.createReviewAndUpdateDriverRating({
      bookingId: booking.id,
      customerId: params.customerId,
      driverId: booking.driverId,
      vehicleId: booking.vehicleId,
      rating: params.rating,
      comment: params.comment,
    });

    return { review: created };
  }
}

export const reviewService = new ReviewService();
