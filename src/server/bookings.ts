import crypto from 'node:crypto';
import { and, eq, gt, inArray, lt, ne } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  availabilityBlocks,
  bookings,
  bookingStatusLogs,
  driverProfiles,
  notifications,
  users,
  vehicles,
  vehicleOwners,
} from '../db/schema.ts';
import {
  calculateBookingPricing,
  computeEndDate,
  type DurationUnit,
  type PricingQuoteResult,
  type RentalOption,
  type ServiceType,
} from './pricing.ts';

export const BOOKING_STATUSES = [
  'PENDING',
  'AWAITING_PAYMENT',
  'CONFIRMED',
  'IN_PROGRESS',
  'COMPLETED',
  'CANCELLED',
  'REFUNDED',
] as const;

export type BookingStatus = (typeof BOOKING_STATUSES)[number];

export const ACTIVE_BOOKING_STATUSES: readonly BookingStatus[] = [
  'PENDING',
  'AWAITING_PAYMENT',
  'CONFIRMED',
  'IN_PROGRESS',
];

export const TERMINAL_BOOKING_STATUSES: readonly BookingStatus[] = [
  'COMPLETED',
  'CANCELLED',
  'REFUNDED',
];

export const SERVICE_TYPES: readonly ServiceType[] = [
  'DRIVER_HIRE',
  'CAR_RENTAL',
  'CHAUFFEUR_CAR',
  'AIRPORT_TRANSFER',
  'CORPORATE',
  'INTERCITY',
  'EVENT',
];

export const RENTAL_OPTIONS: readonly RentalOption[] = [
  'SELF_DRIVE',
  'CHAUFFEUR',
  'DRIVER_ONLY',
];

export const DURATION_UNITS: readonly DurationUnit[] = [
  'HOURLY',
  'DAILY',
  'WEEKLY',
  'MONTHLY',
];

export const DISPUTE_STATUSES = ['NONE', 'OPEN', 'RESOLVED'] as const;
export type DisputeStatus = (typeof DISPUTE_STATUSES)[number];

export const MAX_BOOKING_LEAD_DAYS = 365;
export const START_DATE_PAST_GRACE_MS = 15 * 60 * 1000;
export const MAX_DURATION_BY_UNIT: Record<DurationUnit, number> = {
  HOURLY: 72,
  DAILY: 365,
  WEEKLY: 52,
  MONTHLY: 12,
};

export const ALLOWED_BOOKING_TRANSITIONS: Record<
  BookingStatus,
  readonly BookingStatus[]
> = {
  PENDING: ['AWAITING_PAYMENT', 'CONFIRMED', 'CANCELLED', 'REFUNDED'],
  AWAITING_PAYMENT: ['CONFIRMED', 'CANCELLED', 'REFUNDED'],
  CONFIRMED: ['IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'REFUNDED'],
  IN_PROGRESS: ['COMPLETED', 'CANCELLED', 'REFUNDED'],
  COMPLETED: ['REFUNDED'],
  CANCELLED: [],
  REFUNDED: [],
};

export class BookingServiceError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'BookingServiceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class BookingValidationError extends BookingServiceError {
  constructor(message: string, code = 'BOOKING_VALIDATION_ERROR') {
    super(400, code, message);
    this.name = 'BookingValidationError';
  }
}

export class BookingConflictError extends BookingServiceError {
  constructor(message: string, code = 'BOOKING_CONFLICT') {
    super(409, code, message);
    this.name = 'BookingConflictError';
  }
}

export class BookingTransitionError extends BookingServiceError {
  constructor(
    message: string,
    code = 'INVALID_STATUS_TRANSITION',
    statusCode = 400
  ) {
    super(statusCode, code, message);
    this.name = 'BookingTransitionError';
  }
}

export function isValidBookingStatus(value: string): value is BookingStatus {
  return (BOOKING_STATUSES as readonly string[]).includes(value);
}

export function isActiveBookingStatus(status: string): boolean {
  return (ACTIVE_BOOKING_STATUSES as readonly string[]).includes(status);
}

export function isValidBookingTransition(
  fromStatus: BookingStatus,
  toStatus: BookingStatus
): boolean {
  return ALLOWED_BOOKING_TRANSITIONS[fromStatus].includes(toStatus);
}

export function assertValidBookingTransition(
  fromStatusRaw: string,
  toStatusRaw: string,
  options?: { allowSame?: boolean }
): BookingStatus {
  const fromStatus = String(fromStatusRaw || '').trim().toUpperCase();
  const toStatus = String(toStatusRaw || '').trim().toUpperCase();

  if (!isValidBookingStatus(fromStatus)) {
    throw new BookingTransitionError(
      `Invalid current booking status "${fromStatusRaw}".`,
      'INVALID_CURRENT_STATUS'
    );
  }
  if (!isValidBookingStatus(toStatus)) {
    throw new BookingTransitionError(
      `Invalid target booking status "${toStatusRaw}".`,
      'INVALID_TARGET_STATUS'
    );
  }

  if (fromStatus === toStatus) {
    if (options?.allowSame) {
      return toStatus;
    }
    throw new BookingTransitionError(
      `Booking is already in ${toStatus} status.`,
      'REDUNDANT_STATUS_TRANSITION',
      409
    );
  }

  if (!isValidBookingTransition(fromStatus, toStatus)) {
    throw new BookingTransitionError(
      `Cannot transition booking from ${fromStatus} to ${toStatus}.`,
      'INVALID_STATUS_TRANSITION',
      409
    );
  }

  return toStatus;
}

export function assertDriverCanUpdateTripStatus(
  booking: {
    status: string;
    driverDecision: string | null;
    ownerDecision: string | null;
    vehicleId: number | null;
  },
  nextStatusRaw: string
): 'IN_PROGRESS' | 'COMPLETED' {
  const nextStatus = String(nextStatusRaw || '').trim().toUpperCase();
  if (nextStatus !== 'IN_PROGRESS' && nextStatus !== 'COMPLETED') {
    throw new BookingTransitionError(
      'Driver can transition trips to IN_PROGRESS or COMPLETED.',
      'INVALID_TARGET_STATUS',
      400
    );
  }

  if (nextStatus === 'IN_PROGRESS') {
    if (booking.status !== 'CONFIRMED' || booking.driverDecision !== 'ACCEPTED') {
      throw new BookingTransitionError(
        'Only confirmed bookings that you have accepted can be started.',
        'INVALID_STATUS_TRANSITION',
        409
      );
    }
    if (booking.vehicleId !== null && booking.ownerDecision !== 'ACCEPTED') {
      throw new BookingTransitionError(
        'Vehicle owner must approve the rental before starting this trip.',
        'OWNER_APPROVAL_REQUIRED',
        409
      );
    }
  } else if (booking.status !== 'IN_PROGRESS') {
    throw new BookingTransitionError(
      'Only trips currently in progress can be marked completed.',
      'INVALID_STATUS_TRANSITION',
      409
    );
  }

  assertValidBookingTransition(booking.status, nextStatus);
  return nextStatus;
}

export interface CreateBookingPayload {
  customerId: number;
  driverId?: number | null;
  vehicleId?: number | null;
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
}

export interface ValidatedBookingInput {
  customerId: number;
  driverId: number | null;
  vehicleId: number | null;
  serviceType: ServiceType;
  rentalOption: RentalOption;
  durationUnit: DurationUnit;
  durationCount: number;
  startDate: Date;
  endDate: Date;
  pickupLocation: string;
  destination: string | null;
  customerName: string;
  customerPhone: string;
  customerEmail: string;
  notes: string | null;
}

function parseOptionalPositiveId(
  value: number | null | undefined,
  label: string
): number | null {
  if (value === null || value === undefined || value === ('' as unknown)) {
    return null;
  }
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) {
    throw new BookingValidationError(
      `${label} must be a positive integer.`,
      'INVALID_RESOURCE_ID'
    );
  }
  return num;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if ([4, 6, 9, 11].includes(month)) return 30;
  return 31;
}

const STRICT_ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|([+-])(\d{2}):?(\d{2})))?$/;

export function parseStrictIsoDate(
  rawInput: unknown,
  label: string,
  errorCode: string
): Date {
  const raw = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!raw) {
    throw new BookingValidationError(`${label} is required.`, errorCode);
  }

  const match = STRICT_ISO_DATE_RE.exec(raw);
  if (!match) {
    throw new BookingValidationError(
      `${label} must be a valid ISO-8601 date or timestamp.`,
      errorCode
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hasTime = match[4] !== undefined;
  const hour = hasTime ? Number(match[4]) : 0;
  const minute = hasTime ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    throw new BookingValidationError(
      `${label} contains an invalid calendar date or time.`,
      errorCode
    );
  }

  if (match[8] !== undefined && match[9] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMin = Number(match[9]);
    if (tzHour > 23 || tzMin > 59) {
      throw new BookingValidationError(
        `${label} contains an invalid timezone offset.`,
        errorCode
      );
    }
  }

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new BookingValidationError(`${label} is invalid.`, errorCode);
  }
  return parsed;
}

export function validateBookingDatesAndInput(
  payload: CreateBookingPayload,
  now: Date = new Date()
): ValidatedBookingInput {
  if (!Number.isInteger(payload.customerId) || payload.customerId <= 0) {
    throw new BookingValidationError('Valid customer account is required.');
  }

  const serviceType = String(payload.serviceType || '').trim().toUpperCase();
  if (!(SERVICE_TYPES as readonly string[]).includes(serviceType)) {
    throw new BookingValidationError(
      'Invalid booking service type.',
      'INVALID_SERVICE_TYPE'
    );
  }

  const rentalOption = String(payload.rentalOption || '').trim().toUpperCase();
  if (!(RENTAL_OPTIONS as readonly string[]).includes(rentalOption)) {
    throw new BookingValidationError(
      'Invalid rental option.',
      'INVALID_RENTAL_OPTION'
    );
  }

  const durationUnit = String(payload.durationUnit || '').trim().toUpperCase();
  if (!(DURATION_UNITS as readonly string[]).includes(durationUnit)) {
    throw new BookingValidationError(
      'Invalid booking duration unit.',
      'INVALID_DURATION_UNIT'
    );
  }

  const durationCount = Number(payload.durationCount);
  const maxForUnit = MAX_DURATION_BY_UNIT[durationUnit as DurationUnit];
  if (
    !Number.isFinite(durationCount) ||
    !Number.isInteger(durationCount) ||
    durationCount < 1 ||
    durationCount > maxForUnit
  ) {
    throw new BookingValidationError(
      `Duration count for ${durationUnit.toLowerCase()} bookings must be a whole number between 1 and ${maxForUnit}.`,
      'INVALID_DURATION_COUNT'
    );
  }

  const driverId = parseOptionalPositiveId(payload.driverId, 'Driver ID');
  const vehicleId = parseOptionalPositiveId(payload.vehicleId, 'Vehicle ID');

  if (!driverId && !vehicleId) {
    throw new BookingValidationError(
      'A verified driver or vehicle must be selected for booking.',
      'MISSING_BOOKING_RESOURCE'
    );
  }

  if (rentalOption === 'DRIVER_ONLY') {
    if (!driverId) {
      throw new BookingValidationError(
        'Driver-only bookings require a selected driver.',
        'MISSING_DRIVER'
      );
    }
    if (vehicleId) {
      throw new BookingValidationError(
        'Driver-only bookings cannot include a rental vehicle.',
        'INCOMPATIBLE_RENTAL_OPTION'
      );
    }
  } else if (rentalOption === 'SELF_DRIVE') {
    if (!vehicleId) {
      throw new BookingValidationError(
        'Self-drive bookings require a selected vehicle.',
        'MISSING_VEHICLE'
      );
    }
    if (driverId) {
      throw new BookingValidationError(
        'Self-drive bookings cannot include an assigned driver.',
        'INCOMPATIBLE_RENTAL_OPTION'
      );
    }
  } else if (rentalOption === 'CHAUFFEUR') {
    if (!vehicleId) {
      throw new BookingValidationError(
        'Chauffeur car bookings require a selected vehicle.',
        'MISSING_VEHICLE'
      );
    }
  }

  if (serviceType === 'CAR_RENTAL' && rentalOption === 'DRIVER_ONLY') {
    throw new BookingValidationError(
      'Car rental bookings require a selected vehicle.',
      'INCOMPATIBLE_RENTAL_OPTION'
    );
  }
  if (serviceType === 'DRIVER_HIRE' && rentalOption === 'SELF_DRIVE') {
    throw new BookingValidationError(
      'Driver hire bookings cannot use self-drive mode.',
      'INCOMPATIBLE_RENTAL_OPTION'
    );
  }
  if (serviceType === 'CHAUFFEUR_CAR' && rentalOption === 'SELF_DRIVE') {
    throw new BookingValidationError(
      'Chauffeur-driven car bookings cannot use self-drive mode.',
      'INCOMPATIBLE_RENTAL_OPTION'
    );
  }

  if (vehicleId && durationUnit === 'HOURLY') {
    throw new BookingValidationError(
      'Vehicle rentals require DAILY, WEEKLY, or MONTHLY duration.',
      'INVALID_VEHICLE_DURATION'
    );
  }

  const rawStart = String(payload.startDateIso || '').trim();
  if (!rawStart) {
    throw new BookingValidationError(
      'Booking start date is required.',
      'MISSING_START_DATE'
    );
  }
  const startDate = parseStrictIsoDate(
    rawStart,
    'Booking start date',
    'INVALID_START_DATE'
  );

  const minAllowedStartMs = now.getTime() - START_DATE_PAST_GRACE_MS;
  if (startDate.getTime() < minAllowedStartMs) {
    throw new BookingValidationError(
      'Booking start date cannot be in the past.',
      'PAST_START_DATE'
    );
  }

  const maxAllowedStartMs =
    now.getTime() + MAX_BOOKING_LEAD_DAYS * 24 * 60 * 60 * 1000;
  if (startDate.getTime() > maxAllowedStartMs) {
    throw new BookingValidationError(
      `Bookings can only be scheduled up to ${MAX_BOOKING_LEAD_DAYS} days in advance.`,
      'FUTURE_HORIZON_EXCEEDED'
    );
  }

  const endDate = computeEndDate(
    startDate,
    durationUnit as DurationUnit,
    durationCount
  );
  const maxAllowedEndMs =
    now.getTime() + (MAX_BOOKING_LEAD_DAYS + 366) * 24 * 60 * 60 * 1000;
  if (
    Number.isNaN(endDate.getTime()) ||
    endDate.getTime() <= startDate.getTime() ||
    endDate.getTime() > maxAllowedEndMs
  ) {
    throw new BookingValidationError(
      'Booking end date must be after start date and within allowed scheduling bounds.',
      'INVALID_DATE_RANGE'
    );
  }

  const pickupLocation = String(payload.pickupLocation || '').trim();
  if (pickupLocation.length < 2 || pickupLocation.length > 300) {
    throw new BookingValidationError(
      'Pickup location must be between 2 and 300 characters.',
      'INVALID_PICKUP_LOCATION'
    );
  }

  const destination = payload.destination?.trim() || null;
  if (destination && destination.length > 300) {
    throw new BookingValidationError(
      'Destination must be 300 characters or fewer.',
      'INVALID_DESTINATION'
    );
  }

  const customerName = String(payload.customerName || '').trim();
  if (customerName.length < 2 || customerName.length > 120) {
    throw new BookingValidationError(
      'Customer name is required.',
      'INVALID_CUSTOMER_NAME'
    );
  }

  const customerPhone = String(payload.customerPhone || '').trim();
  if (customerPhone.length < 6 || customerPhone.length > 40) {
    throw new BookingValidationError(
      'Valid customer phone number is required.',
      'INVALID_CUSTOMER_PHONE'
    );
  }

  const customerEmail = String(payload.customerEmail || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
    throw new BookingValidationError(
      'Valid customer email address is required.',
      'INVALID_CUSTOMER_EMAIL'
    );
  }

  const notes = payload.notes?.trim() || null;
  if (notes && notes.length > 2000) {
    throw new BookingValidationError(
      'Booking notes must be 2000 characters or fewer.',
      'INVALID_NOTES'
    );
  }

  return {
    customerId: payload.customerId,
    driverId,
    vehicleId,
    serviceType: serviceType as ServiceType,
    rentalOption: rentalOption as RentalOption,
    durationUnit: durationUnit as DurationUnit,
    durationCount,
    startDate,
    endDate,
    pickupLocation,
    destination,
    customerName,
    customerPhone,
    customerEmail,
    notes,
  };
}

export function validateAvailabilityBlockDates(
  startDateInput: unknown,
  endDateInput: unknown,
  now: Date = new Date()
): { startDate: Date; endDate: Date } {
  const startRaw = String(startDateInput ?? '').trim();
  const endRaw = String(endDateInput ?? '').trim();
  if (!startRaw || !endRaw) {
    throw new BookingValidationError(
      'Start and end dates are required.',
      'INVALID_AVAILABILITY_DATES'
    );
  }

  const startDate = parseStrictIsoDate(
    startRaw,
    'Availability start date',
    'INVALID_AVAILABILITY_DATES'
  );
  const endDate = parseStrictIsoDate(
    endRaw,
    'Availability end date',
    'INVALID_AVAILABILITY_DATES'
  );

  if (endDate.getTime() <= startDate.getTime()) {
    throw new BookingValidationError(
      'Availability end date must be after start date.',
      'INVALID_DATE_RANGE'
    );
  }

  if (endDate.getTime() <= now.getTime()) {
    throw new BookingValidationError(
      'Cannot create an availability block that has already ended.',
      'PAST_AVAILABILITY_BLOCK'
    );
  }

  const utcStartOfToday = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate()
  );
  if (startDate.getTime() < utcStartOfToday - 12 * 60 * 60 * 1000) {
    throw new BookingValidationError(
      'Availability block start date cannot be in the past.',
      'PAST_AVAILABILITY_BLOCK'
    );
  }

  const maxSpanMs = MAX_BOOKING_LEAD_DAYS * 24 * 60 * 60 * 1000;
  if (endDate.getTime() - startDate.getTime() > maxSpanMs) {
    throw new BookingValidationError(
      `Availability blocks cannot exceed ${MAX_BOOKING_LEAD_DAYS} days.`,
      'AVAILABILITY_SPAN_EXCEEDED'
    );
  }

  if (startDate.getTime() > now.getTime() + maxSpanMs) {
    throw new BookingValidationError(
      `Availability blocks cannot start more than ${MAX_BOOKING_LEAD_DAYS} days in advance.`,
      'FUTURE_HORIZON_EXCEEDED'
    );
  }

  return { startDate, endDate };
}

function extractPgErrorDetails(err: unknown): {
  code?: string;
  constraint?: string;
} {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const obj = current as {
      code?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };
    if (typeof obj.code === 'string' && obj.code.length > 0) {
      return {
        code: obj.code,
        constraint: typeof obj.constraint === 'string' ? obj.constraint : undefined,
      };
    }
    current = obj.cause;
  }
  return {};
}

export function mapPostgresBookingError(err: unknown): BookingServiceError | null {
  if (err instanceof BookingServiceError) return err;
  const { code, constraint } = extractPgErrorDetails(err);
  if (!code) return null;

  if (code === '23P01') {
    if (constraint === 'excl_bookings_no_driver_overlap') {
      return new BookingConflictError(
        'Selected driver already has an overlapping booking during this window.',
        'DRIVER_UNAVAILABLE'
      );
    }
    if (constraint === 'excl_bookings_no_vehicle_overlap') {
      return new BookingConflictError(
        'Selected vehicle is already reserved during this period.',
        'VEHICLE_UNAVAILABLE'
      );
    }
    return new BookingConflictError(
      'Selected driver or vehicle is already booked during this window.',
      'BOOKING_CONFLICT'
    );
  }

  if (code === '40001' || code === '40P01') {
    return new BookingConflictError(
      'Concurrent booking conflict detected. Please retry your request.',
      'CONCURRENCY_CONFLICT'
    );
  }

  if (code === '23514') {
    return new BookingValidationError(
      'Booking dates or parameters violate scheduling integrity rules.',
      'CHECK_VIOLATION'
    );
  }

  if (code === '23503') {
    return new BookingValidationError(
      'Referenced customer, driver, or vehicle could not be found.',
      'FOREIGN_KEY_VIOLATION'
    );
  }

  if (code === '23505') {
    return new BookingConflictError(
      'Duplicate booking reference conflict. Please retry.',
      'DUPLICATE_BOOKING_CODE'
    );
  }

  return null;
}

export async function createNotification(
  params: {
    userId: number;
    type?: 'BOOKING' | 'PAYMENT' | 'VERIFICATION' | 'GENERAL';
    title: string;
    message: string;
    linkUrl?: string | null;
  },
  txDb: typeof db = db
) {
  const type = params.type || 'GENERAL';
  const [recipient] = await txDb
    .select({ notificationPrefs: users.notificationPrefs })
    .from(users)
    .where(eq(users.id, params.userId))
    .limit(1);

  if (!recipient) return;

  const prefs = recipient.notificationPrefs;
  if (type === 'BOOKING' && prefs && prefs.bookingAlerts === false) return;
  if (type === 'PAYMENT' && prefs && prefs.paymentAlerts === false) return;

  await txDb.insert(notifications).values({
    userId: params.userId,
    type,
    title: params.title,
    message: params.message,
    linkUrl: params.linkUrl ?? null,
  });
}

export async function checkAvailabilityConflicts(
  params: {
    driverId?: number | null;
    vehicleId?: number | null;
    startDate: Date;
    endDate: Date;
    excludeBookingId?: number;
    lockRows?: boolean;
  },
  txDb: typeof db = db
): Promise<string | null> {
  const { driverId, vehicleId, startDate, endDate, excludeBookingId, lockRows } =
    params;

  if (driverId) {
    const bookingConditions = [
      eq(bookings.driverId, driverId),
      inArray(bookings.status, [...ACTIVE_BOOKING_STATUSES]),
      lt(bookings.startDate, endDate),
      gt(bookings.endDate, startDate),
    ];
    if (excludeBookingId) {
      bookingConditions.push(ne(bookings.id, excludeBookingId));
    }

    const baseDriverQuery = txDb
      .select({ id: bookings.id })
      .from(bookings)
      .where(and(...bookingConditions));
    const overlappingDriverBookings = lockRows
      ? await baseDriverQuery.for('update').limit(1)
      : await baseDriverQuery.limit(1);

    if (overlappingDriverBookings.length > 0) {
      return 'Selected driver already has an overlapping booking during this window.';
    }

    const baseDriverBlockQuery = txDb
      .select({ id: availabilityBlocks.id })
      .from(availabilityBlocks)
      .where(
        and(
          eq(availabilityBlocks.targetType, 'DRIVER'),
          eq(availabilityBlocks.targetId, driverId),
          lt(availabilityBlocks.startDate, endDate),
          gt(availabilityBlocks.endDate, startDate)
        )
      );
    const blockedDriverDates = lockRows
      ? await baseDriverBlockQuery.for('update').limit(1)
      : await baseDriverBlockQuery.limit(1);

    if (blockedDriverDates.length > 0) {
      return 'Selected driver has marked these dates as unavailable.';
    }
  }

  if (vehicleId) {
    const vehicleBookingConditions = [
      eq(bookings.vehicleId, vehicleId),
      inArray(bookings.status, [...ACTIVE_BOOKING_STATUSES]),
      lt(bookings.startDate, endDate),
      gt(bookings.endDate, startDate),
    ];
    if (excludeBookingId) {
      vehicleBookingConditions.push(ne(bookings.id, excludeBookingId));
    }

    const baseVehicleQuery = txDb
      .select({ id: bookings.id })
      .from(bookings)
      .where(and(...vehicleBookingConditions));
    const overlappingVehicleBookings = lockRows
      ? await baseVehicleQuery.for('update').limit(1)
      : await baseVehicleQuery.limit(1);

    if (overlappingVehicleBookings.length > 0) {
      return 'Selected vehicle is already reserved during this period.';
    }

    const baseVehicleBlockQuery = txDb
      .select({ id: availabilityBlocks.id })
      .from(availabilityBlocks)
      .where(
        and(
          eq(availabilityBlocks.targetType, 'VEHICLE'),
          eq(availabilityBlocks.targetId, vehicleId),
          lt(availabilityBlocks.startDate, endDate),
          gt(availabilityBlocks.endDate, startDate)
        )
      );
    const blockedVehicleDates = lockRows
      ? await baseVehicleBlockQuery.for('update').limit(1)
      : await baseVehicleBlockQuery.limit(1);

    if (blockedVehicleDates.length > 0) {
      return 'Selected vehicle is blocked for maintenance or owner use on those dates.';
    }
  }

  return null;
}

export interface LockedDriverRecord {
  id: number;
  userId: number;
  fullName: string;
  verificationStatus: string;
  availabilityStatus: string;
}

export interface LockedVehicleRecord {
  id: number;
  ownerId: number;
  make: string;
  model: string;
  year: number;
  approvalStatus: string;
  availabilityStatus: string;
  allowsSelfDrive: boolean;
  allowsChauffeur: boolean;
}

export interface LockedOwnerRecord {
  id: number;
  userId: number;
  verificationStatus: string;
}

export type BookingRecord = typeof bookings.$inferSelect;

export interface BookingTxContext {
  lockDriverForUpdate(driverId: number): Promise<LockedDriverRecord | null>;
  lockVehicleForUpdate(vehicleId: number): Promise<{
    vehicle: LockedVehicleRecord;
    owner: LockedOwnerRecord | null;
  } | null>;
  findConflict(params: {
    driverId: number | null;
    vehicleId: number | null;
    startDate: Date;
    endDate: Date;
  }): Promise<string | null>;
  computeQuote(input: ValidatedBookingInput): Promise<PricingQuoteResult>;
  insertBooking(params: {
    bookingCode: string;
    input: ValidatedBookingInput;
    quote: PricingQuoteResult;
    driverRow: LockedDriverRecord | null;
    vehicleRow: LockedVehicleRecord | null;
    ownerRow: LockedOwnerRecord | null;
  }): Promise<BookingRecord>;
}

export interface BookingRepository {
  runInTransaction<T>(fn: (tx: BookingTxContext) => Promise<T>): Promise<T>;
}

export class DrizzleBookingRepository implements BookingRepository {
  async runInTransaction<T>(fn: (tx: BookingTxContext) => Promise<T>): Promise<T> {
    try {
      return await db.transaction(async (rawTx) => {
        const txDb = rawTx as unknown as typeof db;
        const ctx: BookingTxContext = {
          async lockDriverForUpdate(driverId) {
            const rows = await rawTx
              .select()
              .from(driverProfiles)
              .where(eq(driverProfiles.id, driverId))
              .for('update')
              .limit(1);
            return rows[0] ?? null;
          },

          async lockVehicleForUpdate(vehicleId) {
            const rows = await rawTx
              .select()
              .from(vehicles)
              .where(eq(vehicles.id, vehicleId))
              .for('update')
              .limit(1);
            if (rows.length === 0) return null;
            const vehicle = rows[0];
            const ownerRows = await rawTx
              .select()
              .from(vehicleOwners)
              .where(eq(vehicleOwners.id, vehicle.ownerId))
              .limit(1);
            return {
              vehicle,
              owner: ownerRows[0] ?? null,
            };
          },

          async findConflict({ driverId, vehicleId, startDate, endDate }) {
            return checkAvailabilityConflicts(
              {
                driverId,
                vehicleId,
                startDate,
                endDate,
                lockRows: true,
              },
              txDb
            );
          },

          async computeQuote(input) {
            return calculateBookingPricing(
              {
                driverId: input.driverId,
                vehicleId: input.vehicleId,
                serviceType: input.serviceType,
                rentalOption: input.rentalOption,
                durationUnit: input.durationUnit,
                durationCount: input.durationCount,
              },
              txDb
            );
          },

          async insertBooking({
            bookingCode,
            input,
            quote,
            driverRow,
            vehicleRow,
            ownerRow,
          }) {
            const [created] = await rawTx
              .insert(bookings)
              .values({
                bookingCode,
                customerId: input.customerId,
                driverId: input.driverId,
                vehicleId: input.vehicleId,
                serviceType: input.serviceType,
                rentalOption: input.rentalOption,
                durationUnit: input.durationUnit,
                durationCount: input.durationCount,
                startDate: input.startDate,
                endDate: input.endDate,
                pickupLocation: input.pickupLocation,
                destination: input.destination,
                customerName: input.customerName,
                customerPhone: input.customerPhone,
                customerEmail: input.customerEmail,
                notes: input.notes,
                subtotalNgn: quote.subtotalNgn,
                platformFeeNgn: quote.platformFeeNgn,
                totalAmountNgn: quote.totalAmountNgn,
                status: 'AWAITING_PAYMENT',
                driverDecision: input.driverId ? 'PENDING' : null,
                ownerDecision: input.vehicleId ? 'PENDING' : null,
              })
              .returning();

            await rawTx.insert(bookingStatusLogs).values({
              bookingId: created.id,
              fromStatus: null,
              toStatus: 'AWAITING_PAYMENT',
              changedByUserId: input.customerId,
              note: 'Booking created and awaiting payment confirmation.',
            });

            await createNotification(
              {
                userId: input.customerId,
                type: 'BOOKING',
                title: `Booking Created (${bookingCode})`,
                message: `Your ${input.serviceType.toLowerCase().replace(/_/g, ' ')} request starting at ${input.pickupLocation} is awaiting payment.`,
                linkUrl: `/dashboard/bookings/${created.id}`,
              },
              txDb
            );

            if (driverRow) {
              await createNotification(
                {
                  userId: driverRow.userId,
                  type: 'BOOKING',
                  title: `New Booking Request (${bookingCode})`,
                  message: `${input.customerName} requested a ${input.durationCount} ${input.durationUnit.toLowerCase()} trip starting at ${input.pickupLocation}.`,
                  linkUrl: `/dashboard/bookings/${created.id}`,
                },
                txDb
              );
            }

            if (vehicleRow && ownerRow) {
              await createNotification(
                {
                  userId: ownerRow.userId,
                  type: 'BOOKING',
                  title: `New Vehicle Reservation (${bookingCode})`,
                  message: `${vehicleRow.year} ${vehicleRow.make} ${vehicleRow.model} reserved by ${input.customerName}.`,
                  linkUrl: `/dashboard/bookings/${created.id}`,
                },
                txDb
              );
            }

            return created;
          },
        };

        return await fn(ctx);
      });
    } catch (err) {
      const mapped = mapPostgresBookingError(err);
      if (mapped) throw mapped;
      throw err;
    }
  }
}

const defaultBookingRepository = new DrizzleBookingRepository();

export async function createTransactionalBooking(
  payload: CreateBookingPayload,
  options?: {
    repository?: BookingRepository;
    now?: Date;
  }
) {
  const input = validateBookingDatesAndInput(payload, options?.now ?? new Date());
  const repository = options?.repository ?? defaultBookingRepository;

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await repository.runInTransaction(async (tx) => {
        // Acquire pessimistic row locks in strict deterministic order
        // (driver_profiles -> vehicles) so concurrent bookings for the same
        // driver/vehicle serialize cleanly without deadlocks.
        let driverRow: LockedDriverRecord | null = null;
        if (input.driverId) {
          driverRow = await tx.lockDriverForUpdate(input.driverId);
          if (!driverRow) {
            throw new BookingValidationError(
              'Selected driver does not exist.',
              'DRIVER_NOT_FOUND'
            );
          }
          if (driverRow.verificationStatus !== 'VERIFIED') {
            throw new BookingValidationError(
              'Only verified drivers can be booked on ProDrivers.',
              'DRIVER_NOT_VERIFIED'
            );
          }
          if (driverRow.availabilityStatus === 'OFFLINE') {
            throw new BookingConflictError(
              'This driver is currently offline.',
              'DRIVER_OFFLINE'
            );
          }
        }

        let vehicleRow: LockedVehicleRecord | null = null;
        let ownerRow: LockedOwnerRecord | null = null;
        if (input.vehicleId) {
          const lockedVehicle = await tx.lockVehicleForUpdate(input.vehicleId);
          if (!lockedVehicle) {
            throw new BookingValidationError(
              'Selected vehicle does not exist.',
              'VEHICLE_NOT_FOUND'
            );
          }
          vehicleRow = lockedVehicle.vehicle;
          ownerRow = lockedVehicle.owner;

          if (!ownerRow || ownerRow.verificationStatus !== 'VERIFIED') {
            throw new BookingValidationError(
              'Only vehicles from verified fleet owners can be booked on ProDrivers.',
              'OWNER_NOT_VERIFIED'
            );
          }
          if (vehicleRow.approvalStatus !== 'APPROVED') {
            throw new BookingValidationError(
              'Only approved vehicles are available for booking.',
              'VEHICLE_NOT_APPROVED'
            );
          }
          if (vehicleRow.availabilityStatus === 'MAINTENANCE') {
            throw new BookingConflictError(
              'This vehicle is currently under maintenance.',
              'VEHICLE_MAINTENANCE'
            );
          }
          if (
            input.rentalOption === 'SELF_DRIVE' &&
            !vehicleRow.allowsSelfDrive
          ) {
            throw new BookingValidationError(
              'This vehicle is only available with a chauffeur.',
              'SELF_DRIVE_NOT_ALLOWED'
            );
          }
          if (
            input.rentalOption === 'CHAUFFEUR' &&
            !vehicleRow.allowsChauffeur
          ) {
            throw new BookingValidationError(
              'This vehicle is configured for self-drive only.',
              'CHAUFFEUR_NOT_ALLOWED'
            );
          }
        }

        const conflictMessage = await tx.findConflict({
          driverId: input.driverId,
          vehicleId: input.vehicleId,
          startDate: input.startDate,
          endDate: input.endDate,
        });

        if (conflictMessage) {
          const code = conflictMessage.toLowerCase().includes('vehicle')
            ? 'VEHICLE_UNAVAILABLE'
            : 'DRIVER_UNAVAILABLE';
          throw new BookingConflictError(conflictMessage, code);
        }

        const quote = await tx.computeQuote(input);
        const bookingCode = `PD-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

        const created = await tx.insertBooking({
          bookingCode,
          input,
          quote,
          driverRow,
          vehicleRow,
          ownerRow,
        });

        return { booking: created, quote };
      });
    } catch (err) {
      if (
        err instanceof BookingConflictError &&
        err.code === 'DUPLICATE_BOOKING_CODE' &&
        attempt < maxAttempts
      ) {
        continue;
      }
      throw err;
    }
  }

  throw new BookingConflictError(
    'Unable to reserve booking slot due to concurrent updates. Please retry.',
    'CONCURRENCY_CONFLICT'
  );
}

export async function createAvailabilityBlockTransactional(params: {
  targetType: 'DRIVER' | 'VEHICLE';
  actorUserId: number;
  vehicleId?: number;
  startDateInput: unknown;
  endDateInput: unknown;
  reason?: unknown;
  now?: Date;
}) {
  const { startDate: start, endDate: end } = validateAvailabilityBlockDates(
    params.startDateInput,
    params.endDateInput,
    params.now ?? new Date()
  );
  const defaultReason =
    params.targetType === 'DRIVER' ? 'Personal Unavailable' : 'Scheduled Maintenance';
  const cleanedReason =
    String(params.reason ?? defaultReason).trim().slice(0, 300) || defaultReason;

  try {
    return await db.transaction(async (tx) => {
      let targetId: number;

      if (params.targetType === 'DRIVER') {
        const [profile] = await tx
          .select()
          .from(driverProfiles)
          .where(eq(driverProfiles.userId, params.actorUserId))
          .for('update')
          .limit(1);

        if (!profile) {
          throw new BookingServiceError(
            404,
            'DRIVER_NOT_FOUND',
            'Driver profile not found.'
          );
        }
        targetId = profile.id;

        const conflictingBookings = await tx
          .select({ id: bookings.id })
          .from(bookings)
          .where(
            and(
              eq(bookings.driverId, targetId),
              inArray(bookings.status, [...ACTIVE_BOOKING_STATUSES]),
              lt(bookings.startDate, end),
              gt(bookings.endDate, start)
            )
          )
          .for('update')
          .limit(1);

        if (conflictingBookings.length > 0) {
          throw new BookingConflictError(
            'Cannot block dates that overlap an existing active booking.',
            'BOOKING_CONFLICT'
          );
        }
      } else {
        const parsedVehicleId = Number(params.vehicleId);
        if (!Number.isInteger(parsedVehicleId) || parsedVehicleId <= 0) {
          throw new BookingValidationError(
            'Valid vehicle ID is required.',
            'INVALID_RESOURCE_ID'
          );
        }

        const [owner] = await tx
          .select()
          .from(vehicleOwners)
          .where(eq(vehicleOwners.userId, params.actorUserId))
          .limit(1);

        const [vehicle] = await tx
          .select()
          .from(vehicles)
          .where(eq(vehicles.id, parsedVehicleId))
          .for('update')
          .limit(1);

        if (!vehicle || !owner || vehicle.ownerId !== owner.id) {
          throw new BookingServiceError(404, 'VEHICLE_NOT_FOUND', 'Vehicle not found.');
        }
        targetId = vehicle.id;

        const conflictingBookings = await tx
          .select({ id: bookings.id })
          .from(bookings)
          .where(
            and(
              eq(bookings.vehicleId, targetId),
              inArray(bookings.status, [...ACTIVE_BOOKING_STATUSES]),
              lt(bookings.startDate, end),
              gt(bookings.endDate, start)
            )
          )
          .for('update')
          .limit(1);

        if (conflictingBookings.length > 0) {
          throw new BookingConflictError(
            'Cannot block vehicle dates that overlap an existing active booking.',
            'BOOKING_CONFLICT'
          );
        }
      }

      const [created] = await tx
        .insert(availabilityBlocks)
        .values({
          targetType: params.targetType,
          targetId,
          startDate: start,
          endDate: end,
          reason: cleanedReason,
        })
        .returning();

      return created;
    });
  } catch (err) {
    const mapped = mapPostgresBookingError(err);
    if (mapped) throw mapped;
    throw err;
  }
}
