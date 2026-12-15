import { avg, desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  bookings,
  driverProfiles,
  reviews,
  users,
  vehicles,
} from '../../db/schema.ts';

import { bookingRepository } from './booking.repository.ts';

export interface CreateReviewRecordInput {
  bookingId: number;
  customerId: number;
  driverId: number | null;
  vehicleId: number | null;
  rating: number;
  comment: string;
}

export class ReviewRepository {
  async findPublicReviews(limit = 6) {
    return db
      .select({
        id: reviews.id,
        rating: reviews.rating,
        comment: reviews.comment,
        createdAt: reviews.createdAt,
        customerName: users.fullName,
        serviceType: bookings.serviceType,
        driverName: driverProfiles.fullName,
        vehicleMake: vehicles.make,
        vehicleModel: vehicles.model,
      })
      .from(reviews)
      .innerJoin(users, eq(reviews.customerId, users.id))
      .innerJoin(bookings, eq(reviews.bookingId, bookings.id))
      .leftJoin(driverProfiles, eq(reviews.driverId, driverProfiles.id))
      .leftJoin(vehicles, eq(reviews.vehicleId, vehicles.id))
      .where(eq(reviews.isDemo, false))
      .orderBy(desc(reviews.createdAt))
      .limit(limit);
  }

  async findBookingById(bookingId: number) {
    return bookingRepository.findById(bookingId);
  }

  async findExistingReviewIdByBookingId(bookingId: number) {
    const [existing] = await db
      .select({ id: reviews.id })
      .from(reviews)
      .where(eq(reviews.bookingId, bookingId))
      .limit(1);

    return existing?.id ?? null;
  }

  async createReviewAndUpdateDriverRating(input: CreateReviewRecordInput) {
    return db.transaction(async (tx) => {
      const [reviewRow] = await tx
        .insert(reviews)
        .values({
          bookingId: input.bookingId,
          customerId: input.customerId,
          driverId: input.driverId,
          vehicleId: input.vehicleId,
          rating: input.rating,
          comment: input.comment,
          isDemo: false,
        })
        .returning();

      if (input.driverId) {
        const [agg] = await tx
          .select({ average: avg(reviews.rating) })
          .from(reviews)
          .where(eq(reviews.driverId, input.driverId));

        if (agg?.average) {
          await tx
            .update(driverProfiles)
            .set({ ratingAvg: Number(agg.average).toFixed(2) })
            .where(eq(driverProfiles.id, input.driverId));
        }
      }

      return reviewRow;
    });
  }
}

export const reviewRepository = new ReviewRepository();
