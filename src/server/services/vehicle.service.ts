import type { AuthUser } from '../auth.ts';
import {
  vehicleRepository,
  type VehicleRepository,
} from '../repositories/vehicle.repository.ts';
import type {
  CreateVehicleValidatedData,
  PublicVehicleListFilters,
  UpdateVehicleBodyInput,
} from '../validators/vehicle.validator.ts';

export class VehicleHttpError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'VehicleHttpError';
    this.statusCode = statusCode;
  }
}

export class VehicleService {
  constructor(
    private readonly repo: VehicleRepository = vehicleRepository
  ) {}

  async listPublicVehicles(filters: PublicVehicleListFilters) {
    const rows = await this.repo.findPublicVehicles(filters);
    return {
      cars: rows.map((r) => ({
        ...r.vehicle,
        ownerCompany: r.ownerCompany,
      })),
    };
  }

  async getPublicVehicleDetails(vehicleId: number) {
    const row = await this.repo.findPublicVehicleById(vehicleId);
    if (
      !row ||
      row.vehicle.approvalStatus !== 'APPROVED' ||
      row.ownerVerificationStatus !== 'VERIFIED'
    ) {
      throw new VehicleHttpError(404, 'Vehicle listing not found.');
    }

    const details = await this.repo.findPublicVehicleDetails(vehicleId);
    return {
      car: {
        ...row.vehicle,
        ownerCompany: row.ownerCompany,
        ownerLocation: row.ownerLocation,
      },
      images: details.gallery,
      reviews: details.carReviews,
      unavailableWindows: details.unavailableWindows,
    };
  }

  async createOwnerVehicle(userId: number, data: CreateVehicleValidatedData) {
    const owner = await this.repo.findOwnerByUserId(userId);
    if (!owner) {
      throw new VehicleHttpError(404, 'Vehicle owner profile not found.');
    }

    const vehicle = await this.repo.createVehicleWithPrimaryImage(
      owner.id,
      data
    );
    return { vehicle };
  }

  private async getAuthorizedVehicle(vehicleId: number, authUser: AuthUser) {
    const owner = await this.repo.findOwnerByUserId(authUser.id);
    const vehicle = await this.repo.findVehicleById(vehicleId);

    if (
      !vehicle ||
      (!owner && authUser.role !== 'ADMIN') ||
      (owner && vehicle.ownerId !== owner.id && authUser.role !== 'ADMIN')
    ) {
      throw new VehicleHttpError(404, 'Vehicle not found.');
    }

    return vehicle;
  }

  async updateOwnerVehicle(
    vehicleId: number,
    authUser: AuthUser,
    input: UpdateVehicleBodyInput & { validatedPrimaryImageUrl?: string }
  ) {
    const vehicle = await this.getAuthorizedVehicle(vehicleId, authUser);
    const updated = await this.repo.updateVehicle(vehicle, input);
    return { vehicle: updated };
  }

  async addVehicleImage(
    vehicleId: number,
    authUser: AuthUser,
    data: { imageUrl: string; caption: string | null; setAsPrimary: boolean }
  ) {
    const vehicle = await this.getAuthorizedVehicle(vehicleId, authUser);
    const createdImage = await this.repo.addVehicleImage({
      vehicleId: vehicle.id,
      imageUrl: data.imageUrl,
      caption: data.caption,
      setAsPrimary: data.setAsPrimary,
    });
    return { image: createdImage };
  }

  async deleteVehicleImage(
    vehicleId: number,
    imageId: number,
    authUser: AuthUser
  ) {
    const vehicle = await this.getAuthorizedVehicle(vehicleId, authUser);
    await this.repo.deleteVehicleImage(vehicle.id, imageId);
    return { deleted: true };
  }

  async deleteOwnerVehicle(vehicleId: number, authUser: AuthUser) {
    const vehicle = await this.getAuthorizedVehicle(vehicleId, authUser);
    const hasActive = await this.repo.hasActiveBookings(vehicle.id);
    if (hasActive) {
      throw new VehicleHttpError(
        409,
        'Cannot remove a vehicle with active or upcoming bookings. Set status to Maintenance instead.'
      );
    }

    await this.repo.deleteVehicle(vehicle.id);
    return { deleted: true };
  }
}

export const vehicleService = new VehicleService();
