import { createAvailabilityBlockTransactional } from '../bookings.ts';
import {
  ownerRepository,
  type OwnerRepository,
} from '../repositories/owner.repository.ts';
import { paymentLifecycle } from './payment.service.ts';

export class OwnerHttpError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'OwnerHttpError';
    this.statusCode = statusCode;
  }
}

export class OwnerService {
  constructor(private readonly repo: OwnerRepository = ownerRepository) {}

  async getOwnerDashboard(userId: number) {
    const owner = await this.repo.findByUserId(userId);
    if (!owner) {
      throw new OwnerHttpError(404, 'Vehicle owner profile not found.');
    }

    const { ownerVehicles, galleryRows, bookingRows, paidPayments } =
      await this.repo.findOwnerDashboardData(owner.id);

    const imagesByVehicle = new Map<number, typeof galleryRows>();
    for (const img of galleryRows) {
      const list = imagesByVehicle.get(img.vehicleId) || [];
      list.push(img);
      imagesByVehicle.set(img.vehicleId, list);
    }

    const enrichedVehicles = ownerVehicles.map((v) => ({
      ...v,
      images: imagesByVehicle.get(v.id) || [],
    }));

    const vehicleMap = new Map(ownerVehicles.map((v) => [v.id, v]));
    const ownerBookings = bookingRows.map((r) => {
      const v = r.booking.vehicleId ? vehicleMap.get(r.booking.vehicleId) : null;
      return {
        ...r.booking,
        customerEmail: '',
        customerPhone: ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'].includes(
          r.booking.status
        )
          ? r.booking.customerPhone
          : 'Shared on confirmation',
        driverName: r.driverName,
        vehicleName: v ? `${v.year} ${v.make} ${v.model}` : null,
      };
    });

    const paidByBooking = new Map(paidPayments.map((p) => [p.bookingId, p]));

    const computeOwnerShare = (b: (typeof ownerBookings)[number]) => {
      if (!b.driverId) return b.subtotalNgn;
      const v = b.vehicleId ? vehicleMap.get(b.vehicleId) : null;
      if (!v) return b.subtotalNgn;
      const unitRate =
        b.durationUnit === 'WEEKLY'
          ? v.weeklyRateNgn
          : b.durationUnit === 'MONTHLY'
            ? v.monthlyRateNgn
            : v.dailyRateNgn;
      return Math.min(b.subtotalNgn, unitRate * b.durationCount);
    };

    const earningsLedger = ownerBookings
      .filter(
        (b) =>
          ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'].includes(b.status) &&
          paidByBooking.has(b.id)
      )
      .map((b) => {
        const pay = paidByBooking.get(b.id)!;
        const ownerShareNgn = computeOwnerShare(b);
        return {
          bookingId: b.id,
          bookingCode: b.bookingCode,
          vehicleName: b.vehicleName,
          serviceType: b.serviceType,
          status: b.status,
          reference: pay.reference,
          paidAt: pay.paidAt || b.createdAt,
          grossSubtotalNgn: b.subtotalNgn,
          platformFeeNgn: b.platformFeeNgn,
          ownerShareNgn,
        };
      });

    const completedEarningsNgn = earningsLedger
      .filter((e) => e.status === 'COMPLETED')
      .reduce((sum, e) => sum + e.ownerShareNgn, 0);

    const pendingEarningsNgn = earningsLedger
      .filter((e) => e.status === 'CONFIRMED' || e.status === 'IN_PROGRESS')
      .reduce((sum, e) => sum + e.ownerShareNgn, 0);

    const completedRentalsCount = ownerBookings.filter(
      (b) => b.status === 'COMPLETED'
    ).length;

    return {
      owner,
      vehicles: enrichedVehicles,
      bookings: ownerBookings,
      earningsNgn: completedEarningsNgn,
      completedEarningsNgn,
      pendingEarningsNgn,
      completedRentalsCount,
      earningsLedger,
    };
  }

  async updateOwnerProfile(
    userId: number,
    input: { companyName?: unknown; location?: unknown; contactPhone?: unknown }
  ) {
    const owner = await this.repo.findByUserId(userId);
    if (!owner) {
      throw new OwnerHttpError(404, 'Vehicle owner profile not found.');
    }

    const updated = await this.repo.updateOwnerProfile({
      owner,
      ...input,
    });

    return { owner: updated };
  }

  async createAvailabilityBlock(
    actorUserId: number,
    input: {
      vehicleId: number;
      startDate: unknown;
      endDate: unknown;
      reason: unknown;
    }
  ) {
    const block = await createAvailabilityBlockTransactional({
      targetType: 'VEHICLE',
      actorUserId,
      vehicleId: input.vehicleId,
      startDateInput: input.startDate,
      endDateInput: input.endDate,
      reason: input.reason,
    });

    return { block };
  }

  async decideBookingRental(params: {
    userId: number;
    bookingId: number;
    decision: 'ACCEPTED' | 'REJECTED';
  }) {
    const owner = await this.repo.findByUserId(params.userId);
    const initialBooking = await this.repo.findBookingById(params.bookingId);

    if (!initialBooking || !initialBooking.vehicleId || !owner) {
      throw new OwnerHttpError(404, 'Rental booking not found.');
    }

    if (
      params.decision === 'ACCEPTED' &&
      owner.verificationStatus !== 'VERIFIED'
    ) {
      throw new OwnerHttpError(
        403,
        'Only verified fleet owners can accept rental bookings.'
      );
    }

    const initialVehicle = await this.repo.findVehicleById(
      initialBooking.vehicleId
    );
    if (!initialVehicle || initialVehicle.ownerId !== owner.id) {
      throw new OwnerHttpError(403, 'Unauthorized.');
    }

    if (
      !['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(
        initialBooking.status
      )
    ) {
      throw new OwnerHttpError(
        400,
        `Cannot update decision for a ${initialBooking.status.toLowerCase()} booking.`
      );
    }

    if (initialBooking.ownerDecision !== 'PENDING') {
      throw new OwnerHttpError(
        409,
        `Rental request was already ${initialBooking.ownerDecision?.toLowerCase()}.`
      );
    }

    if (params.decision === 'REJECTED') {
      const refundResult = await paymentLifecycle.refundPaidBooking({
        bookingId: initialBooking.id,
        actorUserId: params.userId,
        reason: `Vehicle owner rejected rental for ${initialVehicle.year} ${initialVehicle.make} ${initialVehicle.model}`,
        overrides: { ownerDecision: 'REJECTED' },
      });
      if (refundResult.refunded) {
        return { booking: refundResult.booking };
      }
    }

    const updated = await this.repo.applyBookingDecisionTransactional({
      ownerId: owner.id,
      vehicleId: initialVehicle.id,
      bookingId: params.bookingId,
      actorUserId: params.userId,
      decision: params.decision,
    });

    return { booking: updated };
  }
}

export const ownerService = new OwnerService();
