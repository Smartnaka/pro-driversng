import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  bookings,
  bookingStatusLogs,
  driverProfiles,
  payments,
  reviews,
  vehicleOwners,
  vehicles,
} from '../../db/schema.ts';
import {
  assertValidBookingTransition,
  BookingConflictError,
  BookingServiceError,
  createNotification,
} from '../bookings.ts';

export class BookingRepository {
  async findById(bookingId: number) {
    const [booking] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.id, bookingId))
      .limit(1);

    return booking ?? null;
  }

  async findCustomerBookings(customerId: number) {
    return db
      .select({
        booking: bookings,
        driverName: driverProfiles.fullName,
        driverPhoto: driverProfiles.photoUrl,
        vehicleMake: vehicles.make,
        vehicleModel: vehicles.model,
        vehicleYear: vehicles.year,
        vehicleImage: vehicles.primaryImageUrl,
        reviewId: reviews.id,
      })
      .from(bookings)
      .leftJoin(driverProfiles, eq(bookings.driverId, driverProfiles.id))
      .leftJoin(vehicles, eq(bookings.vehicleId, vehicles.id))
      .leftJoin(reviews, eq(bookings.id, reviews.bookingId))
      .where(eq(bookings.customerId, customerId))
      .orderBy(desc(bookings.createdAt));
  }

  async findDriverOwnerUserId(driverId: number): Promise<number | null> {
    const [driver] = await db
      .select({ userId: driverProfiles.userId })
      .from(driverProfiles)
      .where(eq(driverProfiles.id, driverId))
      .limit(1);

    return driver?.userId ?? null;
  }

  async findVehicleOwnerUserId(vehicleId: number): Promise<number | null> {
    const [vehicle] = await db
      .select({ ownerUserId: vehicleOwners.userId })
      .from(vehicles)
      .innerJoin(vehicleOwners, eq(vehicles.ownerId, vehicleOwners.id))
      .where(eq(vehicles.id, vehicleId))
      .limit(1);

    return vehicle?.ownerUserId ?? null;
  }

  async findBookingDetailRelations(booking: {
    id: number;
    driverId: number | null;
    vehicleId: number | null;
  }) {
    const statusLogs = await db
      .select()
      .from(bookingStatusLogs)
      .where(eq(bookingStatusLogs.bookingId, booking.id))
      .orderBy(desc(bookingStatusLogs.createdAt));

    const bookingPayments = await db
      .select({
        id: payments.id,
        bookingId: payments.bookingId,
        reference: payments.reference,
        provider: payments.provider,
        amountNgn: payments.amountNgn,
        currency: payments.currency,
        status: payments.status,
        channel: payments.channel,
        paidAt: payments.paidAt,
        createdAt: payments.createdAt,
      })
      .from(payments)
      .where(eq(payments.bookingId, booking.id))
      .orderBy(desc(payments.createdAt));

    let assignedDriver: {
      id: number;
      fullName: string;
      photoUrl: string;
      location: string;
      yearsExperience: number;
      verificationStatus: string;
    } | null = null;

    if (booking.driverId) {
      const [dRow] = await db
        .select({
          id: driverProfiles.id,
          fullName: driverProfiles.fullName,
          photoUrl: driverProfiles.photoUrl,
          location: driverProfiles.location,
          yearsExperience: driverProfiles.yearsExperience,
          verificationStatus: driverProfiles.verificationStatus,
        })
        .from(driverProfiles)
        .where(eq(driverProfiles.id, booking.driverId))
        .limit(1);
      assignedDriver = dRow || null;
    }

    let assignedVehicle: {
      id: number;
      make: string;
      model: string;
      year: number;
      category: string;
      transmission: string;
      seats: number;
      location: string;
      primaryImageUrl: string;
      approvalStatus: string;
    } | null = null;

    if (booking.vehicleId) {
      const [vRow] = await db
        .select({
          id: vehicles.id,
          make: vehicles.make,
          model: vehicles.model,
          year: vehicles.year,
          category: vehicles.category,
          transmission: vehicles.transmission,
          seats: vehicles.seats,
          location: vehicles.location,
          primaryImageUrl: vehicles.primaryImageUrl,
          approvalStatus: vehicles.approvalStatus,
        })
        .from(vehicles)
        .where(eq(vehicles.id, booking.vehicleId))
        .limit(1);
      assignedVehicle = vRow || null;
    }

    return {
      statusLogs,
      bookingPayments,
      assignedDriver,
      assignedVehicle,
    };
  }

  async cancelUnpaidBookingTransactional(bookingId: number, customerId: number) {
    return db.transaction(async (tx) => {
      const [lockedBooking] = await tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, bookingId))
        .for('update')
        .limit(1);

      if (!lockedBooking || lockedBooking.customerId !== customerId) {
        throw new BookingServiceError(
          404,
          'BOOKING_NOT_FOUND',
          'Booking not found.'
        );
      }

      if (
        !['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(
          lockedBooking.status
        )
      ) {
        throw new BookingServiceError(
          409,
          'INVALID_STATUS_TRANSITION',
          `Bookings in ${lockedBooking.status} status cannot be cancelled.`
        );
      }

      assertValidBookingTransition(lockedBooking.status, 'CANCELLED');

      const [paidCheck] = await tx
        .select({ id: payments.id })
        .from(payments)
        .where(
          and(
            eq(payments.bookingId, lockedBooking.id),
            inArray(payments.status, ['PAID', 'REFUND_PENDING'])
          )
        )
        .for('update')
        .limit(1);

      if (paidCheck) {
        throw new BookingConflictError(
          'Payment was finalized concurrently. Please retry cancellation to initiate refund.',
          'PAYMENT_CONCURRENCY_CONFLICT'
        );
      }

      const [row] = await tx
        .update(bookings)
        .set({ status: 'CANCELLED', updatedAt: new Date() })
        .where(eq(bookings.id, lockedBooking.id))
        .returning();

      await tx.insert(bookingStatusLogs).values({
        bookingId: lockedBooking.id,
        fromStatus: lockedBooking.status,
        toStatus: 'CANCELLED',
        changedByUserId: customerId,
        note: 'Cancelled by customer prior to payment.',
      });

      await createNotification(
        {
          userId: lockedBooking.customerId,
          type: 'BOOKING',
          title: `Booking Cancelled (${lockedBooking.bookingCode})`,
          message: `Booking ${lockedBooking.bookingCode} was cancelled prior to payment.`,
          linkUrl: `/dashboard/bookings/${lockedBooking.id}`,
        },
        tx as unknown as typeof db
      );

      if (lockedBooking.driverId) {
        const [drv] = await tx
          .select({ userId: driverProfiles.userId })
          .from(driverProfiles)
          .where(eq(driverProfiles.id, lockedBooking.driverId))
          .limit(1);
        if (drv) {
          await createNotification(
            {
              userId: drv.userId,
              type: 'BOOKING',
              title: `Trip Cancelled (${lockedBooking.bookingCode})`,
              message: `Customer cancelled booking ${lockedBooking.bookingCode}. Your calendar slot is now open.`,
              linkUrl: `/dashboard/bookings/${lockedBooking.id}`,
            },
            tx as unknown as typeof db
          );
        }
      }

      if (lockedBooking.vehicleId) {
        const [veh] = await tx
          .select({ ownerUserId: vehicleOwners.userId })
          .from(vehicles)
          .innerJoin(vehicleOwners, eq(vehicles.ownerId, vehicleOwners.id))
          .where(eq(vehicles.id, lockedBooking.vehicleId))
          .limit(1);
        if (veh) {
          await createNotification(
            {
              userId: veh.ownerUserId,
              type: 'BOOKING',
              title: `Rental Cancelled (${lockedBooking.bookingCode})`,
              message: `Customer cancelled rental ${lockedBooking.bookingCode}. Vehicle slot has been released.`,
              linkUrl: `/dashboard/bookings/${lockedBooking.id}`,
            },
            tx as unknown as typeof db
          );
        }
      }

      return row;
    });
  }

  async openDispute(bookingId: number, reason: string) {
    const [updated] = await db
      .update(bookings)
      .set({
        disputeStatus: 'OPEN',
        disputeReason: reason,
        updatedAt: new Date(),
      })
      .where(eq(bookings.id, bookingId))
      .returning();

    return updated;
  }
}

export const bookingRepository = new BookingRepository();
