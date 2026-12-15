import { and, desc, eq, gte, ilike, inArray, lte, or, sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  availabilityBlocks,
  bookings,
  bookingStatusLogs,
  driverDocuments,
  driverProfiles,
  payments,
  reviews,
  users,
  vehicles,
} from '../../db/schema.ts';
import {
  ACTIVE_BOOKING_STATUSES,
  assertDriverCanUpdateTripStatus,
  assertValidBookingTransition,
  BookingConflictError,
  BookingServiceError,
  BookingValidationError,
  checkAvailabilityConflicts,
  createNotification,
} from '../bookings.ts';
import type {
  PublicDriverListFilters,
  UpdateDriverProfileInput,
} from '../validators/driver.validator.ts';

export class DriverRepository {
  async findPublicDrivers(filters: PublicDriverListFilters) {
    const conditions = [eq(driverProfiles.verificationStatus, 'VERIFIED')];

    if (filters.q) {
      conditions.push(
        or(
          ilike(driverProfiles.fullName, `%${filters.q}%`),
          ilike(driverProfiles.location, `%${filters.q}%`),
          ilike(driverProfiles.bio, `%${filters.q}%`)
        )!
      );
    }
    if (filters.location && filters.location !== 'ALL') {
      conditions.push(ilike(driverProfiles.location, `%${filters.location}%`));
    }
    if (filters.availability && filters.availability !== 'ALL') {
      conditions.push(
        eq(driverProfiles.availabilityStatus, filters.availability)
      );
    }
    if (filters.minExp > 0) {
      conditions.push(gte(driverProfiles.yearsExperience, filters.minExp));
    }
    if (filters.maxPrice > 0) {
      conditions.push(lte(driverProfiles.dailyRateNgn, filters.maxPrice));
    }

    let rows = await db
      .select()
      .from(driverProfiles)
      .where(and(...conditions))
      .orderBy(desc(driverProfiles.ratingAvg));

    if (filters.category && filters.category !== 'ALL') {
      rows = rows.filter((d) =>
        d.categories.some((c) =>
          c.toLowerCase().includes(filters.category.toLowerCase())
        )
      );
    }

    return rows;
  }

  async findById(driverId: number) {
    const [driver] = await db
      .select()
      .from(driverProfiles)
      .where(eq(driverProfiles.id, driverId))
      .limit(1);
    return driver ?? null;
  }

  async findByUserId(userId: number) {
    const [profile] = await db
      .select()
      .from(driverProfiles)
      .where(eq(driverProfiles.userId, userId))
      .limit(1);
    return profile ?? null;
  }

  async findPublicDriverDetails(driverId: number) {
    const verifiedDocuments = await db
      .select({
        id: driverDocuments.id,
        docType: driverDocuments.docType,
        status: driverDocuments.status,
        verifiedAt: driverDocuments.verifiedAt,
      })
      .from(driverDocuments)
      .where(
        and(
          eq(driverDocuments.driverId, driverId),
          eq(driverDocuments.status, 'VERIFIED')
        )
      );

    const driverReviews = await db
      .select({
        id: reviews.id,
        rating: reviews.rating,
        comment: reviews.comment,
        isDemo: reviews.isDemo,
        createdAt: reviews.createdAt,
        customerName: users.fullName,
      })
      .from(reviews)
      .innerJoin(users, eq(reviews.customerId, users.id))
      .where(eq(reviews.driverId, driverId))
      .orderBy(desc(reviews.createdAt));

    const bookedRanges = await db
      .select({
        startDate: bookings.startDate,
        endDate: bookings.endDate,
        status: bookings.status,
      })
      .from(bookings)
      .where(
        and(
          eq(bookings.driverId, driverId),
          inArray(bookings.status, [...ACTIVE_BOOKING_STATUSES])
        )
      );

    const blockedRanges = await db
      .select({
        startDate: availabilityBlocks.startDate,
        endDate: availabilityBlocks.endDate,
        reason: availabilityBlocks.reason,
      })
      .from(availabilityBlocks)
      .where(
        and(
          eq(availabilityBlocks.targetType, 'DRIVER'),
          eq(availabilityBlocks.targetId, driverId)
        )
      );

    return {
      verifiedDocuments,
      driverReviews,
      unavailableWindows: [...bookedRanges, ...blockedRanges],
    };
  }

  async findDriverDashboardData(driverId: number) {
    const docs = await db
      .select()
      .from(driverDocuments)
      .where(eq(driverDocuments.driverId, driverId))
      .orderBy(desc(driverDocuments.createdAt));

    const bookingRows = await db
      .select({
        booking: bookings,
        vehicleMake: vehicles.make,
        vehicleModel: vehicles.model,
        vehicleYear: vehicles.year,
      })
      .from(bookings)
      .leftJoin(vehicles, eq(bookings.vehicleId, vehicles.id))
      .where(eq(bookings.driverId, driverId))
      .orderBy(desc(bookings.createdAt));

    const bookingIds = bookingRows.map((r) => r.booking.id);
    const paidPayments =
      bookingIds.length > 0
        ? await db
            .select({
              bookingId: payments.bookingId,
              reference: payments.reference,
              status: payments.status,
              paidAt: payments.paidAt,
            })
            .from(payments)
            .where(
              and(
                inArray(payments.bookingId, bookingIds),
                eq(payments.status, 'PAID')
              )
            )
        : [];

    const blocks = await db
      .select()
      .from(availabilityBlocks)
      .where(
        and(
          eq(availabilityBlocks.targetType, 'DRIVER'),
          eq(availabilityBlocks.targetId, driverId)
        )
      )
      .orderBy(desc(availabilityBlocks.startDate));

    return { docs, bookingRows, paidPayments, blocks };
  }

  async updateProfileAndUser(params: {
    profile: typeof driverProfiles.$inferSelect;
    userId: number;
    currentPhone: string | null;
    input: UpdateDriverProfileInput & { validatedPhotoUrl?: string };
  }) {
    const { profile, userId, currentPhone, input } = params;
    const {
      fullName,
      phone,
      validatedPhotoUrl,
      yearsExperience,
      bio,
      location,
      serviceAreas,
      categories,
      languages,
      hourlyRateNgn,
      dailyRateNgn,
      weeklyRateNgn,
      monthlyRateNgn,
      availabilityStatus,
    } = input;

    const nextPhotoUrl = validatedPhotoUrl ?? profile.photoUrl;
    const nextName =
      typeof fullName === 'string' && fullName.trim().length >= 2
        ? fullName.trim()
        : profile.fullName;

    return db.transaction(async (tx) => {
      const [driverRow] = await tx
        .update(driverProfiles)
        .set({
          fullName: nextName,
          photoUrl: nextPhotoUrl,
          yearsExperience:
            Number(yearsExperience) >= 1 && Number(yearsExperience) <= 50
              ? Math.floor(Number(yearsExperience))
              : profile.yearsExperience,
          bio: typeof bio === 'string' && bio.trim() ? bio.trim() : profile.bio,
          location:
            typeof location === 'string' && location.trim()
              ? location.trim()
              : profile.location,
          serviceAreas: Array.isArray(serviceAreas)
            ? serviceAreas.map((s) => String(s).trim()).filter(Boolean)
            : profile.serviceAreas,
          categories: Array.isArray(categories)
            ? categories.map((s) => String(s).trim()).filter(Boolean)
            : profile.categories,
          languages: Array.isArray(languages)
            ? languages.map((s) => String(s).trim()).filter(Boolean)
            : profile.languages,
          hourlyRateNgn:
            Number(hourlyRateNgn) >= 1000
              ? Math.round(Number(hourlyRateNgn))
              : profile.hourlyRateNgn,
          dailyRateNgn:
            Number(dailyRateNgn) >= 5000
              ? Math.round(Number(dailyRateNgn))
              : profile.dailyRateNgn,
          weeklyRateNgn:
            Number(weeklyRateNgn) >= 20000
              ? Math.round(Number(weeklyRateNgn))
              : profile.weeklyRateNgn,
          monthlyRateNgn:
            Number(monthlyRateNgn) >= 80000
              ? Math.round(Number(monthlyRateNgn))
              : profile.monthlyRateNgn,
          availabilityStatus: ['AVAILABLE', 'BUSY', 'OFFLINE'].includes(
            String(availabilityStatus)
          )
            ? String(availabilityStatus)
            : profile.availabilityStatus,
        })
        .where(eq(driverProfiles.id, profile.id))
        .returning();

      await tx
        .update(users)
        .set({
          fullName: nextName,
          phone: typeof phone === 'string' ? phone.trim() : currentPhone,
        })
        .where(eq(users.id, userId));

      return driverRow;
    });
  }

  async createDocument(params: {
    driverId: number;
    docType: string;
    documentNumber: string;
    fileUrl: string | null;
  }) {
    const [doc] = await db
      .insert(driverDocuments)
      .values({
        driverId: params.driverId,
        docType: params.docType,
        documentNumber: params.documentNumber,
        fileUrl: params.fileUrl,
        status: 'PENDING',
      })
      .returning();
    return doc;
  }

  async findDocumentWithOwner(docId: number) {
    const [row] = await db
      .select({
        doc: driverDocuments,
        ownerUserId: driverProfiles.userId,
      })
      .from(driverDocuments)
      .innerJoin(driverProfiles, eq(driverDocuments.driverId, driverProfiles.id))
      .where(eq(driverDocuments.id, docId))
      .limit(1);
    return row ?? null;
  }

  async deleteAvailabilityBlock(blockId: number, driverId: number) {
    const [deleted] = await db
      .delete(availabilityBlocks)
      .where(
        and(
          eq(availabilityBlocks.id, blockId),
          eq(availabilityBlocks.targetType, 'DRIVER'),
          eq(availabilityBlocks.targetId, driverId)
        )
      )
      .returning();
    return deleted ?? null;
  }

  async findBookingById(bookingId: number) {
    const [booking] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.id, bookingId))
      .limit(1);
    return booking ?? null;
  }

  async applyBookingDecisionTransactional(params: {
    profileId: number;
    bookingId: number;
    actorUserId: number;
    decision: 'ACCEPTED' | 'REJECTED';
  }) {
    const { profileId, bookingId, actorUserId, decision } = params;

    return db.transaction(async (tx) => {
      const [lockedProfile] = await tx
        .select()
        .from(driverProfiles)
        .where(eq(driverProfiles.id, profileId))
        .for('update')
        .limit(1);

      if (!lockedProfile) {
        throw new BookingServiceError(
          404,
          'DRIVER_NOT_FOUND',
          'Driver profile not found.'
        );
      }

      if (
        decision === 'ACCEPTED' &&
        lockedProfile.verificationStatus !== 'VERIFIED'
      ) {
        throw new BookingServiceError(
          403,
          'DRIVER_NOT_VERIFIED',
          'Only verified drivers can accept confirmed bookings.'
        );
      }

      const [booking] = await tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, bookingId))
        .for('update')
        .limit(1);

      if (!booking || booking.driverId !== lockedProfile.id) {
        throw new BookingServiceError(
          404,
          'BOOKING_NOT_FOUND',
          'Booking not found.'
        );
      }

      if (
        !['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(booking.status)
      ) {
        throw new BookingValidationError(
          `Cannot update assignment for a ${booking.status.toLowerCase()} booking.`,
          'INVALID_STATUS_TRANSITION'
        );
      }

      if (booking.driverDecision !== 'PENDING') {
        throw new BookingConflictError(
          `Assignment has already been ${booking.driverDecision?.toLowerCase()}.`,
          'DECISION_ALREADY_RECORDED'
        );
      }

      if (decision === 'ACCEPTED') {
        const conflict = await checkAvailabilityConflicts(
          {
            driverId: lockedProfile.id,
            startDate: booking.startDate,
            endDate: booking.endDate,
            excludeBookingId: booking.id,
            lockRows: true,
          },
          tx as unknown as typeof db
        );
        if (conflict) {
          throw new BookingConflictError(conflict, 'DRIVER_UNAVAILABLE');
        }
      } else {
        const [paidCheck] = await tx
          .select({ id: payments.id })
          .from(payments)
          .where(
            and(
              eq(payments.bookingId, booking.id),
              inArray(payments.status, ['PAID', 'REFUND_PENDING'])
            )
          )
          .for('update')
          .limit(1);
        if (paidCheck) {
          throw new BookingConflictError(
            'Payment was finalized concurrently. Please retry declining so the customer refund can be processed.',
            'PAYMENT_CONCURRENCY_CONFLICT'
          );
        }
        assertValidBookingTransition(booking.status, 'CANCELLED');
      }

      const nextStatus = decision === 'REJECTED' ? 'CANCELLED' : booking.status;

      const [row] = await tx
        .update(bookings)
        .set({
          driverDecision: decision,
          status: nextStatus,
          updatedAt: new Date(),
        })
        .where(eq(bookings.id, booking.id))
        .returning();

      await tx.insert(bookingStatusLogs).values({
        bookingId: booking.id,
        fromStatus: booking.status,
        toStatus: nextStatus,
        changedByUserId: actorUserId,
        note: `Driver ${decision.toLowerCase()} booking request.`,
      });

      await createNotification(
        {
          userId: booking.customerId,
          type: 'BOOKING',
          title:
            decision === 'ACCEPTED'
              ? `Driver Accepted (${booking.bookingCode})`
              : `Driver Declined (${booking.bookingCode})`,
          message:
            decision === 'ACCEPTED'
              ? `${lockedProfile.fullName} accepted your assignment for ${booking.bookingCode}.`
              : `${lockedProfile.fullName} declined assignment ${booking.bookingCode}. Booking has been cancelled.`,
          linkUrl: `/dashboard/bookings/${booking.id}`,
        },
        tx as unknown as typeof db
      );

      return row;
    });
  }

  async updateTripStatusTransactional(params: {
    actorUserId: number;
    bookingId: number;
    nextStatus: 'IN_PROGRESS' | 'COMPLETED';
  }) {
    const { actorUserId, bookingId, nextStatus } = params;

    const [updated] = await db.transaction(async (tx) => {
      const [profile] = await tx
        .select()
        .from(driverProfiles)
        .where(eq(driverProfiles.userId, actorUserId))
        .for('update')
        .limit(1);

      if (!profile) {
        throw new BookingServiceError(
          404,
          'DRIVER_NOT_FOUND',
          'Driver profile not found.'
        );
      }

      const [booking] = await tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, bookingId))
        .for('update')
        .limit(1);

      if (!booking || booking.driverId !== profile.id) {
        throw new BookingServiceError(
          404,
          'BOOKING_NOT_FOUND',
          'Booking not found.'
        );
      }

      const validatedStatus = assertDriverCanUpdateTripStatus(
        booking,
        nextStatus
      );

      const rows = await tx
        .update(bookings)
        .set({ status: validatedStatus, updatedAt: new Date() })
        .where(eq(bookings.id, booking.id))
        .returning();

      await tx.insert(bookingStatusLogs).values({
        bookingId: booking.id,
        fromStatus: booking.status,
        toStatus: validatedStatus,
        changedByUserId: actorUserId,
        note: `Trip marked ${validatedStatus} by driver.`,
      });

      if (validatedStatus === 'COMPLETED') {
        await tx
          .update(driverProfiles)
          .set({ totalTrips: sql`${driverProfiles.totalTrips} + 1` })
          .where(eq(driverProfiles.id, profile.id));
      }

      await createNotification(
        {
          userId: booking.customerId,
          type: 'BOOKING',
          title:
            nextStatus === 'IN_PROGRESS'
              ? `Trip Started (${booking.bookingCode})`
              : `Trip Completed (${booking.bookingCode})`,
          message:
            nextStatus === 'IN_PROGRESS'
              ? `${profile.fullName} marked booking ${booking.bookingCode} as in progress.`
              : `Your trip ${booking.bookingCode} with ${profile.fullName} is complete. You can now leave a review.`,
          linkUrl: `/dashboard/bookings/${booking.id}`,
        },
        tx as unknown as typeof db
      );

      return rows;
    });

    return updated;
  }
}

export const driverRepository = new DriverRepository();
