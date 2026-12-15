import type { AuthUser } from '../auth.ts';
import {
  BookingServiceError,
  createTransactionalBooking,
} from '../bookings.ts';
import {
  calculateBookingPricing,
  type DurationUnit,
  type RentalOption,
  type ServiceType,
} from '../pricing.ts';
import {
  bookingRepository,
  type BookingRepository,
} from '../repositories/booking.repository.ts';
import { paymentLifecycle } from './payment.service.ts';

export class BookingHttpError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'BookingHttpError';
    this.statusCode = statusCode;
  }
}

export class BookingService {
  constructor(
    private readonly repo: BookingRepository = bookingRepository
  ) {}

  async calculateQuote(params: {
    driverId: number | null;
    vehicleId: number | null;
    serviceType: ServiceType;
    rentalOption: RentalOption;
    durationUnit: DurationUnit;
    durationCount: number;
  }) {
    const quote = await calculateBookingPricing(params);
    return { quote };
  }

  createBooking(input: Parameters<typeof createTransactionalBooking>[0]) {
    return createTransactionalBooking(input);
  }

  async listCustomerBookings(customerId: number) {
    const rows = await this.repo.findCustomerBookings(customerId);
    return {
      bookings: rows.map((r) => ({
        ...r.booking,
        driverName: r.driverName,
        driverPhoto: r.driverPhoto,
        vehicleName: r.vehicleMake
          ? `${r.vehicleYear} ${r.vehicleMake} ${r.vehicleModel}`
          : null,
        vehicleImage: r.vehicleImage,
        hasReview: Boolean(r.reviewId),
      })),
    };
  }

  async getBookingDetail(bookingId: number, user: AuthUser) {
    const booking = await this.repo.findById(bookingId);
    if (!booking) {
      throw new BookingHttpError(404, 'Booking not found.');
    }

    let authorized = user.role === 'ADMIN' || booking.customerId === user.id;

    if (!authorized && booking.driverId) {
      const driverUserId = await this.repo.findDriverOwnerUserId(
        booking.driverId
      );
      if (driverUserId === user.id) {
        authorized = true;
      }
    }

    if (!authorized && booking.vehicleId) {
      const ownerUserId = await this.repo.findVehicleOwnerUserId(
        booking.vehicleId
      );
      if (ownerUserId === user.id) {
        authorized = true;
      }
    }

    if (!authorized) {
      throw new BookingHttpError(403, 'Access denied for this booking.');
    }

    const relations = await this.repo.findBookingDetailRelations(booking);

    const isCustomerOrAdmin =
      user.role === 'ADMIN' || booking.customerId === user.id;

    const canSeeContactPhone =
      isCustomerOrAdmin ||
      ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'].includes(booking.status);

    return {
      booking: {
        ...booking,
        customerEmail: isCustomerOrAdmin ? booking.customerEmail : '',
        customerPhone: canSeeContactPhone
          ? booking.customerPhone
          : 'Shared on confirmation',
      },
      driver: relations.assignedDriver,
      vehicle: relations.assignedVehicle,
      statusLogs: relations.statusLogs,
      payments: relations.bookingPayments,
    };
  }

  async cancelBooking(bookingId: number, customerId: number) {
    const booking = await this.repo.findById(bookingId);
    if (!booking || booking.customerId !== customerId) {
      throw new BookingHttpError(404, 'Booking not found.');
    }

    if (
      !['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(booking.status)
    ) {
      throw new BookingHttpError(
        400,
        `Bookings in ${booking.status} status cannot be cancelled.`
      );
    }

    const refundResult = await paymentLifecycle.refundPaidBooking({
      bookingId: booking.id,
      actorUserId: customerId,
      reason: 'Cancelled by customer',
    });

    if (refundResult.refunded) {
      return { booking: refundResult.booking };
    }

    const updated = await this.repo.cancelUnpaidBookingTransactional(
      bookingId,
      customerId
    );
    return { booking: updated };
  }

  async openDispute(bookingId: number, customerId: number, reason: string) {
    const booking = await this.repo.findById(bookingId);
    if (!booking || booking.customerId !== customerId) {
      throw new BookingHttpError(404, 'Booking not found.');
    }

    const updated = await this.repo.openDispute(booking.id, reason);
    return { booking: updated };
  }
}

export { BookingServiceError };
export const bookingService = new BookingService();
