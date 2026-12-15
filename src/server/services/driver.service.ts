import type { AuthUser } from '../auth.ts';
import {
  createAvailabilityBlockTransactional,
} from '../bookings.ts';
import {
  canAccessDriverDocument,
  parseAndValidateDocumentDataUrl,
  sanitizeDriverDocumentRecord,
} from '../identity-docs.ts';
import {
  driverRepository,
  type DriverRepository,
} from '../repositories/driver.repository.ts';
import type {
  PublicDriverListFilters,
  UpdateDriverProfileInput,
} from '../validators/driver.validator.ts';
import { paymentLifecycle } from './payment.service.ts';

export class DriverHttpError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'DriverHttpError';
    this.statusCode = statusCode;
  }
}

export class DriverService {
  constructor(
    private readonly repo: DriverRepository = driverRepository
  ) {}

  async listPublicDrivers(filters: PublicDriverListFilters) {
    const rows = await this.repo.findPublicDrivers(filters);
    return { drivers: rows };
  }

  async getPublicDriverProfile(driverId: number) {
    const driver = await this.repo.findById(driverId);
    if (!driver || driver.verificationStatus !== 'VERIFIED') {
      throw new DriverHttpError(404, 'Driver profile not found.');
    }

    const details = await this.repo.findPublicDriverDetails(driver.id);
    return {
      driver,
      verifiedDocuments: details.verifiedDocuments,
      reviews: details.driverReviews,
      unavailableWindows: details.unavailableWindows,
    };
  }

  async getDriverDashboard(authUser: AuthUser) {
    const profile = await this.repo.findByUserId(authUser.id);
    if (!profile) {
      throw new DriverHttpError(404, 'Driver profile not found.');
    }

    const { docs, bookingRows, paidPayments, blocks } =
      await this.repo.findDriverDashboardData(profile.id);

    const driverBookings = bookingRows.map((r) => ({
      ...r.booking,
      customerEmail: '',
      customerPhone: ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'].includes(
        r.booking.status
      )
        ? r.booking.customerPhone
        : 'Shared on confirmation',
      vehicleName: r.vehicleMake
        ? `${r.vehicleYear} ${r.vehicleMake} ${r.vehicleModel}`
        : null,
    }));

    const paidByBooking = new Map(paidPayments.map((p) => [p.bookingId, p]));

    const computeDriverShare = (b: (typeof driverBookings)[number]) => {
      if (!b.vehicleId) return b.subtotalNgn;
      const unitRate =
        b.durationUnit === 'HOURLY'
          ? profile.hourlyRateNgn
          : b.durationUnit === 'WEEKLY'
            ? profile.weeklyRateNgn
            : b.durationUnit === 'MONTHLY'
              ? profile.monthlyRateNgn
              : profile.dailyRateNgn;
      return Math.min(b.subtotalNgn, unitRate * b.durationCount);
    };

    const earningsLedger = driverBookings
      .filter(
        (b) =>
          ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'].includes(b.status) &&
          paidByBooking.has(b.id)
      )
      .map((b) => {
        const pay = paidByBooking.get(b.id)!;
        const driverShareNgn = computeDriverShare(b);
        return {
          bookingId: b.id,
          bookingCode: b.bookingCode,
          serviceType: b.serviceType,
          status: b.status,
          reference: pay.reference,
          paidAt: pay.paidAt || b.createdAt,
          grossSubtotalNgn: b.subtotalNgn,
          platformFeeNgn: b.platformFeeNgn,
          driverShareNgn,
        };
      });

    const completedEarningsNgn = earningsLedger
      .filter((e) => e.status === 'COMPLETED')
      .reduce((sum, e) => sum + e.driverShareNgn, 0);

    const pendingEarningsNgn = earningsLedger
      .filter((e) => e.status === 'CONFIRMED' || e.status === 'IN_PROGRESS')
      .reduce((sum, e) => sum + e.driverShareNgn, 0);

    const completedJobsCount = driverBookings.filter(
      (b) => b.status === 'COMPLETED'
    ).length;

    return {
      profile: {
        ...profile,
        phone: authUser.phone,
      },
      documents: docs.map(sanitizeDriverDocumentRecord),
      bookings: driverBookings,
      availabilityBlocks: blocks,
      earningsNgn: completedEarningsNgn,
      completedEarningsNgn,
      pendingEarningsNgn,
      completedJobsCount,
      earningsLedger,
    };
  }

  async updateDriverProfile(
    authUser: AuthUser,
    input: UpdateDriverProfileInput & { validatedPhotoUrl?: string }
  ) {
    const profile = await this.repo.findByUserId(authUser.id);
    if (!profile) {
      throw new DriverHttpError(404, 'Driver profile not found.');
    }

    const updated = await this.repo.updateProfileAndUser({
      profile,
      userId: authUser.id,
      currentPhone: authUser.phone,
      input,
    });

    return { profile: updated };
  }

  async uploadDriverDocument(
    userId: number,
    data: {
      docType: string;
      documentNumber: string;
      fileUrl: string | null;
    }
  ) {
    const profile = await this.repo.findByUserId(userId);
    if (!profile) {
      throw new DriverHttpError(404, 'Driver profile not found.');
    }

    const doc = await this.repo.createDocument({
      driverId: profile.id,
      docType: data.docType,
      documentNumber: data.documentNumber,
      fileUrl: data.fileUrl,
    });

    return { document: sanitizeDriverDocumentRecord(doc) };
  }

  async getDriverDocumentFile(docId: number, authUser: AuthUser) {
    const row = await this.repo.findDocumentWithOwner(docId);
    if (!row) {
      throw new DriverHttpError(404, 'Document not found.');
    }

    if (
      !canAccessDriverDocument({
        requesterRole: authUser.role,
        requesterUserId: authUser.id,
        ownerDriverUserId: row.ownerUserId,
      })
    ) {
      throw new DriverHttpError(
        403,
        'You do not have permission to access this document.'
      );
    }

    const parsed = parseAndValidateDocumentDataUrl(row.doc.fileUrl);
    if (!parsed) {
      throw new DriverHttpError(404, 'Document scan file not available.');
    }

    return {
      docId: row.doc.id,
      ...parsed,
    };
  }

  async createAvailabilityBlock(
    actorUserId: number,
    input: { startDate: unknown; endDate: unknown; reason: unknown }
  ) {
    const block = await createAvailabilityBlockTransactional({
      targetType: 'DRIVER',
      actorUserId,
      startDateInput: input.startDate,
      endDateInput: input.endDate,
      reason: input.reason,
    });

    return { block };
  }

  async deleteAvailabilityBlock(userId: number, blockId: number) {
    const profile = await this.repo.findByUserId(userId);
    if (!profile) {
      throw new DriverHttpError(404, 'Driver profile not found.');
    }

    const deleted = await this.repo.deleteAvailabilityBlock(
      blockId,
      profile.id
    );
    if (!deleted) {
      throw new DriverHttpError(404, 'Availability block not found.');
    }

    return { deleted: true };
  }

  async decideBookingAssignment(params: {
    userId: number;
    bookingId: number;
    decision: 'ACCEPTED' | 'REJECTED';
  }) {
    const profile = await this.repo.findByUserId(params.userId);
    if (!profile) {
      throw new DriverHttpError(404, 'Driver profile not found.');
    }

    if (
      params.decision === 'ACCEPTED' &&
      profile.verificationStatus !== 'VERIFIED'
    ) {
      throw new DriverHttpError(
        403,
        'Only verified drivers can accept confirmed bookings.'
      );
    }

    const initialBooking = await this.repo.findBookingById(params.bookingId);
    if (!initialBooking || initialBooking.driverId !== profile.id) {
      throw new DriverHttpError(404, 'Booking not found.');
    }

    if (
      !['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(
        initialBooking.status
      )
    ) {
      throw new DriverHttpError(
        400,
        `Cannot update assignment for a ${initialBooking.status.toLowerCase()} booking.`
      );
    }

    if (initialBooking.driverDecision !== 'PENDING') {
      throw new DriverHttpError(
        409,
        `Assignment has already been ${initialBooking.driverDecision?.toLowerCase()}.`
      );
    }

    if (params.decision === 'REJECTED') {
      const refundResult = await paymentLifecycle.refundPaidBooking({
        bookingId: initialBooking.id,
        actorUserId: params.userId,
        reason: `Driver ${profile.fullName} rejected booking assignment`,
        overrides: { driverDecision: 'REJECTED' },
      });
      if (refundResult.refunded) {
        return { booking: refundResult.booking };
      }
    }

    const updated = await this.repo.applyBookingDecisionTransactional({
      profileId: profile.id,
      bookingId: params.bookingId,
      actorUserId: params.userId,
      decision: params.decision,
    });

    return { booking: updated };
  }

  async updateTripStatus(params: {
    userId: number;
    bookingId: number;
    nextStatus: 'IN_PROGRESS' | 'COMPLETED';
  }) {
    const updated = await this.repo.updateTripStatusTransactional({
      actorUserId: params.userId,
      bookingId: params.bookingId,
      nextStatus: params.nextStatus,
    });
    return { booking: updated };
  }
}

export const driverService = new DriverService();
