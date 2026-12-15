import crypto from 'node:crypto';
import { count, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  driverDocuments,
  driverProfiles,
  users,
  vehicleOwners,
  vehicles,
} from '../../db/schema.ts';
import type { AuthUser, NotificationPrefs } from '../auth.ts';
import { createNotification } from '../bookings.ts';

export interface CreateRegisteredUserInput {
  email: string;
  fullName: string;
  phone: string | null;
  passwordHash: string;
  role: 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER';
  location: string;
  companyName?: string;
  yearsExperience: number;
}

export interface UpdateUserProfileInput {
  userId: number;
  role: string;
  previousFullName: string;
  fullName: string;
  email: string;
  phone: string | null;
  avatarUrl: string | null;
  defaultPickupLocation: string | null;
  onboardingCompleted: boolean;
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

  async findLoginUserByEmail(email: string) {
    const [row] = await db
      .select({
        id: users.id,
        uid: users.uid,
        email: users.email,
        role: users.role,
        passwordHash: users.passwordHash,
        isActive: users.isActive,
      })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    return row ?? null;
  }

  async findUserById(userId: number) {
    const [row] = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    return row ?? null;
  }

  async createRegisteredUser(input: CreateRegisteredUserInput) {
    return db.transaction(async (tx) => {
      const uid = `local_${crypto.randomUUID()}`;
      const [user] = await tx
        .insert(users)
        .values({
          uid,
          email: input.email,
          fullName: input.fullName,
          phone: input.phone,
          passwordHash: input.passwordHash,
          role: input.role,
          isDemo: false,
        })
        .returning();

      if (input.role === 'DRIVER') {
        await tx.insert(driverProfiles).values({
          userId: user.id,
          fullName: user.fullName,
          photoUrl: '/src/assets/images/driver_chinedu_okafor_1795309128141.jpg',
          location: String(input.location || 'Lagos'),
          serviceAreas: [
            String(input.location || 'Victoria Island'),
            'Ikoyi',
            'Lekki Phase 1',
          ],
          yearsExperience: Math.max(1, Number(input.yearsExperience) || 3),
          bio: 'Newly registered professional driver on ProDrivers. Update your biography and upload verification documents to start receiving confirmed bookings.',
          categories: ['Executive Chauffeur', 'Corporate Fleet'],
          languages: ['English'],
          hourlyRateNgn: 3500,
          dailyRateNgn: 22000,
          weeklyRateNgn: 130000,
          monthlyRateNgn: 450000,
          verificationStatus: 'PENDING',
          availabilityStatus: 'AVAILABLE',
        });
      }

      if (input.role === 'VEHICLE_OWNER') {
        await tx.insert(vehicleOwners).values({
          userId: user.id,
          companyName: input.companyName?.trim()
            ? input.companyName.trim()
            : `${user.fullName} Fleet`,
          location: String(input.location || 'Lagos'),
          contactPhone: input.phone || '+234 800 000 0000',
          verificationStatus: 'PENDING',
        });
      }

      await createNotification(
        {
          userId: user.id,
          type: 'GENERAL',
          title: 'Welcome to ProDrivers',
          message:
            input.role === 'DRIVER'
              ? 'Complete your driver profile and submit verification credentials to start receiving bookings.'
              : input.role === 'VEHICLE_OWNER'
                ? 'Complete your fleet verification and submit vehicles for admin approval.'
                : 'Complete your rider preferences to streamline future bookings.',
          linkUrl: '/onboarding',
        },
        tx as unknown as typeof db
      );

      return user;
    });
  }

  async promoteCustomerToDriver(authUser: AuthUser): Promise<boolean> {
    const existingDriver = await db
      .select()
      .from(driverProfiles)
      .where(eq(driverProfiles.userId, authUser.id))
      .limit(1);

    if (existingDriver.length > 0) {
      return false;
    }

    await db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ role: 'DRIVER' })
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
        bio: 'Professional driver registered via Google Sign-In.',
        categories: ['Executive Chauffeur'],
        languages: ['English'],
        hourlyRateNgn: 3500,
        dailyRateNgn: 22000,
        weeklyRateNgn: 130000,
        monthlyRateNgn: 450000,
        verificationStatus: 'PENDING',
      });
    });

    return true;
  }

  async promoteCustomerToVehicleOwner(authUser: AuthUser): Promise<boolean> {
    const existingOwner = await db
      .select()
      .from(vehicleOwners)
      .where(eq(vehicleOwners.userId, authUser.id))
      .limit(1);

    if (existingOwner.length > 0) {
      return false;
    }

    await db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ role: 'VEHICLE_OWNER' })
        .where(eq(users.id, authUser.id));

      await tx.insert(vehicleOwners).values({
        userId: authUser.id,
        companyName: `${authUser.fullName} Fleet`,
        location: 'Lagos',
        contactPhone: authUser.phone || '+234 800 000 0000',
        verificationStatus: 'PENDING',
      });
    });

    return true;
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
          onboardingCompleted: input.onboardingCompleted,
          notificationPrefs: input.notificationPrefs,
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

  async updatePasswordHash(userId: number, passwordHash: string): Promise<void> {
    await db
      .update(users)
      .set({ passwordHash })
      .where(eq(users.id, userId));
  }

  async deactivateUser(userId: number): Promise<void> {
    await db
      .update(users)
      .set({ isActive: false })
      .where(eq(users.id, userId));
  }
}

export const authRepository = new AuthRepository();
