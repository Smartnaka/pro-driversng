import { sessionService } from '../auth.ts';
import {
  assertValidBookingTransition,
  isActiveBookingStatus,
} from '../bookings.ts';
import { sanitizeDriverDocumentRecord } from '../identity-docs.ts';
import { getCommissionRatePct } from '../pricing.ts';
import {
  adminRepository,
  type AdminRepository,
} from '../repositories/admin.repository.ts';
import type {
  AdminManagedUserRole,
  AdminVerificationStatus,
  VehicleApprovalStatus,
} from '../validators/admin.validator.ts';
import { adminBootstrapService } from './auth.service.ts';
import { paymentLifecycle } from './payment.service.ts';

export class AdminHttpError extends Error {
  statusCode: number;
  code?: string;

  constructor(statusCode: number, message: string, code?: string) {
    super(message);
    this.name = 'AdminHttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface AdminServiceDependencies {
  paymentLifecycle?: typeof paymentLifecycle;
  sessionService?: Pick<typeof sessionService, 'revokeAllUserSessions'>;
  adminBootstrapService?: Pick<
    typeof adminBootstrapService,
    'getStatus' | 'deactivateBootstrap' | 'recordAdminRoleChange'
  >;
  getCommissionRatePct?: typeof getCommissionRatePct;
}

export class AdminService {
  private readonly deps: Required<AdminServiceDependencies>;

  constructor(
    private readonly repo: AdminRepository = adminRepository,
    deps: AdminServiceDependencies = {}
  ) {
    this.deps = {
      paymentLifecycle: deps.paymentLifecycle ?? paymentLifecycle,
      sessionService: deps.sessionService ?? sessionService,
      adminBootstrapService:
        deps.adminBootstrapService ?? adminBootstrapService,
      getCommissionRatePct: deps.getCommissionRatePct ?? getCommissionRatePct,
    };
  }

  async getOverview() {
    const snapshot = await this.repo.getOverviewSnapshot();
    const commissionRatePct = await this.deps.getCommissionRatePct();

    const docsByDriverId = new Map<
      number,
      ReturnType<typeof sanitizeDriverDocumentRecord>[]
    >();
    for (const doc of snapshot.driverDocRows) {
      const list = docsByDriverId.get(doc.driverId) || [];
      list.push(sanitizeDriverDocumentRecord(doc));
      docsByDriverId.set(doc.driverId, list);
    }

    const enrichDriverWithDocs = <T extends { id: number }>(d: T) => ({
      ...d,
      documents: docsByDriverId.get(d.id) || [],
    });

    const pendingOwners = snapshot.allOwners.filter(
      (o) => o.verificationStatus === 'PENDING'
    );

    return {
      stats: {
        totalCustomers: snapshot.totalCustomers,
        registeredDrivers: snapshot.registeredDrivers,
        registeredOwners: snapshot.allOwners.length,
        registeredVehicles: snapshot.registeredVehicles,
        totalBookings: snapshot.totalBookings,
        grossRevenueNgn: snapshot.grossRevenueNgn,
        commissionRatePct,
      },
      pendingDrivers: snapshot.pendingDrivers.map(enrichDriverWithDocs),
      allDrivers: snapshot.allDrivers.map(enrichDriverWithDocs),
      pendingOwners,
      allOwners: snapshot.allOwners,
      pendingVehicles: snapshot.pendingVehicles,
      allVehicles: snapshot.allVehicles,
      bookings: snapshot.recentBookings,
      users: snapshot.allUsers,
    };
  }

  async verifyDriver(driverId: number, status: AdminVerificationStatus) {
    const updated = await this.repo.verifyDriverTransactional(driverId, status);
    if (!updated) {
      throw new AdminHttpError(404, 'Driver not found.');
    }
    return { driver: updated };
  }

  async verifyOwner(ownerId: number, status: AdminVerificationStatus) {
    const updated = await this.repo.verifyOwnerTransactional(ownerId, status);
    if (!updated) {
      throw new AdminHttpError(404, 'Fleet owner not found.');
    }
    return { owner: updated };
  }

  async approveVehicle(vehicleId: number, status: VehicleApprovalStatus) {
    const existingVehicle = await this.repo.findVehicleById(vehicleId);
    if (!existingVehicle) {
      throw new AdminHttpError(404, 'Vehicle not found.');
    }

    const owner = await this.repo.findOwnerById(existingVehicle.ownerId);
    if (
      status === 'APPROVED' &&
      (!owner || owner.verificationStatus !== 'VERIFIED')
    ) {
      throw new AdminHttpError(
        400,
        'Fleet owner must be verified before their vehicle listings can be approved.'
      );
    }

    const updated = await this.repo.approveVehicleTransactional({
      vehicleId,
      status,
      ownerUserId: owner?.userId ?? null,
    });

    return { vehicle: updated };
  }

  async updateBooking(params: {
    bookingId: number;
    actorUserId: number;
    normalizedStatus?: string;
    normalizedDispute?: string;
    note?: string;
  }) {
    const existing = await this.repo.findBookingById(params.bookingId);
    if (!existing) {
      throw new AdminHttpError(404, 'Booking not found.');
    }

    const nextStatus = params.normalizedStatus ?? existing.status;
    const nextDispute = params.normalizedDispute ?? existing.disputeStatus;

    if (nextStatus !== existing.status) {
      assertValidBookingTransition(existing.status, nextStatus);
    }

    if (nextStatus === 'REFUNDED' && existing.status !== 'REFUNDED') {
      const refundResult = await this.deps.paymentLifecycle.refundPaidBooking({
        bookingId: existing.id,
        actorUserId: params.actorUserId,
        reason: params.note ?? 'Admin initiated refund',
        overrides:
          nextDispute && nextDispute !== existing.disputeStatus
            ? { disputeStatus: String(nextDispute) }
            : undefined,
      });

      if (!refundResult.refunded) {
        throw new AdminHttpError(
          400,
          'Booking has no paid transaction to refund. Mark as CANCELLED instead.'
        );
      }

      return { booking: refundResult.booking };
    }

    const updated = await this.repo.updateBookingTransactional({
      bookingId: params.bookingId,
      actorUserId: params.actorUserId,
      normalizedStatus: params.normalizedStatus,
      normalizedDispute: params.normalizedDispute,
      note: params.note,
      lockRelatedResources:
        isActiveBookingStatus(nextStatus) &&
        !isActiveBookingStatus(existing.status),
      driverId: existing.driverId,
      vehicleId: existing.vehicleId,
    });

    return { booking: updated };
  }

  async refundBooking(params: {
    bookingId: number;
    actorUserId: number;
    reason: string;
    resolveDispute: boolean;
  }) {
    const refundResult = await this.deps.paymentLifecycle.refundPaidBooking({
      bookingId: params.bookingId,
      actorUserId: params.actorUserId,
      reason: params.reason,
      overrides: params.resolveDispute
        ? { disputeStatus: 'RESOLVED' }
        : undefined,
    });

    if (!refundResult.refunded) {
      throw new AdminHttpError(
        400,
        'No verified paid transaction exists for this booking.'
      );
    }

    return {
      booking: refundResult.booking,
      alreadyRefunded: Boolean(refundResult.alreadyRefunded),
    };
  }

  async updateUser(params: {
    userId: number;
    isActive?: boolean;
    role?: AdminManagedUserRole;
    actorUserId: number;
    actorEmail: string;
    ipAddress: string;
    userAgent: string | null;
  }) {
    const existing = await this.repo.findUserById(params.userId);
    if (!existing) {
      throw new AdminHttpError(404, 'User not found.');
    }

    const updated = await this.repo.updateUser(params.userId, {
      isActive:
        params.isActive !== undefined ? params.isActive : existing.isActive,
      role: params.role ?? existing.role,
    });

    if (updated.isActive === false || updated.role !== existing.role) {
      await this.deps.sessionService.revokeAllUserSessions(
        params.userId,
        updated.isActive ? 'ADMIN_ROLE_CHANGED' : 'ADMIN_DEACTIVATED'
      );
    }

    if (updated.role !== existing.role) {
      await this.deps.adminBootstrapService.recordAdminRoleChange({
        actorUserId: params.actorUserId,
        actorEmail: params.actorEmail,
        targetUserId: updated.id,
        targetEmail: updated.email,
        fromRole: existing.role,
        toRole: updated.role,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      });
    }

    return { user: updated };
  }

  async getBootstrapStatus() {
    return this.deps.adminBootstrapService.getStatus();
  }

  async deactivateBootstrap(params: {
    actorUserId: number;
    actorEmail: string;
    reason?: string;
    ipAddress: string;
    userAgent: string | null;
  }) {
    const result = await this.deps.adminBootstrapService.deactivateBootstrap({
      actorUserId: params.actorUserId,
      actorEmail: params.actorEmail,
      reason: params.reason,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    });

    return { success: true, ...result };
  }

  async getAuditLogs() {
    const status = await this.deps.adminBootstrapService.getStatus();
    return { logs: status.recentAuditLogs };
  }

  async updateCommissionRate(commissionRatePct: number) {
    await this.repo.upsertCommissionRate(commissionRatePct);
    return { commissionRatePct };
  }
}

export const adminService = new AdminService();
