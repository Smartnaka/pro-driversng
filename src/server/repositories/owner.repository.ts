import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  bookings,
  bookingStatusLogs,
  driverProfiles,
  payments,
  vehicleImages,
  vehicleOwners,
  vehicles,
} from '../../db/schema.ts';
import {
  assertValidBookingTransition,
  BookingConflictError,
  BookingServiceError,
  BookingValidationError,
  checkAvailabilityConflicts,
  createNotification,
} from '../bookings.ts';

export class OwnerRepository {
  async findByUserId(userId: number) {
    const [owner] = await db
      .select()
      .from(vehicleOwners)
      .where(eq(vehicleOwners.userId, userId))
      .limit(1);
    return owner ?? null;
  }

  async findOwnerDashboardData(ownerId: number) {
    const ownerVehicles = await db
      .select()
      .from(vehicles)
      .where(eq(vehicles.ownerId, ownerId))
      .orderBy(desc(vehicles.createdAt));

    const vehicleIds = ownerVehicles.map((v) => v.id);

    const galleryRows =
      vehicleIds.length > 0
        ? await db
            .select()
            .from(vehicleImages)
            .where(inArray(vehicleImages.vehicleId, vehicleIds))
            .orderBy(vehicleImages.sortOrder)
        : [];

    const bookingRows =
      vehicleIds.length > 0
        ? await db
            .select({
              booking: bookings,
              driverName: driverProfiles.fullName,
            })
            .from(bookings)
            .leftJoin(driverProfiles, eq(bookings.driverId, driverProfiles.id))
            .where(inArray(bookings.vehicleId, vehicleIds))
            .orderBy(desc(bookings.createdAt))
        : [];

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

    return { ownerVehicles, galleryRows, bookingRows, paidPayments };
  }

  async updateOwnerProfile(params: {
    owner: typeof vehicleOwners.$inferSelect;
    companyName?: unknown;
    location?: unknown;
    contactPhone?: unknown;
  }) {
    const { owner, companyName, location, contactPhone } = params;
    const [updated] = await db
      .update(vehicleOwners)
      .set({
        companyName:
          typeof companyName === 'string' && companyName.trim().length >= 2
            ? companyName.trim()
            : owner.companyName,
        location:
          typeof location === 'string' && location.trim()
            ? location.trim()
            : owner.location,
        contactPhone:
          typeof contactPhone === 'string' && contactPhone.trim().length >= 6
            ? contactPhone.trim()
            : owner.contactPhone,
      })
      .where(eq(vehicleOwners.id, owner.id))
      .returning();

    return updated;
  }

  async findBookingById(bookingId: number) {
    const [booking] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.id, bookingId))
      .limit(1);
    return booking ?? null;
  }

  async findVehicleById(vehicleId: number) {
    const [vehicle] = await db
      .select()
      .from(vehicles)
      .where(eq(vehicles.id, vehicleId))
      .limit(1);
    return vehicle ?? null;
  }

  async applyBookingDecisionTransactional(params: {
    ownerId: number;
    vehicleId: number;
    bookingId: number;
    actorUserId: number;
    decision: 'ACCEPTED' | 'REJECTED';
  }) {
    const { ownerId, vehicleId, bookingId, actorUserId, decision } = params;

    return db.transaction(async (tx) => {
      const [vehicle] = await tx
        .select()
        .from(vehicles)
        .where(eq(vehicles.id, vehicleId))
        .for('update')
        .limit(1);

      if (!vehicle || vehicle.ownerId !== ownerId) {
        throw new BookingServiceError(403, 'FORBIDDEN', 'Unauthorized.');
      }

      const [booking] = await tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, bookingId))
        .for('update')
        .limit(1);

      if (!booking || booking.vehicleId !== vehicle.id) {
        throw new BookingServiceError(
          404,
          'BOOKING_NOT_FOUND',
          'Rental booking not found.'
        );
      }

      if (
        !['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(booking.status)
      ) {
        throw new BookingValidationError(
          `Cannot update decision for a ${booking.status.toLowerCase()} booking.`,
          'INVALID_STATUS_TRANSITION'
        );
      }

      if (booking.ownerDecision !== 'PENDING') {
        throw new BookingConflictError(
          `Rental request was already ${booking.ownerDecision?.toLowerCase()}.`,
          'DECISION_ALREADY_RECORDED'
        );
      }

      if (decision === 'ACCEPTED') {
        const conflict = await checkAvailabilityConflicts(
          {
            vehicleId: vehicle.id,
            startDate: booking.startDate,
            endDate: booking.endDate,
            excludeBookingId: booking.id,
            lockRows: true,
          },
          tx as unknown as typeof db
        );
        if (conflict) {
          throw new BookingConflictError(conflict, 'VEHICLE_UNAVAILABLE');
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
          ownerDecision: decision,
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
        note: `Vehicle owner ${decision.toLowerCase()} rental request.`,
      });

      await createNotification(
        {
          userId: booking.customerId,
          type: 'BOOKING',
          title:
            decision === 'ACCEPTED'
              ? `Rental Approved (${booking.bookingCode})`
              : `Rental Declined (${booking.bookingCode})`,
          message:
            decision === 'ACCEPTED'
              ? `${vehicle.year} ${vehicle.make} ${vehicle.model} reservation ${booking.bookingCode} has been approved by the owner.`
              : `Owner declined reservation ${booking.bookingCode} for ${vehicle.year} ${vehicle.make} ${vehicle.model}.`,
          linkUrl: `/dashboard/bookings/${booking.id}`,
        },
        tx as unknown as typeof db
      );

      return row;
    });
  }
}

export const ownerRepository = new OwnerRepository();
