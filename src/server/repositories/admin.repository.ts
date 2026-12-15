import { count, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  bookings,
  bookingStatusLogs,
  driverDocuments,
  driverProfiles,
  payments,
  platformSettings,
  users,
  vehicleOwners,
  vehicles,
} from '../../db/schema.ts';
import {
  assertValidBookingTransition,
  BookingConflictError,
  BookingServiceError,
  checkAvailabilityConflicts,
  createNotification,
  isActiveBookingStatus,
} from '../bookings.ts';
import type {
  AdminManagedUserRole,
  AdminVerificationStatus,
  VehicleApprovalStatus,
} from '../validators/admin.validator.ts';

export class AdminRepository {
  async getOverviewSnapshot() {
    const [customerCount] = await db
      .select({ total: count() })
      .from(users)
      .where(eq(users.role, 'CUSTOMER'));
    const [driverCount] = await db
      .select({ total: count() })
      .from(driverProfiles);
    const [vehicleCount] = await db.select({ total: count() }).from(vehicles);
    const [bookingCount] = await db.select({ total: count() }).from(bookings);
    const [revenueAgg] = await db
      .select({
        grossVolume: sql<number>`coalesce(sum(${payments.amountNgn}), 0)`,
      })
      .from(payments)
      .where(eq(payments.status, 'PAID'));

    const pendingDrivers = await db
      .select()
      .from(driverProfiles)
      .where(eq(driverProfiles.verificationStatus, 'PENDING'));

    const allDrivers = await db
      .select()
      .from(driverProfiles)
      .orderBy(desc(driverProfiles.createdAt));

    const driverDocRows = await db
      .select()
      .from(driverDocuments)
      .orderBy(desc(driverDocuments.createdAt));

    const allOwners = await db
      .select({
        id: vehicleOwners.id,
        userId: vehicleOwners.userId,
        companyName: vehicleOwners.companyName,
        location: vehicleOwners.location,
        contactPhone: vehicleOwners.contactPhone,
        verificationStatus: vehicleOwners.verificationStatus,
        createdAt: vehicleOwners.createdAt,
        ownerEmail: users.email,
        ownerFullName: users.fullName,
      })
      .from(vehicleOwners)
      .innerJoin(users, eq(vehicleOwners.userId, users.id))
      .orderBy(desc(vehicleOwners.createdAt));

    const pendingVehicles = await db
      .select()
      .from(vehicles)
      .where(eq(vehicles.approvalStatus, 'PENDING'));

    const allVehicles = await db
      .select()
      .from(vehicles)
      .orderBy(desc(vehicles.createdAt));

    const recentBookings = await db
      .select()
      .from(bookings)
      .orderBy(desc(bookings.createdAt))
      .limit(50);

    const allUsers = await db
      .select({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
        phone: users.phone,
        role: users.role,
        isActive: users.isActive,
        isDemo: users.isDemo,
        createdAt: users.createdAt,
      })
      .from(users)
      .orderBy(desc(users.createdAt));

    return {
      totalCustomers: Number(customerCount?.total ?? 0),
      registeredDrivers: Number(driverCount?.total ?? 0),
      registeredVehicles: Number(vehicleCount?.total ?? 0),
      totalBookings: Number(bookingCount?.total ?? 0),
      grossRevenueNgn: Number(revenueAgg?.grossVolume ?? 0),
      pendingDrivers,
      allDrivers,
      driverDocRows,
      allOwners,
      pendingVehicles,
      allVehicles,
      recentBookings,
      allUsers,
    };
  }

  async verifyDriverTransactional(
    driverId: number,
    status: AdminVerificationStatus
  ) {
    const [updated] = await db.transaction(async (tx) => {
      const rows = await tx
        .update(driverProfiles)
        .set({ verificationStatus: status })
        .where(eq(driverProfiles.id, driverId))
        .returning();

      if (status === 'VERIFIED') {
        await tx
          .update(driverDocuments)
          .set({ status: 'VERIFIED', verifiedAt: new Date() })
          .where(eq(driverDocuments.driverId, driverId));
      }

      if (rows[0]) {
        await createNotification(
          {
            userId: rows[0].userId,
            type: 'VERIFICATION',
            title: `Driver Verification ${status === 'VERIFIED' ? 'Approved' : status === 'REJECTED' ? 'Rejected' : 'Updated'}`,
            message:
              status === 'VERIFIED'
                ? 'Your driver profile is now verified and visible on the ProDrivers marketplace.'
                : status === 'REJECTED'
                  ? 'Your driver verification documents require attention. Review and resubmit from your dashboard.'
                  : 'Your driver verification status is pending administrative review.',
            linkUrl: '/dashboard/driver',
          },
          tx as unknown as typeof db
        );
      }

      return rows;
    });

    return updated ?? null;
  }

  async verifyOwnerTransactional(
    ownerId: number,
    status: AdminVerificationStatus
  ) {
    const [updated] = await db.transaction(async (tx) => {
      const rows = await tx
        .update(vehicleOwners)
        .set({ verificationStatus: status })
        .where(eq(vehicleOwners.id, ownerId))
        .returning();

      if (rows[0]) {
        await createNotification(
          {
            userId: rows[0].userId,
            type: 'VERIFICATION',
            title: `Fleet Owner Verification ${status === 'VERIFIED' ? 'Approved' : status === 'REJECTED' ? 'Rejected' : 'Updated'}`,
            message:
              status === 'VERIFIED'
                ? 'Your fleet partner account is now verified. Approved vehicles can go live in the marketplace.'
                : status === 'REJECTED'
                  ? 'Your fleet verification requires updates. Review your company details in your Owner Dashboard.'
                  : 'Your fleet owner verification is pending administrative review.',
            linkUrl: '/dashboard/owner',
          },
          tx as unknown as typeof db
        );
      }

      return rows;
    });

    return updated ?? null;
  }

  async findVehicleById(vehicleId: number) {
    const [vehicle] = await db
      .select()
      .from(vehicles)
      .where(eq(vehicles.id, vehicleId))
      .limit(1);
    return vehicle ?? null;
  }

  async findOwnerById(ownerId: number) {
    const [owner] = await db
      .select()
      .from(vehicleOwners)
      .where(eq(vehicleOwners.id, ownerId))
      .limit(1);
    return owner ?? null;
  }

  async approveVehicleTransactional(params: {
    vehicleId: number;
    status: VehicleApprovalStatus;
    ownerUserId?: number | null;
  }) {
    const [updated] = await db.transaction(async (tx) => {
      const rows = await tx
        .update(vehicles)
        .set({ approvalStatus: params.status })
        .where(eq(vehicles.id, params.vehicleId))
        .returning();

      if (rows[0] && params.ownerUserId) {
        await createNotification(
          {
            userId: params.ownerUserId,
            type: 'VERIFICATION',
            title: `Vehicle Listing ${params.status === 'APPROVED' ? 'Approved' : params.status === 'REJECTED' ? 'Rejected' : 'Pending'}`,
            message: `${rows[0].year} ${rows[0].make} ${rows[0].model} (${rows[0].plateNumber}) approval status is now ${params.status}.`,
            linkUrl: '/dashboard/owner',
          },
          tx as unknown as typeof db
        );
      }

      return rows;
    });

    return updated ?? null;
  }

  async findBookingById(bookingId: number) {
    const [booking] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.id, bookingId))
      .limit(1);
    return booking ?? null;
  }

  async updateBookingTransactional(params: {
    bookingId: number;
    actorUserId: number;
    normalizedStatus?: string;
    normalizedDispute?: string;
    note?: string;
    lockRelatedResources: boolean;
    driverId: number | null;
    vehicleId: number | null;
  }) {
    const [updated] = await db.transaction(async (tx) => {
      if (params.lockRelatedResources) {
        if (params.driverId) {
          await tx
            .select({ id: driverProfiles.id })
            .from(driverProfiles)
            .where(eq(driverProfiles.id, params.driverId))
            .for('update')
            .limit(1);
        }
        if (params.vehicleId) {
          await tx
            .select({ id: vehicles.id })
            .from(vehicles)
            .where(eq(vehicles.id, params.vehicleId))
            .for('update')
            .limit(1);
        }
      }

      const [locked] = await tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, params.bookingId))
        .for('update')
        .limit(1);

      if (!locked) {
        throw new BookingServiceError(
          404,
          'BOOKING_NOT_FOUND',
          'Booking not found.'
        );
      }

      const lockedNextStatus = params.normalizedStatus ?? locked.status;
      const lockedNextDispute =
        params.normalizedDispute ?? locked.disputeStatus;

      if (lockedNextStatus !== locked.status) {
        assertValidBookingTransition(locked.status, lockedNextStatus);
        if (
          isActiveBookingStatus(lockedNextStatus) &&
          !isActiveBookingStatus(locked.status)
        ) {
          const conflict = await checkAvailabilityConflicts(
            {
              driverId: locked.driverId,
              vehicleId: locked.vehicleId,
              startDate: locked.startDate,
              endDate: locked.endDate,
              excludeBookingId: locked.id,
              lockRows: true,
            },
            tx as unknown as typeof db
          );
          if (conflict) {
            throw new BookingConflictError(conflict, 'BOOKING_CONFLICT');
          }
        }
      }

      const rows = await tx
        .update(bookings)
        .set({
          status: lockedNextStatus,
          disputeStatus: lockedNextDispute,
          updatedAt: new Date(),
        })
        .where(eq(bookings.id, params.bookingId))
        .returning();

      if (lockedNextStatus !== locked.status) {
        await tx.insert(bookingStatusLogs).values({
          bookingId: params.bookingId,
          fromStatus: locked.status,
          toStatus: lockedNextStatus,
          changedByUserId: params.actorUserId,
          note:
            params.note ??
            `Admin updated booking status to ${lockedNextStatus}.`,
        });
      }

      return rows;
    });

    return updated ?? null;
  }

  async findUserById(userId: number) {
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return user ?? null;
  }

  async updateUser(
    userId: number,
    values: { isActive: boolean; role: AdminManagedUserRole | string }
  ) {
    const [updated] = await db
      .update(users)
      .set({
        isActive: values.isActive,
        role: values.role,
      })
      .where(eq(users.id, userId))
      .returning({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
        role: users.role,
        isActive: users.isActive,
      });

    return updated;
  }

  async upsertCommissionRate(rate: number) {
    await db
      .insert(platformSettings)
      .values({ key: 'commission_rate_pct', value: String(rate) })
      .onConflictDoUpdate({
        target: platformSettings.key,
        set: { value: String(rate), updatedAt: new Date() },
      });
  }
}

export const adminRepository = new AdminRepository();
