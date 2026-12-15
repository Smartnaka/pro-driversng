import { isSafeImageInput } from '../auth.ts';
import { normalizeStoredDocumentDataUrl } from '../identity-docs.ts';
import { parsePositiveIntId } from '../utils/parsers.ts';

export const ALLOWED_DRIVER_DOC_TYPES = [
  'DRIVERS_LICENSE',
  'LASDRI_CERT',
  'NIN_ID',
  'BACKGROUND_CHECK',
] as const;

export const ALLOWED_DRIVER_AVAILABILITY_STATUSES = [
  'AVAILABLE',
  'BUSY',
  'OFFLINE',
] as const;

export const ALLOWED_DRIVER_DECISIONS = ['ACCEPTED', 'REJECTED'] as const;
export const ALLOWED_DRIVER_TRIP_STATUSES = [
  'IN_PROGRESS',
  'COMPLETED',
] as const;

export interface PublicDriverListFilters {
  q: string;
  location: string;
  availability: string;
  minExp: number;
  maxPrice: number;
  category: string;
}

export function parsePublicDriverFilters(
  query: Record<string, unknown>
): PublicDriverListFilters {
  return {
    q: String(query.q || '').trim(),
    location: String(query.location || '').trim(),
    availability: String(query.availability || '').trim(),
    minExp: Number(query.minExp || 0),
    maxPrice: Number(query.maxPrice || 0),
    category: String(query.category || '').trim(),
  };
}

export function parseDriverIdParam(
  rawId: unknown
): { ok: true; id: number } | { ok: false; status: 400; error: string } {
  const id = parsePositiveIntId(rawId);
  if (id === null) {
    return { ok: false, status: 400, error: 'Invalid driver ID.' };
  }
  return { ok: true, id };
}

export function parseDriverDocumentIdParam(
  rawId: unknown
): { ok: true; id: number } | { ok: false; status: 400; error: string } {
  const id = parsePositiveIntId(rawId);
  if (id === null) {
    return { ok: false, status: 400, error: 'Invalid document ID.' };
  }
  return { ok: true, id };
}

export function parseDriverAvailabilityBlockIdParam(
  rawId: unknown
): { ok: true; id: number } | { ok: false; status: 400; error: string } {
  const id = parsePositiveIntId(rawId);
  if (id === null) {
    return { ok: false, status: 400, error: 'Invalid availability block ID.' };
  }
  return { ok: true, id };
}

export interface UpdateDriverProfileInput {
  fullName?: unknown;
  phone?: unknown;
  photoUrl?: unknown;
  yearsExperience?: unknown;
  bio?: unknown;
  location?: unknown;
  serviceAreas?: unknown;
  categories?: unknown;
  languages?: unknown;
  hourlyRateNgn?: unknown;
  dailyRateNgn?: unknown;
  weeklyRateNgn?: unknown;
  monthlyRateNgn?: unknown;
  availabilityStatus?: unknown;
}

export function validateDriverProfileUpdateBody(body: unknown):
  | {
      ok: true;
      data: UpdateDriverProfileInput & { validatedPhotoUrl?: string };
    }
  | { ok: false; status: 400; error: string } {
  const payload = ((body ?? {}) as Record<string, unknown>) as UpdateDriverProfileInput;
  const { photoUrl } = payload;

  let validatedPhotoUrl: string | undefined;
  if (photoUrl !== undefined && photoUrl !== null && photoUrl !== '') {
    if (!isSafeImageInput(photoUrl)) {
      return {
        ok: false,
        status: 400,
        error:
          'Profile photo must be a valid HTTPS URL, preset asset, or PNG/JPEG/WEBP upload under 650KB.',
      };
    }
    validatedPhotoUrl = photoUrl.trim();
  }

  return {
    ok: true,
    data: {
      ...payload,
      validatedPhotoUrl,
    },
  };
}

export function validateUploadDriverDocumentBody(body: unknown):
  | {
      ok: true;
      data: {
        docType: string;
        documentNumber: string;
        fileUrl: string | null;
      };
    }
  | { ok: false; status: 400; error: string } {
  const { docType, documentNumber, fileUrl } = (body ?? {}) as Record<
    string,
    unknown
  >;

  if (
    !(ALLOWED_DRIVER_DOC_TYPES as readonly string[]).includes(
      String(docType)
    ) ||
    !documentNumber ||
    String(documentNumber).trim().length < 4
  ) {
    return {
      ok: false,
      status: 400,
      error: 'Valid document type and document number are required.',
    };
  }

  let safeFileUrl: string | null = null;
  if (fileUrl !== undefined && fileUrl !== null && fileUrl !== '') {
    safeFileUrl = normalizeStoredDocumentDataUrl(fileUrl);
    if (!safeFileUrl) {
      return {
        ok: false,
        status: 400,
        error:
          'Document scan must be a verified PNG, JPEG, WEBP, or PDF upload under 650KB.',
      };
    }
  }

  return {
    ok: true,
    data: {
      docType: String(docType),
      documentNumber: String(documentNumber).trim(),
      fileUrl: safeFileUrl,
    },
  };
}

export function validateDriverAvailabilityBody(body: unknown): {
  startDate: unknown;
  endDate: unknown;
  reason: unknown;
} {
  const { startDate, endDate, reason = 'Personal Unavailable' } = (body ??
    {}) as Record<string, unknown>;
  return { startDate, endDate, reason };
}

export function validateDriverBookingDecisionRequest(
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
  if (!(ALLOWED_DRIVER_DECISIONS as readonly string[]).includes(decision)) {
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

export function validateDriverTripStatusRequest(
  rawBookingId: unknown,
  body: unknown
):
  | { ok: true; bookingId: number; nextStatus: 'IN_PROGRESS' | 'COMPLETED' }
  | { ok: false; status: 400; error: string } {
  const bookingId = parsePositiveIntId(rawBookingId);
  if (bookingId === null) {
    return { ok: false, status: 400, error: 'Invalid booking ID.' };
  }

  const nextStatus = String(
    ((body ?? {}) as Record<string, unknown>).status || ''
  ).toUpperCase();
  if (!(ALLOWED_DRIVER_TRIP_STATUSES as readonly string[]).includes(nextStatus)) {
    return {
      ok: false,
      status: 400,
      error: 'Driver can transition trips to IN_PROGRESS or COMPLETED.',
    };
  }

  return {
    ok: true,
    bookingId,
    nextStatus: nextStatus as 'IN_PROGRESS' | 'COMPLETED',
  };
}
