import { isSafeImageInput } from '../auth.ts';
import { parsePositiveIntId } from '../utils/parsers.ts';

export const DEFAULT_VEHICLE_IMAGE_URL =
  '/src/assets/images/vehicle_exec_sedan_1795309126661.jpg';

export interface PublicVehicleListFilters {
  q: string;
  location: string;
  category: string;
  transmission: string;
  minSeats: number;
  maxPrice: number;
  rentalOption: string;
}

export function parsePublicVehicleFilters(
  query: Record<string, unknown>
): PublicVehicleListFilters {
  return {
    q: String(query.q || '').trim(),
    location: String(query.location || '').trim(),
    category: String(query.category || '').trim(),
    transmission: String(query.transmission || '').trim(),
    minSeats: Number(query.minSeats || 0),
    maxPrice: Number(query.maxPrice || 0),
    rentalOption: String(query.rentalOption || '').trim(),
  };
}

export function parseVehicleIdParam(
  rawId: unknown
): { ok: true; id: number } | { ok: false; status: 400; error: string } {
  const id = parsePositiveIntId(rawId);
  if (id === null) {
    return { ok: false, status: 400, error: 'Invalid vehicle ID.' };
  }
  return { ok: true, id };
}

export function parseVehicleImageIdParam(
  rawId: unknown
): { ok: true; id: number } | { ok: false; status: 400; error: string } {
  const id = parsePositiveIntId(rawId);
  if (id === null) {
    return { ok: false, status: 400, error: 'Invalid image ID.' };
  }
  return { ok: true, id };
}

export interface CreateVehicleValidatedData {
  make: string;
  model: string;
  year: number;
  category: string;
  transmission: string;
  fuelType: string;
  seats: number;
  location: string;
  plateNumber: string;
  description: string;
  features: string[];
  dailyRateNgn: number;
  weeklyRateNgn: number;
  monthlyRateNgn: number;
  allowsSelfDrive: boolean;
  allowsChauffeur: boolean;
  primaryImageUrl: string;
}

export function validateCreateVehicleBody(
  body: unknown
):
  | { ok: true; data: CreateVehicleValidatedData }
  | { ok: false; status: 400; error: string } {
  const {
    make,
    model,
    year,
    category = 'SEDAN',
    transmission = 'AUTOMATIC',
    fuelType = 'Petrol',
    seats = 5,
    location,
    plateNumber,
    description,
    features,
    dailyRateNgn,
    weeklyRateNgn,
    monthlyRateNgn,
    allowsSelfDrive = true,
    allowsChauffeur = true,
    primaryImageUrl = DEFAULT_VEHICLE_IMAGE_URL,
  } = (body ?? {}) as Record<string, unknown>;

  if (!make || !model || !location || !plateNumber || !dailyRateNgn) {
    return {
      ok: false,
      status: 400,
      error:
        'Make, model, location, plate number, and daily rate are required.',
    };
  }

  const safeImageUrl = isSafeImageInput(primaryImageUrl)
    ? primaryImageUrl.trim()
    : DEFAULT_VEHICLE_IMAGE_URL;

  const parsedFeatures =
    Array.isArray(features) && features.length > 0
      ? features.map((f) => String(f).trim()).filter(Boolean)
      : ['Full AC', 'Comprehensive Insurance'];

  const cleanMake = String(make).trim();
  const cleanModel = String(model).trim();
  const cleanLocation = String(location).trim();
  const cleanYear = Math.max(1995, Math.min(2028, Number(year) || 2023));
  const dailyRate = Math.max(5000, Number(dailyRateNgn));

  return {
    ok: true,
    data: {
      make: cleanMake,
      model: cleanModel,
      year: cleanYear,
      category: String(category).toUpperCase(),
      transmission: String(transmission).toUpperCase(),
      fuelType: String(fuelType),
      seats: Math.max(2, Number(seats) || 5),
      location: cleanLocation,
      plateNumber: String(plateNumber).trim().toUpperCase(),
      description:
        String(description || '').trim() ||
        `${Number(year) || 2023} ${make} ${model} available in ${location}.`,
      features: parsedFeatures,
      dailyRateNgn: dailyRate,
      weeklyRateNgn: Math.max(
        25000,
        Number(weeklyRateNgn) || Number(dailyRateNgn) * 6
      ),
      monthlyRateNgn: Math.max(
        100000,
        Number(monthlyRateNgn) || Number(dailyRateNgn) * 22
      ),
      allowsSelfDrive: Boolean(allowsSelfDrive),
      allowsChauffeur: Boolean(allowsChauffeur),
      primaryImageUrl: safeImageUrl,
    },
  };
}

export interface UpdateVehicleBodyInput {
  make?: unknown;
  model?: unknown;
  year?: unknown;
  category?: unknown;
  transmission?: unknown;
  fuelType?: unknown;
  seats?: unknown;
  location?: unknown;
  plateNumber?: unknown;
  description?: unknown;
  features?: unknown;
  dailyRateNgn?: unknown;
  weeklyRateNgn?: unknown;
  monthlyRateNgn?: unknown;
  allowsSelfDrive?: unknown;
  allowsChauffeur?: unknown;
  availabilityStatus?: unknown;
  primaryImageUrl?: unknown;
}

export function validateUpdateVehicleBody(body: unknown):
  | {
      ok: true;
      data: UpdateVehicleBodyInput & { validatedPrimaryImageUrl?: string };
    }
  | { ok: false; status: 400; error: string } {
  const payload = ((body ?? {}) as Record<
    string,
    unknown
  >) as UpdateVehicleBodyInput;
  const { primaryImageUrl } = payload;

  let validatedPrimaryImageUrl: string | undefined;
  if (
    primaryImageUrl !== undefined &&
    primaryImageUrl !== null &&
    primaryImageUrl !== ''
  ) {
    if (!isSafeImageInput(primaryImageUrl)) {
      return {
        ok: false,
        status: 400,
        error:
          'Vehicle photo must be a valid HTTPS URL, preset asset, or PNG/JPEG/WEBP upload.',
      };
    }
    validatedPrimaryImageUrl = primaryImageUrl.trim();
  }

  return {
    ok: true,
    data: {
      ...payload,
      validatedPrimaryImageUrl,
    },
  };
}

export function validateAddVehicleImageBody(body: unknown):
  | {
      ok: true;
      data: {
        imageUrl: string;
        caption: string | null;
        setAsPrimary: boolean;
      };
    }
  | { ok: false; status: 400; error: string } {
  const { imageUrl, caption, setAsPrimary } = (body ?? {}) as Record<
    string,
    unknown
  >;

  if (!isSafeImageInput(imageUrl)) {
    return {
      ok: false,
      status: 400,
      error:
        'Image must be an HTTPS URL, preset asset, or PNG/JPEG/WEBP image under 650KB.',
    };
  }

  return {
    ok: true,
    data: {
      imageUrl: imageUrl.trim(),
      caption: caption ? String(caption).trim() : null,
      setAsPrimary: Boolean(setAsPrimary),
    },
  };
}
