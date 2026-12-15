import type { Request } from 'express';
import type { DurationUnit, RentalOption, ServiceType } from '../pricing.ts';
import { parsePositiveIntId } from '../utils/parsers.ts';

export function parseQuoteRequestBody(body: unknown) {
  const {
    driverId,
    vehicleId,
    serviceType = 'DRIVER_HIRE',
    rentalOption = 'CHAUFFEUR',
    durationUnit = 'DAILY',
    durationCount = 1,
  } = (body ?? {}) as Record<string, unknown>;

  return {
    driverId: driverId ? Number(driverId) : null,
    vehicleId: vehicleId ? Number(vehicleId) : null,
    serviceType: serviceType as ServiceType,
    rentalOption: rentalOption as RentalOption,
    durationUnit: durationUnit as DurationUnit,
    durationCount:
      durationCount === undefined ||
      durationCount === null ||
      durationCount === ''
        ? 1
        : Number(durationCount),
  };
}

export type ParseCreateBookingResult =
  | {
      ok: true;
      data: {
        driverId: number | null;
        vehicleId: number | null;
        serviceType: ServiceType;
        rentalOption: RentalOption;
        durationUnit: DurationUnit;
        durationCount: number;
        startDateIso: string;
        pickupLocation: string;
        destination?: string;
        customerName: string;
        customerPhone: string;
        customerEmail: string;
        notes?: string;
      };
    }
  | {
      ok: false;
      status: 400;
      error: string;
      code: 'MISSING_REQUIRED_FIELDS';
    };

export function validateCreateBookingBody(
  body: unknown
): ParseCreateBookingResult {
  const {
    driverId,
    vehicleId,
    serviceType = 'DRIVER_HIRE',
    rentalOption = 'CHAUFFEUR',
    durationUnit = 'DAILY',
    durationCount = 1,
    startDateIso,
    pickupLocation,
    destination,
    customerName,
    customerPhone,
    customerEmail,
    notes,
  } = (body ?? {}) as Record<string, unknown>;

  if (
    !startDateIso ||
    !pickupLocation ||
    !customerName ||
    !customerPhone ||
    !customerEmail
  ) {
    return {
      ok: false,
      status: 400,
      error:
        'Pickup date, pickup location, and customer contact details are required.',
      code: 'MISSING_REQUIRED_FIELDS',
    };
  }

  const parsedDriverId =
    driverId === undefined || driverId === null || driverId === ''
      ? null
      : Number(driverId);
  const parsedVehicleId =
    vehicleId === undefined || vehicleId === null || vehicleId === ''
      ? null
      : Number(vehicleId);
  const parsedDurationCount =
    durationCount === undefined || durationCount === null || durationCount === ''
      ? 1
      : Number(durationCount);

  return {
    ok: true,
    data: {
      driverId: parsedDriverId,
      vehicleId: parsedVehicleId,
      serviceType: serviceType as ServiceType,
      rentalOption: rentalOption as RentalOption,
      durationUnit: durationUnit as DurationUnit,
      durationCount: parsedDurationCount,
      startDateIso: String(startDateIso),
      pickupLocation: String(pickupLocation),
      destination: destination ? String(destination) : undefined,
      customerName: String(customerName),
      customerPhone: String(customerPhone),
      customerEmail: String(customerEmail),
      notes: notes ? String(notes) : undefined,
    },
  };
}

export function parseBookingIdParam(
  rawId: unknown
): { ok: true; id: number } | { ok: false; status: 400; error: string } {
  const id = parsePositiveIntId(rawId);
  if (id === null) {
    return { ok: false, status: 400, error: 'Invalid booking ID.' };
  }
  return { ok: true, id };
}

export function validateDisputeRequest(
  req: Request
):
  | { ok: true; bookingId: number; reason: string }
  | { ok: false; status: 400 | 404; error: string } {
  const reason = String(req.body?.reason || '').trim();
  if (reason.length < 5) {
    return { ok: false, status: 400, error: 'Please describe the issue.' };
  }

  const bookingId = parsePositiveIntId(req.params.id);
  if (bookingId === null) {
    return { ok: false, status: 404, error: 'Booking not found.' };
  }

  return { ok: true, bookingId, reason };
}
