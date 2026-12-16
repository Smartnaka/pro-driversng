import type { Request } from 'express';
import {
  isSafeImageInput,
  type AuthUser,
  type NotificationPrefs,
} from '../auth.ts';
import {
  AUTH_ERROR_CODES,
  AuthAppError,
  isValidEmailFormat,
  normalizeEmailInput,
  validatePasswordStrength,
  type AuthFieldErrors,
} from '../auth-errors.ts';

export interface ValidatedProfileUpdateInput {
  fullName: string;
  email: string;
  phone: string | null;
  avatarUrl: string | null;
  defaultPickupLocation: string | null;
  onboardingCompleted: boolean;
  notificationPrefs: NotificationPrefs;
}

export function validatePartnerRoleBody(body: unknown): 'DRIVER' | 'VEHICLE_OWNER' {
  const rawRole =
    typeof (body as Record<string, unknown> | undefined)?.role === 'string'
      ? String((body as Record<string, unknown>).role).trim().toUpperCase()
      : '';

  if (rawRole === 'ADMIN') {
    throw new AuthAppError({
      code: AUTH_ERROR_CODES.FORBIDDEN,
      message: 'Administrator privileges cannot be self-assigned.',
      statusCode: 403,
    });
  }

  if (rawRole !== 'DRIVER' && rawRole !== 'VEHICLE_OWNER') {
    throw new AuthAppError({
      code: AUTH_ERROR_CODES.VALIDATION_ERROR,
      message: 'Select a valid partner role (DRIVER or VEHICLE_OWNER).',
      statusCode: 400,
      fieldErrors: { role: 'Partner role must be DRIVER or VEHICLE_OWNER.' },
    });
  }

  return rawRole;
}

export function validateProfileUpdateBody(
  body: unknown,
  authUser: AuthUser
): ValidatedProfileUpdateInput {
  const {
    fullName,
    phone,
    email,
    avatarUrl,
    defaultPickupLocation,
    onboardingCompleted,
    notificationPrefs,
  } = (body ?? {}) as Record<string, unknown>;

  let nextEmail = authUser.email;
  const fieldErrors: AuthFieldErrors = {};

  if (
    typeof fullName === 'string' &&
    fullName.trim().length > 0 &&
    fullName.trim().length < 2
  ) {
    fieldErrors.fullName = 'Full name must be at least 2 characters.';
  }

  if (
    typeof email === 'string' &&
    email.trim().toLowerCase() !== authUser.email
  ) {
    const candidate = normalizeEmailInput(email);
    if (!isValidEmailFormat(candidate)) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.INVALID_EMAIL,
        message: 'Enter a valid email address.',
        statusCode: 400,
        fieldErrors: { email: 'Enter a valid email address.' },
      });
    }
    nextEmail = candidate;
  }

  let nextAvatar = authUser.avatarUrl;
  if (avatarUrl === null || avatarUrl === '') {
    nextAvatar = null;
  } else if (avatarUrl !== undefined) {
    if (!isSafeImageInput(avatarUrl)) {
      fieldErrors.avatarUrl =
        'Avatar must be a valid HTTPS URL, preset asset, or PNG/JPEG/WEBP image under 650KB.';
    } else {
      nextAvatar = (avatarUrl as string).trim();
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    const firstMsg = Object.values(fieldErrors)[0];
    throw new AuthAppError({
      code: AUTH_ERROR_CODES.VALIDATION_ERROR,
      message: firstMsg,
      statusCode: 400,
      fieldErrors,
    });
  }

  const nextName =
    typeof fullName === 'string' && fullName.trim().length >= 2
      ? fullName.trim()
      : authUser.fullName;

  const rawPrefs =
    notificationPrefs && typeof notificationPrefs === 'object'
      ? (notificationPrefs as Record<string, unknown>)
      : null;

  const nextPrefs: NotificationPrefs = rawPrefs
    ? {
        bookingAlerts:
          typeof rawPrefs.bookingAlerts === 'boolean'
            ? rawPrefs.bookingAlerts
            : authUser.notificationPrefs.bookingAlerts,
        paymentAlerts:
          typeof rawPrefs.paymentAlerts === 'boolean'
            ? rawPrefs.paymentAlerts
            : authUser.notificationPrefs.paymentAlerts,
        marketingEmails:
          typeof rawPrefs.marketingEmails === 'boolean'
            ? rawPrefs.marketingEmails
            : authUser.notificationPrefs.marketingEmails,
      }
    : authUser.notificationPrefs;

  return {
    fullName: nextName,
    email: nextEmail,
    phone: typeof phone === 'string' ? phone.trim() : authUser.phone,
    avatarUrl: nextAvatar,
    defaultPickupLocation:
      typeof defaultPickupLocation === 'string'
        ? defaultPickupLocation.trim() || null
        : authUser.defaultPickupLocation,
    onboardingCompleted:
      typeof onboardingCompleted === 'boolean'
        ? onboardingCompleted
        : authUser.onboardingCompleted,
    notificationPrefs: nextPrefs,
  };
}

export function validateSetPasswordBody(body: unknown): {
  newPassword: string;
} {
  const { newPassword, confirmPassword } = (body ?? {}) as Record<
    string,
    unknown
  >;

  const pwStrength = validatePasswordStrength(newPassword);
  if (!pwStrength.valid) {
    throw new AuthAppError({
      code: AUTH_ERROR_CODES.WEAK_PASSWORD,
      message: pwStrength.message || 'Password requirements not met.',
      statusCode: 400,
      fieldErrors: {
        newPassword: pwStrength.message || 'Password requirements not met.',
      },
    });
  }

  if (
    typeof confirmPassword === 'string' &&
    newPassword !== confirmPassword
  ) {
    throw new AuthAppError({
      code: AUTH_ERROR_CODES.PASSWORD_MISMATCH,
      message: 'Passwords do not match.',
      statusCode: 400,
      fieldErrors: { confirmPassword: 'Passwords do not match.' },
    });
  }

  return {
    newPassword: newPassword as string,
  };
}

export function parseAdminBootstrapToken(req: Request): unknown {
  return req.body?.bootstrapToken ?? req.headers['x-admin-bootstrap-token'];
}
