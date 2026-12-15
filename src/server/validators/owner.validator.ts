import { parsePositiveIntId } from '../utils/parsers.ts';

export const ALLOWED_OWNER_DECISIONS = ['ACCEPTED', 'REJECTED'] as const;

export function validateOwnerProfileUpdateBody(body: unknown): {
  companyName?: unknown;
  location?: unknown;
  contactPhone?: unknown;
} {
  const { companyName, location, contactPhone } = (body ?? {}) as Record<
    string,
    unknown
  >;
  return { companyName, location, contactPhone };
}

export function validateOwnerAvailabilityBody(body: unknown): {
  vehicleId: number;
  startDate: unknown;
  endDate: unknown;
  reason: unknown;
} {
  const {
    vehicleId,
    startDate,
    endDate,
    reason = 'Scheduled Maintenance',
  } = (body ?? {}) as Record<string, unknown>;

  return {
    vehicleId: Number(vehicleId),
    startDate,
    endDate,
    reason,
  };
}

export function validateOwnerBookingDecisionRequest(
  rawBookingId: unknown,
  body: unknown
):
  | { ok: true; bookingId: number; decision: 'ACCEPTED' | 'REJECTED' }
  | { ok: false; status: 400; error: string } {
  const bookingId = parsePositiveIntId(rawBookingId);
  if (bookingId === null) {
    return { ok: false, status: 400, error: 'Invalid booking ID.' };
  }

  const decision = String(
    ((body ?? {}) as Record<string, unknown>).decision || ''
  ).toUpperCase();
  if (!(ALLOWED_OWNER_DECISIONS as readonly string[]).includes(decision)) {
    return {
      ok: false,
      status: 400,
      error: 'Decision must be ACCEPTED or REJECTED.',
    };
  }

  return {
    ok: true,
    bookingId,
    decision: decision as 'ACCEPTED' | 'REJECTED',
  };
}
