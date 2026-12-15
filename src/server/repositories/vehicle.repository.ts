import { and, desc, eq, gte, ilike, inArray, lte, or } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  availabilityBlocks,
  bookings,
  reviews,
  users,
  vehicleImages,
  vehicleOwners,
  vehicles,
} from '../../db/schema.ts';
import { ACTIVE_BOOKING_STATUSES } from '../bookings.ts';
import type {
  CreateVehicleValidatedData,
  PublicVehicleListFilters,
  UpdateVehicleBodyInput,
} from '../validators/vehicle.validator.ts';

export class VehicleRepository {
  async findPublicVehicles(filters: PublicVehicleListFilters) {
    const conditions = [
      eq(vehicles.approvalStatus, 'APPROVED'),
      eq(vehicleOwners.verificationStatus, 'VERIFIED'),
    ];

    if (filters.q) {
      conditions.push(
        or(
          ilike(vehicles.make, `%${filters.q}%`),
          ilike(vehicles.model, `%${filters.q}%`),
          ilike(vehicles.location, `%${filters.q}%`)
        )!
      );
    }
    if (filters.location && filters.location !== 'ALL') {
      conditions.push(ilike(vehicles.location, `%${filters.location}%`));
    }
    if (filters.category && filters.category !== 'ALL') {
      conditions.push(eq(vehicles.category, filters.category.toUpperCase()));
    }
    if (filters.transmission && filters.transmission !== 'ALL') {
      conditions.push(
        eq(vehicles.transmission, filters.transmission.toUpperCase())
      );
    }
    if (filters.minSeats > 0) {
      conditions.push(gte(vehicles.seats, filters.minSeats));
    }
    if (filters.maxPrice > 0) {
      conditions.push(lte(vehicles.dailyRateNgn, filters.maxPrice));
    }
    if (filters.rentalOption === 'SELF_DRIVE') {
      conditions.push(eq(vehicles.allowsSelfDrive, true));
    } else if (filters.rentalOption === 'CHAUFFEUR') {
      conditions.push(eq(vehicles.allowsChauffeur, true));
    }

    return db
      .select({
        vehicle: vehicles,
        ownerCompany: vehicleOwners.companyName,
      })
      .from(vehicles)
      .innerJoin(vehicleOwners, eq(vehicles.ownerId, vehicleOwners.id))
      .where(and(...conditions))
      .orderBy(desc(vehicles.createdAt));
  }

  async findPublicVehicleById(vehicleId: number) {
    const rows = await db
      .select({
        vehicle: vehicles,
        ownerCompany: vehicleOwners.companyName,
        ownerLocation: vehicleOwners.location,
        ownerVerificationStatus: vehicleOwners.verificationStatus,
      })
      .from(vehicles)
      .innerJoin(vehicleOwners, eq(vehicles.ownerId, vehicleOwners.id))
      .where(eq(vehicles.id, vehicleId))
      .limit(1);

    return rows[0] ?? null;
  }

  async findPublicVehicleDetails(vehicleId: number) {
    const gallery = await db
      .select()
      .from(vehicleImages)
      .where(eq(vehicleImages.vehicleId, vehicleId));

    const carReviews = await db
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
      .where(eq(reviews.vehicleId, vehicleId))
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
          eq(bookings.vehicleId, vehicleId),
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
          eq(availabilityBlocks.targetType, 'VEHICLE'),
          eq(availabilityBlocks.targetId, vehicleId)
        )
      );

    return {
      gallery,
      carReviews,
      unavailableWindows: [...bookedRanges, ...blockedRanges],
    };
  }

  async findOwnerByUserId(userId: number) {
    const [owner] = await db
      .select()
      .from(vehicleOwners)
      .where(eq(vehicleOwners.userId, userId))
      .limit(1);
    return owner ?? null;
  }

  async findVehicleById(vehicleId: number) {
    const [vehicle] = await db
      .select()
      .from(vehicles)
      .where(eq(vehicles.id, vehicleId))
      .limit(1);
    return vehicle ?? null;
  }

  async createVehicleWithPrimaryImage(
    ownerId: number,
    data: CreateVehicleValidatedData
  ) {
    const [vehicle] = await db.transaction(async (tx) => {
      const [v] = await tx
        .insert(vehicles)
        .values({
          ownerId,
          make: data.make,
          model: data.model,
          year: data.year,
          category: data.category,
          transmission: data.transmission,
          fuelType: data.fuelType,
          seats: data.seats,
          location: data.location,
          plateNumber: data.plateNumber,
          description: data.description,
          features: data.features,
          requirements: ['Valid ID required at pickup'],
          dailyRateNgn: data.dailyRateNgn,
          weeklyRateNgn: data.weeklyRateNgn,
          monthlyRateNgn: data.monthlyRateNgn,
          allowsSelfDrive: data.allowsSelfDrive,
          allowsChauffeur: data.allowsChauffeur,
          approvalStatus: 'PENDING',
          availabilityStatus: 'AVAILABLE',
          primaryImageUrl: data.primaryImageUrl,
        })
        .returning();

      await tx.insert(vehicleImages).values({
        vehicleId: v.id,
        imageUrl: data.primaryImageUrl,
        caption: `${v.year} ${v.make} ${v.model}`,
        sortOrder: 0,
      });

      return [v];
    });

    return vehicle;
  }

  async updateVehicle(
    vehicle: typeof vehicles.$inferSelect,
    input: UpdateVehicleBodyInput & { validatedPrimaryImageUrl?: string }
  ) {
    const {
      make,
      model,
      year,
      category,
      transmission,
      fuelType,
      seats,
      location,
      plateNumber,
      description,
      features,
      dailyRateNgn,
      weeklyRateNgn,
      monthlyRateNgn,
      allowsSelfDrive,
      allowsChauffeur,
      availabilityStatus,
      validatedPrimaryImageUrl,
    } = input;

    const [updated] = await db
      .update(vehicles)
      .set({
        make: typeof make === 'string' && make.trim() ? make.trim() : vehicle.make,
        model:
          typeof model === 'string' && model.trim()
            ? model.trim()
            : vehicle.model,
        year:
          Number(year) >= 1995 && Number(year) <= 2028
            ? Math.floor(Number(year))
            : vehicle.year,
        category:
          typeof category === 'string' && category.trim()
            ? category.toUpperCase()
            : vehicle.category,
        transmission:
          typeof transmission === 'string' &&
          ['AUTOMATIC', 'MANUAL'].includes(transmission.toUpperCase())
            ? transmission.toUpperCase()
            : vehicle.transmission,
        fuelType:
          typeof fuelType === 'string' && fuelType.trim()
            ? fuelType.trim()
            : vehicle.fuelType,
        seats:
          Number(seats) >= 2 && Number(seats) <= 50
            ? Math.floor(Number(seats))
            : vehicle.seats,
        location:
          typeof location === 'string' && location.trim()
            ? location.trim()
            : vehicle.location,
        plateNumber:
          typeof plateNumber === 'string' && plateNumber.trim()
            ? plateNumber.trim().toUpperCase()
            : vehicle.plateNumber,
        description:
          typeof description === 'string' && description.trim()
            ? description.trim()
            : vehicle.description,
        features: Array.isArray(features)
          ? features.map((f) => String(f).trim()).filter(Boolean)
          : vehicle.features,
        dailyRateNgn:
          Number(dailyRateNgn) >= 5000
            ? Math.round(Number(dailyRateNgn))
            : vehicle.dailyRateNgn,
        weeklyRateNgn:
          Number(weeklyRateNgn) >= 10000
            ? Math.round(Number(weeklyRateNgn))
            : vehicle.weeklyRateNgn,
        monthlyRateNgn:
          Number(monthlyRateNgn) >= 50000
            ? Math.round(Number(monthlyRateNgn))
            : vehicle.monthlyRateNgn,
        allowsSelfDrive:
          typeof allowsSelfDrive === 'boolean'
            ? allowsSelfDrive
            : vehicle.allowsSelfDrive,
        allowsChauffeur:
          typeof allowsChauffeur === 'boolean'
            ? allowsChauffeur
            : vehicle.allowsChauffeur,
        availabilityStatus: ['AVAILABLE', 'RENTED', 'MAINTENANCE'].includes(
          String(availabilityStatus)
        )
          ? String(availabilityStatus)
          : vehicle.availabilityStatus,
        primaryImageUrl: validatedPrimaryImageUrl ?? vehicle.primaryImageUrl,
      })
      .where(eq(vehicles.id, vehicle.id))
      .returning();

    return updated;
  }

  async addVehicleImage(params: {
    vehicleId: number;
    imageUrl: string;
    caption: string | null;
    setAsPrimary: boolean;
  }) {
    const [createdImage] = await db.transaction(async (tx) => {
      const rows = await tx
        .insert(vehicleImages)
        .values({
          vehicleId: params.vehicleId,
          imageUrl: params.imageUrl,
          caption: params.caption,
          sortOrder: 1,
        })
        .returning();

      if (params.setAsPrimary) {
        await tx
          .update(vehicles)
          .set({ primaryImageUrl: params.imageUrl })
          .where(eq(vehicles.id, params.vehicleId));
      }

      return rows;
    });

    return createdImage;
  }

  async deleteVehicleImage(vehicleId: number, imageId: number) {
    await db
      .delete(vehicleImages)
      .where(
        and(
          eq(vehicleImages.id, imageId),
          eq(vehicleImages.vehicleId, vehicleId)
        )
      );
  }

  async hasActiveBookings(vehicleId: number): Promise<boolean> {
    const activeBookings = await db
      .select({ id: bookings.id })
      .from(bookings)
      .where(
        and(
          eq(bookings.vehicleId, vehicleId),
          inArray(bookings.status, [
            'PENDING',
            'AWAITING_PAYMENT',
            'CONFIRMED',
            'IN_PROGRESS',
          ])
        )
      )
      .limit(1);
    return activeBookings.length > 0;
  }

  async deleteVehicle(vehicleId: number) {
    await db.delete(vehicles).where(eq(vehicles.id, vehicleId));
  }
}

export const vehicleRepository = new VehicleRepository();
