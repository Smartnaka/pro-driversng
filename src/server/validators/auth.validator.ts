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
  notificationPrefs: NotificationPrefs;
}

export interface OnboardingValidationInput {
  user: Pick<AuthUser, 'role' | 'fullName' | 'phone' | 'defaultPickupLocation'>;
  driverProfile: {
    location: string;
    yearsExperience: number;
    bio: string;
    categories: string[];
    languages: string[];
    hourlyRateNgn: number;
    dailyRateNgn: number;
    weeklyRateNgn: number;
    monthlyRateNgn: number;
  } | null;
  vehicleOwner: {
    companyName: string;
    location: string;
  } | null;
  driverDocsCount: number;
  ownerVehiclesCount: number;
}

const DEFAULT_DRIVER_BIOS = new Set([
  'newly registered professional driver on prodrivers. update your biography and upload verification documents to start receiving confirmed bookings.',
  'professional driver onboarded via prodriversng.',
]);

const PROTECTED_PROFILE_FIELDS = [
  'isActive',
  'is_active',
  'isDemo',
  'is_demo',
  'emailVerified',
  'email_verified',
] as const;

function hasDefinedOwnField(
  obj: Record<string, unknown>,
  key: string
): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

export function hasValidOnboardingPhone(phone: unknown): boolean {
  if (typeof phone !== 'string') return false;
  const trimmed = phone.trim();
  if (!trimmed) return false;
  const digits = trimmed.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15;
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
  if (
    body !== undefined &&
    body !== null &&
    (typeof body !== 'object' || Array.isArray(body))
  ) {
    throw new AuthAppError({
      code: AUTH_ERROR_CODES.VALIDATION_ERROR,
      message: 'Profile update payload must be a JSON object.',
      statusCode: 400,
    });
  }

  const rawBody = (body ?? {}) as Record<string, unknown>;

  if (hasDefinedOwnField(rawBody, 'role')) {
    throw new AuthAppError({
      code: AUTH_ERROR_CODES.FORBIDDEN,
      message: 'Account role cannot be updated through profile settings.',
      statusCode: 403,
    });
  }

  if (
    hasDefinedOwnField(rawBody, 'onboardingCompleted') ||
    hasDefinedOwnField(rawBody, 'onboarding_completed')
  ) {
    throw new AuthAppError({
      code: AUTH_ERROR_CODES.FORBIDDEN,
      message:
        'Onboarding status cannot be changed through profile updates. Complete onboarding using the dedicated flow.',
      statusCode: 403,
    });
  }

  for (const field of PROTECTED_PROFILE_FIELDS) {
    if (hasDefinedOwnField(rawBody, field)) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message: 'Protected account fields cannot be updated through profile settings.',
        statusCode: 403,
      });
    }
  }

  const {
    fullName,
    phone,
    email,
    avatarUrl,
    defaultPickupLocation,
    notificationPrefs,
  } = rawBody;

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
    notificationPrefs: nextPrefs,
  };
}

export function validateOnboardingRequirements(
  input: OnboardingValidationInput
): void {
  const { user, driverProfile, vehicleOwner, driverDocsCount, ownerVehiclesCount } =
    input;

  if (user.role === 'ADMIN') {
    return;
  }

  if (
    user.role !== 'CUSTOMER' &&
    user.role !== 'DRIVER' &&
    user.role !== 'VEHICLE_OWNER'
  ) {
    throw new AuthAppError({
      code: AUTH_ERROR_CODES.FORBIDDEN,
      message: 'Unsupported account role for onboarding completion.',
      statusCode: 403,
    });
  }

  const fieldErrors: AuthFieldErrors = {};

  if (typeof user.fullName !== 'string' || user.fullName.trim().length < 2) {
    fieldErrors.fullName =
      'Enter your full name (at least 2 characters) before completing onboarding.';
  }

  if (!hasValidOnboardingPhone(user.phone)) {
    fieldErrors.phone =
      'Enter a valid phone number before completing onboarding.';
  }

  if (user.role === 'CUSTOMER') {
    if (
      typeof user.defaultPickupLocation !== 'string' ||
      user.defaultPickupLocation.trim().length < 2
    ) {
      fieldErrors.defaultPickupLocation =
        'Select your default pickup location before completing onboarding.';
    }
  } else if (user.role === 'DRIVER') {
    if (!driverProfile) {
      fieldErrors.driverProfile =
        'Save your driver profile details before completing onboarding.';
    } else {
      if (!driverProfile.location || driverProfile.location.trim().length < 2) {
        fieldErrors.location =
          'Select your primary driving base (Step 1) before completing onboarding.';
      }
      if (
        !Number.isFinite(driverProfile.yearsExperience) ||
        driverProfile.yearsExperience < 1
      ) {
        fieldErrors.yearsExperience =
          'Enter your years of driving experience (Step 1) before completing onboarding.';
      }
      const normalizedBio =
        typeof driverProfile.bio === 'string' ? driverProfile.bio.trim() : '';
      if (
        normalizedBio.length < 10 ||
        DEFAULT_DRIVER_BIOS.has(normalizedBio.toLowerCase())
      ) {
        fieldErrors.bio =
          'Write a brief personal profile description (Step 2) before completing onboarding.';
      }
      if (!Array.isArray(driverProfile.categories) || driverProfile.categories.length < 1) {
        fieldErrors.categories =
          'Select at least one driving category (Step 2) before completing onboarding.';
      }
      if (!Array.isArray(driverProfile.languages) || driverProfile.languages.length < 1) {
        fieldErrors.languages =
          'Add at least one spoken language (Step 2) before completing onboarding.';
      }
      if (
        driverProfile.hourlyRateNgn < 1000 ||
        driverProfile.dailyRateNgn < 5000 ||
        driverProfile.weeklyRateNgn < 20000 ||
        driverProfile.monthlyRateNgn < 80000
      ) {
        fieldErrors.rates =
          'Set valid Naira driving rates (Step 2) before completing onboarding.';
      }
    }

    if (driverDocsCount < 1) {
      fieldErrors.documents =
        'Submit at least one verification document (Step 3) before completing onboarding.';
    }
  } else if (user.role === 'VEHICLE_OWNER') {
    if (
      typeof user.defaultPickupLocation !== 'string' ||
      user.defaultPickupLocation.trim().length < 2
    ) {
      fieldErrors.defaultPickupLocation =
        'Confirm and save your primary fleet location (Step 1) before completing onboarding.';
    }
    if (
      !vehicleOwner ||
      vehicleOwner.companyName.trim().length < 2 ||
      vehicleOwner.location.trim().length < 2
    ) {
      fieldErrors.vehicleOwner =
        'Confirm your fleet partner profile before completing onboarding.';
    }
    if (ownerVehiclesCount < 1) {
      fieldErrors.vehicles =
        'Register at least one vehicle (Step 2) before completing onboarding.';
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw new AuthAppError({
      code: AUTH_ERROR_CODES.VALIDATION_ERROR,
      message: Object.values(fieldErrors)[0],
      statusCode: 400,
      fieldErrors,
    });
  }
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
