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
  type AuthErrorCode,
  type AuthFieldErrors,
} from '../auth-errors.ts';

export interface ValidatedRegisterInput {
  email: string;
  password: string;
  fullName: string;
  phone: string | null;
  role: 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER';
  location: string;
  companyName?: string;
  yearsExperience: number;
}

export interface ValidatedProfileUpdateInput {
  fullName: string;
  email: string;
  phone: string | null;
  avatarUrl: string | null;
  defaultPickupLocation: string | null;
  onboardingCompleted: boolean;
  notificationPrefs: NotificationPrefs;
}

export function validateRegisterBody(body: unknown): ValidatedRegisterInput {
  const {
    email,
    password,
    confirmPassword,
    fullName,
    phone,
    role = 'CUSTOMER',
    location = 'Victoria Island, Lagos',
    companyName,
    yearsExperience = 5,
  } = (body ?? {}) as Record<string, unknown>;

  const normalizedEmail = normalizeEmailInput(email);
  const trimmedName = typeof fullName === 'string' ? fullName.trim() : '';
  const trimmedPhone = typeof phone === 'string' ? phone.trim() : '';
  const rawPassword = typeof password === 'string' ? password : '';
  const fieldErrors: AuthFieldErrors = {};

  if (trimmedName.length < 2) {
    fieldErrors.fullName = 'Enter your full name (at least 2 characters).';
  }
  if (!isValidEmailFormat(normalizedEmail)) {
    fieldErrors.email = 'Enter a valid email address.';
  }
  if (trimmedPhone && trimmedPhone.replace(/\D/g, '').length < 7) {
    fieldErrors.phone = 'Enter a valid contact phone number.';
  }
  const pwStrength = validatePasswordStrength(rawPassword);
  if (!pwStrength.valid) {
    fieldErrors.password =
      pwStrength.message || 'Password requirements not met.';
  }
  if (
    typeof confirmPassword === 'string' &&
    rawPassword !== confirmPassword
  ) {
    fieldErrors.confirmPassword = 'Passwords do not match.';
  }

  if (Object.keys(fieldErrors).length > 0) {
    let code: AuthErrorCode = AUTH_ERROR_CODES.VALIDATION_ERROR;
    let message = 'Please review the highlighted fields and try again.';
    const keys = Object.keys(fieldErrors);
    if (keys.length === 1) {
      if (fieldErrors.email) {
        code = AUTH_ERROR_CODES.INVALID_EMAIL;
        message = fieldErrors.email;
      } else if (fieldErrors.password) {
        code = AUTH_ERROR_CODES.WEAK_PASSWORD;
        message = fieldErrors.password;
      } else if (fieldErrors.confirmPassword) {
        code = AUTH_ERROR_CODES.PASSWORD_MISMATCH;
        message = fieldErrors.confirmPassword;
      } else {
        message = fieldErrors[keys[0]];
      }
    }
    throw new AuthAppError({
      code,
      message,
      statusCode: 400,
      fieldErrors,
    });
  }

  if (typeof role === 'string' && role.trim().toUpperCase() === 'ADMIN') {
    throw new AuthAppError({
      code: AUTH_ERROR_CODES.FORBIDDEN,
      message:
        'Administrator accounts cannot be created via public registration.',
      statusCode: 403,
    });
  }

  const allowedRoles = ['CUSTOMER', 'DRIVER', 'VEHICLE_OWNER'] as const;
  const targetRole = allowedRoles.includes(
    role as (typeof allowedRoles)[number]
  )
    ? (role as 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER')
    : 'CUSTOMER';

  return {
    email: normalizedEmail,
    password: rawPassword,
    fullName: trimmedName,
    phone: trimmedPhone || null,
    role: targetRole,
    location: typeof location === 'string' ? location : 'Victoria Island, Lagos',
    companyName: typeof companyName === 'string' ? companyName : undefined,
    yearsExperience: Number(yearsExperience) || 5,
  };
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

export function validateChangePasswordBody(body: unknown): {
  currentPassword: unknown;
  newPassword: string;
} {
  const { currentPassword, newPassword, confirmPassword } = (body ??
    {}) as Record<string, unknown>;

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
    currentPassword,
    newPassword: newPassword as string,
  };
}

export function parseAdminBootstrapToken(req: Request): unknown {
  return req.body?.bootstrapToken ?? req.headers['x-admin-bootstrap-token'];
}
