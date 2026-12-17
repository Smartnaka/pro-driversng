import { and, count, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  account,
  driverDocuments,
  driverProfiles,
  session,
  users,
  vehicleOwners,
  vehicles,
} from '../../db/schema.ts';
import type { AuthUser, NotificationPrefs } from '../auth.ts';

export interface UpdateUserProfileInput {
  userId: number;
  role: string;
  previousFullName: string;
  fullName: string;
  email: string;
  phone: string | null;
  avatarUrl: string | null;
  defaultPickupLocation: string | null;
  notificationPrefs: NotificationPrefs;
}

export class AuthRepository {
  async findUserIdByEmail(email: string): Promise<number | null> {
    const [existing] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    return existing?.id ?? null;
  }

  async findUserById(userId: number) {
    const [row] = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    return row ?? null;
  }

  async findCredentialPasswordHash(userId: number): Promise<string | null> {
    const [credentialAccount] = await db
      .select({ password: account.password })
      .from(account)
      .where(
        and(eq(account.userId, userId), eq(account.providerId, 'credential'))
      )
      .limit(1);

    return credentialAccount?.password ?? null;
  }

  async promoteCustomerToDriver(authUser: AuthUser): Promise<boolean> {
    return db.transaction(async (tx) => {
      const existingDriver = await tx
        .select({ id: driverProfiles.id })
        .from(driverProfiles)
        .where(eq(driverProfiles.userId, authUser.id))
        .limit(1);

      if (existingDriver.length > 0) {
        await tx
          .update(users)
          .set({ role: 'DRIVER', updatedAt: new Date() })
          .where(eq(users.id, authUser.id));
        return false;
      }

      await tx
        .update(users)
        .set({ role: 'DRIVER', updatedAt: new Date() })
        .where(eq(users.id, authUser.id));

      await tx.insert(driverProfiles).values({
        userId: authUser.id,
        fullName: authUser.fullName,
        photoUrl:
          authUser.avatarUrl ||
          '/src/assets/images/driver_chinedu_okafor_1795309128141.jpg',
        location: 'Victoria Island, Lagos',
        serviceAreas: ['Victoria Island', 'Ikoyi', 'Lekki Phase 1'],
        yearsExperience: 3,
        bio: 'Professional driver onboarded via ProDriversNG.',
        categories: ['Executive Chauffeur'],
        languages: ['English'],
        hourlyRateNgn: 3500,
        dailyRateNgn: 22000,
        weeklyRateNgn: 130000,
        monthlyRateNgn: 450000,
        verificationStatus: 'PENDING',
        availabilityStatus: 'AVAILABLE',
      });

      return true;
    });
  }

  async promoteCustomerToVehicleOwner(authUser: AuthUser): Promise<boolean> {
    return db.transaction(async (tx) => {
      const existingOwner = await tx
        .select({ id: vehicleOwners.id })
        .from(vehicleOwners)
        .where(eq(vehicleOwners.userId, authUser.id))
        .limit(1);

      if (existingOwner.length > 0) {
        await tx
          .update(users)
          .set({ role: 'VEHICLE_OWNER', updatedAt: new Date() })
          .where(eq(users.id, authUser.id));
        return false;
      }

      await tx
        .update(users)
        .set({ role: 'VEHICLE_OWNER', updatedAt: new Date() })
        .where(eq(users.id, authUser.id));

      await tx.insert(vehicleOwners).values({
        userId: authUser.id,
        companyName: `${authUser.fullName} Fleet`,
        location: 'Lagos',
        contactPhone: authUser.phone || '+234 800 000 0000',
        verificationStatus: 'PENDING',
      });

      return true;
    });
  }

  async loadProfileSummary(userId: number) {
    const [driver] = await db
      .select()
      .from(driverProfiles)
      .where(eq(driverProfiles.userId, userId))
      .limit(1);

    const [owner] = await db
      .select()
      .from(vehicleOwners)
      .where(eq(vehicleOwners.userId, userId))
      .limit(1);

    let ownerVehiclesCount = 0;
    let driverDocsCount = 0;

    if (driver) {
      const [docAgg] = await db
        .select({ total: count() })
        .from(driverDocuments)
        .where(eq(driverDocuments.driverId, driver.id));
      driverDocsCount = Number(docAgg?.total ?? 0);
    }

    if (owner) {
      const [vehAgg] = await db
        .select({ total: count() })
        .from(vehicles)
        .where(eq(vehicles.ownerId, owner.id));
      ownerVehiclesCount = Number(vehAgg?.total ?? 0);
    }

    return {
      driverProfile: driver || null,
      vehicleOwner: owner || null,
      driverDocsCount,
      ownerVehiclesCount,
    };
  }

  async updateUserProfile(input: UpdateUserProfileInput) {
    return db.transaction(async (tx) => {
      const [row] = await tx
        .update(users)
        .set({
          fullName: input.fullName,
          email: input.email,
          phone: input.phone,
          avatarUrl: input.avatarUrl,
          defaultPickupLocation: input.defaultPickupLocation,
          notificationPrefs: input.notificationPrefs,
          updatedAt: new Date(),
        })
        .where(eq(users.id, input.userId))
        .returning();

      if (
        input.role === 'DRIVER' &&
        input.fullName !== input.previousFullName
      ) {
        await tx
          .update(driverProfiles)
          .set({ fullName: input.fullName })
          .where(eq(driverProfiles.userId, input.userId));
      }

      return row;
    });
  }

  async markOnboardingCompleted(userId: number) {
    const [row] = await db
      .update(users)
      .set({
        onboardingCompleted: true,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId))
      .returning();

    return row ?? null;
  }

  async deactivateUser(userId: number): Promise<void> {
    await db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ isActive: false, updatedAt: new Date() })
        .where(eq(users.id, userId));

      await tx.delete(session).where(eq(session.userId, userId));
    });
  }
}

export const authRepository = new AuthRepository();
