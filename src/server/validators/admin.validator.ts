import { DISPUTE_STATUSES, isValidBookingStatus } from '../bookings.ts';
import { parsePositiveIntId } from '../utils/parsers.ts';

export const ALLOWED_ADMIN_VERIFICATION_STATUSES = [
  'VERIFIED',
  'REJECTED',
  'PENDING',
] as const;

export type AdminVerificationStatus =
  (typeof ALLOWED_ADMIN_VERIFICATION_STATUSES)[number];

export const ALLOWED_VEHICLE_APPROVAL_STATUSES = [
  'APPROVED',
  'REJECTED',
  'PENDING',
] as const;

export type VehicleApprovalStatus =
  (typeof ALLOWED_VEHICLE_APPROVAL_STATUSES)[number];

export const ALLOWED_USER_ROLES = [
  'CUSTOMER',
  'DRIVER',
  'VEHICLE_OWNER',
  'ADMIN',
] as const;

export type AdminManagedUserRole = (typeof ALLOWED_USER_ROLES)[number];

export type ValidatorResult<T> =
  | ({ ok: true } & T)
  | { ok: false; status: 400; error: string; code?: string };

export function validateAdminVerifyEntityRequest(
  rawId: unknown,
  body: unknown,
  entityLabel: string
): ValidatorResult<{ id: number; status: AdminVerificationStatus }> {
  const id = parsePositiveIntId(rawId);
  if (id === null) {
    return { ok: false, status: 400, error: `Invalid ${entityLabel} ID.` };
  }

  const normalized = String(
    ((body ?? {}) as Record<string, unknown>).status || ''
  ).toUpperCase();

  if (
    !(ALLOWED_ADMIN_VERIFICATION_STATUSES as readonly string[]).includes(
      normalized
    )
  ) {
    return { ok: false, status: 400, error: 'Invalid verification status.' };
  }

  return {
    ok: true,
    id,
    status: normalized as AdminVerificationStatus,
  };
}

export function validateAdminApproveVehicleRequest(
  rawId: unknown,
  body: unknown
): ValidatorResult<{ id: number; status: VehicleApprovalStatus }> {
  const id = parsePositiveIntId(rawId);
  if (id === null) {
    return { ok: false, status: 400, error: 'Invalid vehicle ID.' };
  }

  const normalized = String(
    ((body ?? {}) as Record<string, unknown>).status || ''
  ).toUpperCase();

  if (
    !(ALLOWED_VEHICLE_APPROVAL_STATUSES as readonly string[]).includes(
      normalized
    )
  ) {
    return { ok: false, status: 400, error: 'Invalid approval status.' };
  }

  return {
    ok: true,
    id,
    status: normalized as VehicleApprovalStatus,
  };
}

export function validateAdminUpdateBookingRequest(
  rawId: unknown,
  body: unknown
): ValidatorResult<{
  bookingId: number;
  normalizedStatus?: string;
  normalizedDispute?: string;
  note?: string;
}> {
  const bookingId = parsePositiveIntId(rawId);
  if (bookingId === null) {
    return { ok: false, status: 400, error: 'Invalid booking ID.' };
  }

  const { status, disputeStatus, note } = (body ?? {}) as Record<
    string,
    unknown
  >;

  const normalizedStatus =
    status !== undefined && status !== null && String(status).trim() !== ''
      ? String(status).trim().toUpperCase()
      : undefined;
  if (normalizedStatus !== undefined && !isValidBookingStatus(normalizedStatus)) {
    return {
      ok: false,
      status: 400,
      error: `Invalid booking status "${status}".`,
      code: 'INVALID_BOOKING_STATUS',
    };
  }

  const normalizedDispute =
    disputeStatus !== undefined &&
    disputeStatus !== null &&
    String(disputeStatus).trim() !== ''
      ? String(disputeStatus).trim().toUpperCase()
      : undefined;
  if (
    normalizedDispute !== undefined &&
    !(DISPUTE_STATUSES as readonly string[]).includes(normalizedDispute)
  ) {
    return {
      ok: false,
      status: 400,
      error: `Invalid dispute status "${disputeStatus}".`,
      code: 'INVALID_DISPUTE_STATUS',
    };
  }

  return {
    ok: true,
    bookingId,
    normalizedStatus,
    normalizedDispute,
    note: typeof note === 'string' && note.trim() ? note.trim() : undefined,
  };
}

export function validateAdminRefundBookingRequest(
  rawId: unknown,
  body: unknown
): ValidatorResult<{
  bookingId: number;
  reason: string;
  resolveDispute: boolean;
}> {
  const bookingId = parsePositiveIntId(rawId);
  if (bookingId === null) {
    return { ok: false, status: 400, error: 'Invalid booking ID.' };
  }

  const { reason, resolveDispute } = (body ?? {}) as Record<string, unknown>;

  return {
    ok: true,
    bookingId,
    reason:
      typeof reason === 'string' && reason.trim()
        ? reason.trim()
        : 'Admin refund',
    resolveDispute: Boolean(resolveDispute),
  };
}

export function validateAdminUpdateUserRequest(
  rawId: unknown,
  body: unknown
): ValidatorResult<{
  userId: number;
  isActive?: boolean;
  role?: AdminManagedUserRole;
}> {
  const userId = parsePositiveIntId(rawId);
  if (userId === null) {
    return { ok: false, status: 400, error: 'Invalid user ID.' };
  }

  const { isActive, role } = (body ?? {}) as Record<string, unknown>;

  return {
    ok: true,
    userId,
    isActive: typeof isActive === 'boolean' ? isActive : undefined,
    role:
      typeof role === 'string' &&
      (ALLOWED_USER_ROLES as readonly string[]).includes(role)
        ? (role as AdminManagedUserRole)
        : undefined,
  };
}

export function validateDeactivateBootstrapBody(body: unknown): {
  reason?: string;
} {
  const { reason } = (body ?? {}) as Record<string, unknown>;
  return {
    reason: typeof reason === 'string' ? reason : undefined,
  };
}

export function validateCommissionRateBody(
  body: unknown
): ValidatorResult<{ commissionRatePct: number }> {
  const rawRate = ((body ?? {}) as Record<string, unknown>).commissionRatePct;
  const rate = Number(rawRate);
  if (
    rawRate === undefined ||
    rawRate === null ||
    String(rawRate).trim() === '' ||
    !Number.isFinite(rate) ||
    rate < 0 ||
    rate > 40
  ) {
    return {
      ok: false,
      status: 400,
      error: 'Commission rate must be between 0% and 40%.',
    };
  }

  return {
    ok: true,
    commissionRatePct: rate,
  };
}
