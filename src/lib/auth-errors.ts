export const AUTH_ERROR_CODES = {
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  INVALID_EMAIL: 'INVALID_EMAIL',
  EMAIL_ALREADY_EXISTS: 'EMAIL_ALREADY_EXISTS',
  WEAK_PASSWORD: 'WEAK_PASSWORD',
  PASSWORD_MISMATCH: 'PASSWORD_MISMATCH',
  INVALID_RESET_TOKEN: 'INVALID_RESET_TOKEN',
  RESET_TOKEN_EXPIRED: 'RESET_TOKEN_EXPIRED',
  TOO_MANY_ATTEMPTS: 'TOO_MANY_ATTEMPTS',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  SESSION_EXPIRED: 'SESSION_EXPIRED',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  NETWORK_ERROR: 'NETWORK_ERROR',
  SERVER_ERROR: 'SERVER_ERROR',
} as const;

export type AuthErrorCode =
  (typeof AUTH_ERROR_CODES)[keyof typeof AUTH_ERROR_CODES];

export type AuthFieldErrors = Record<string, string>;

export const AUTH_ERROR_DEFAULT_MESSAGES: Record<AuthErrorCode, string> = {
  INVALID_CREDENTIALS: 'The email or password you entered is incorrect.',
  INVALID_EMAIL: 'Enter a valid email address.',
  EMAIL_ALREADY_EXISTS:
    'An account with this email address already exists. Sign in or reset your password.',
  WEAK_PASSWORD:
    'Password must be at least 8 characters and include a letter and a number.',
  PASSWORD_MISMATCH: 'Passwords do not match.',
  INVALID_RESET_TOKEN: 'This reset code is invalid or has already been used.',
  RESET_TOKEN_EXPIRED:
    'This reset code has expired. Request a new code to continue.',
  TOO_MANY_ATTEMPTS: 'Too many attempts. Please try again later.',
  UNAUTHORIZED: 'Sign in to continue.',
  FORBIDDEN: 'You do not have permission to perform this action.',
  SESSION_EXPIRED: 'Your session has expired. Please sign in again.',
  VALIDATION_ERROR: 'Check the highlighted fields and try again.',
  NETWORK_ERROR:
    'Unable to connect. Check your internet connection and try again.',
  SERVER_ERROR: 'Something went wrong on our end. Please try again shortly.',
};

const KNOWN_CODE_SET = new Set<string>(Object.values(AUTH_ERROR_CODES));

export function isAuthErrorCode(value: unknown): value is AuthErrorCode {
  return typeof value === 'string' && KNOWN_CODE_SET.has(value);
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: AuthErrorCode;
  readonly fieldErrors: AuthFieldErrors;
  readonly retryAfterSeconds?: number;

  constructor(params: {
    status: number;
    code: AuthErrorCode;
    message: string;
    fieldErrors?: AuthFieldErrors;
    retryAfterSeconds?: number;
  }) {
    super(params.message);
    this.name = 'ApiError';
    this.status = params.status;
    this.code = params.code;
    this.fieldErrors = params.fieldErrors ? { ...params.fieldErrors } : {};
    this.retryAfterSeconds = params.retryAfterSeconds;
  }
}

export interface NormalizedAuthError {
  code: AuthErrorCode;
  message: string;
  fieldErrors: AuthFieldErrors;
  retryAfterSeconds?: number;
  status?: number;
  isNetworkError: boolean;
  isSessionExpired: boolean;
}

function defaultCodeForStatus(status: number): AuthErrorCode {
  if (status === 0) return AUTH_ERROR_CODES.NETWORK_ERROR;
  if (status === 401) return AUTH_ERROR_CODES.UNAUTHORIZED;
  if (status === 403) return AUTH_ERROR_CODES.FORBIDDEN;
  if (status === 409) return AUTH_ERROR_CODES.EMAIL_ALREADY_EXISTS;
  if (status === 429) return AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS;
  if (status >= 500) return AUTH_ERROR_CODES.SERVER_ERROR;
  return AUTH_ERROR_CODES.VALIDATION_ERROR;
}

function sanitizeFieldErrors(input: unknown): AuthFieldErrors {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {};
  }
  const out: AuthFieldErrors = {};
  for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
    if (typeof val === 'string' && val.trim()) {
      out[key] = val.trim();
    }
  }
  return out;
}

export function formatRetryAfterMessage(
  baseMessage: string,
  retryAfterSeconds?: number
): string {
  if (typeof retryAfterSeconds !== 'number' || retryAfterSeconds <= 0) {
    return baseMessage;
  }
  if (retryAfterSeconds >= 120) {
    const mins = Math.ceil(retryAfterSeconds / 60);
    return `Too many attempts. Please try again in ${mins} minute${mins === 1 ? '' : 's'}.`;
  }
  const secs = Math.ceil(retryAfterSeconds);
  return `Too many attempts. Please try again in ${secs} second${secs === 1 ? '' : 's'}.`;
}

export function parseServerErrorResponse(
  status: number,
  body: unknown
): {
  code: AuthErrorCode;
  message: string;
  fieldErrors: AuthFieldErrors;
  retryAfterSeconds?: number;
} {
  if (status >= 500) {
    return {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: AUTH_ERROR_DEFAULT_MESSAGES.SERVER_ERROR,
      fieldErrors: {},
    };
  }

  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const obj = body as Record<string, unknown>;

    // Standardised envelope: { success: false, error: { code, message, fieldErrors?, retryAfterSeconds? } }
    if (
      obj.error &&
      typeof obj.error === 'object' &&
      !Array.isArray(obj.error)
    ) {
      const errObj = obj.error as Record<string, unknown>;
      const code = isAuthErrorCode(errObj.code)
        ? errObj.code
        : defaultCodeForStatus(status);
      const retryAfterSeconds =
        typeof errObj.retryAfterSeconds === 'number' &&
        errObj.retryAfterSeconds > 0
          ? Math.ceil(errObj.retryAfterSeconds)
          : undefined;
      const rawMessage =
        typeof errObj.message === 'string' && errObj.message.trim()
          ? errObj.message.trim()
          : AUTH_ERROR_DEFAULT_MESSAGES[code];
      const fieldErrors = sanitizeFieldErrors(errObj.fieldErrors);

      const message =
        code === AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS && retryAfterSeconds
          ? formatRetryAfterMessage(rawMessage, retryAfterSeconds)
          : rawMessage;

      return {
        code,
        message,
        fieldErrors,
        retryAfterSeconds,
      };
    }

    // Legacy string error envelope: { error: "..." } or { message: "..." }
    const legacyMessage =
      typeof obj.error === 'string' && obj.error.trim()
        ? obj.error.trim()
        : typeof obj.message === 'string' && obj.message.trim()
          ? obj.message.trim()
          : undefined;
    const code = defaultCodeForStatus(status);
    return {
      code,
      message: legacyMessage || AUTH_ERROR_DEFAULT_MESSAGES[code],
      fieldErrors: sanitizeFieldErrors(obj.fieldErrors),
    };
  }

  const fallbackCode = defaultCodeForStatus(status);
  return {
    code: fallbackCode,
    message: AUTH_ERROR_DEFAULT_MESSAGES[fallbackCode],
    fieldErrors: {},
  };
}

function isNetworkLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name) : '';
  const message =
    'message' in err ? String((err as { message?: unknown }).message) : '';
  if (name === 'TypeError' && /fetch|network|load failed/i.test(message)) {
    return true;
  }
  return /failed to fetch|networkerror|network request failed|err_internet_disconnected|econnrefused/i.test(
    message
  );
}

function mapFirebaseErrorCode(code: string): NormalizedAuthError | null {
  switch (code) {
    case 'auth/popup-blocked':
      return {
        code: AUTH_ERROR_CODES.VALIDATION_ERROR,
        message:
          'Your browser blocked the Google sign-in popup. Allow popups for this site and try again.',
        fieldErrors: {},
        isNetworkError: false,
        isSessionExpired: false,
      };
    case 'auth/popup-closed-by-user':
      return {
        code: AUTH_ERROR_CODES.VALIDATION_ERROR,
        message:
          'The Google sign-in window was closed before completing sign-in. Try again.',
        fieldErrors: {},
        isNetworkError: false,
        isSessionExpired: false,
      };
    case 'auth/cancelled-popup-request':
      return {
        code: AUTH_ERROR_CODES.VALIDATION_ERROR,
        message: 'Google sign-in was cancelled. Please try again.',
        fieldErrors: {},
        isNetworkError: false,
        isSessionExpired: false,
      };
    case 'auth/unauthorized-domain':
      return {
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message:
          'Google Sign-In is unavailable on this domain. Sign in with your email and password instead.',
        fieldErrors: {},
        isNetworkError: false,
        isSessionExpired: false,
      };
    case 'auth/network-request-failed':
      return {
        code: AUTH_ERROR_CODES.NETWORK_ERROR,
        message: AUTH_ERROR_DEFAULT_MESSAGES.NETWORK_ERROR,
        fieldErrors: {},
        isNetworkError: true,
        isSessionExpired: false,
      };
    case 'auth/too-many-requests':
      return {
        code: AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS,
        message: AUTH_ERROR_DEFAULT_MESSAGES.TOO_MANY_ATTEMPTS,
        fieldErrors: {},
        isNetworkError: false,
        isSessionExpired: false,
      };
    case 'auth/user-disabled':
      return {
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message:
          'This account has been deactivated. Contact support if you need help.',
        fieldErrors: {},
        isNetworkError: false,
        isSessionExpired: false,
      };
    case 'auth/account-exists-with-different-credential':
      return {
        code: AUTH_ERROR_CODES.EMAIL_ALREADY_EXISTS,
        message:
          'An account already exists with this email using a different sign-in method.',
        fieldErrors: {},
        isNetworkError: false,
        isSessionExpired: false,
      };
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return {
        code: AUTH_ERROR_CODES.INVALID_CREDENTIALS,
        message: AUTH_ERROR_DEFAULT_MESSAGES.INVALID_CREDENTIALS,
        fieldErrors: {},
        isNetworkError: false,
        isSessionExpired: false,
      };
    case 'auth/invalid-email':
      return {
        code: AUTH_ERROR_CODES.INVALID_EMAIL,
        message: AUTH_ERROR_DEFAULT_MESSAGES.INVALID_EMAIL,
        fieldErrors: { email: AUTH_ERROR_DEFAULT_MESSAGES.INVALID_EMAIL },
        isNetworkError: false,
        isSessionExpired: false,
      };
    case 'auth/email-already-in-use':
      return {
        code: AUTH_ERROR_CODES.EMAIL_ALREADY_EXISTS,
        message: AUTH_ERROR_DEFAULT_MESSAGES.EMAIL_ALREADY_EXISTS,
        fieldErrors: {
          email: 'An account with this email address already exists.',
        },
        isNetworkError: false,
        isSessionExpired: false,
      };
    case 'auth/weak-password':
      return {
        code: AUTH_ERROR_CODES.WEAK_PASSWORD,
        message: AUTH_ERROR_DEFAULT_MESSAGES.WEAK_PASSWORD,
        fieldErrors: {
          password: AUTH_ERROR_DEFAULT_MESSAGES.WEAK_PASSWORD,
        },
        isNetworkError: false,
        isSessionExpired: false,
      };
    case 'auth/id-token-expired':
    case 'auth/user-token-expired':
    case 'auth/requires-recent-login':
      return {
        code: AUTH_ERROR_CODES.SESSION_EXPIRED,
        message: AUTH_ERROR_DEFAULT_MESSAGES.SESSION_EXPIRED,
        fieldErrors: {},
        isNetworkError: false,
        isSessionExpired: true,
      };
    default:
      if (code.startsWith('auth/')) {
        return {
          code: AUTH_ERROR_CODES.SERVER_ERROR,
          message:
            'Google Sign-In could not be completed. Please try again or use email sign-in.',
          fieldErrors: {},
          isNetworkError: false,
          isSessionExpired: false,
        };
      }
      return null;
  }
}

export function normalizeAuthError(
  err: unknown,
  fallbackMessage?: string
): NormalizedAuthError {
  if (err instanceof ApiError) {
    const message =
      err.code === AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS && err.retryAfterSeconds
        ? formatRetryAfterMessage(err.message, err.retryAfterSeconds)
        : err.message || AUTH_ERROR_DEFAULT_MESSAGES[err.code];
    return {
      code: err.code,
      message,
      fieldErrors: { ...err.fieldErrors },
      retryAfterSeconds: err.retryAfterSeconds,
      status: err.status,
      isNetworkError: err.code === AUTH_ERROR_CODES.NETWORK_ERROR,
      isSessionExpired: err.code === AUTH_ERROR_CODES.SESSION_EXPIRED,
    };
  }

  if (typeof err === 'object' && err !== null && 'code' in err) {
    const rawCode = String((err as { code?: unknown }).code || '');
    const firebaseMapped = mapFirebaseErrorCode(rawCode);
    if (firebaseMapped) {
      return firebaseMapped;
    }

    if (isAuthErrorCode(rawCode)) {
      const msg =
        'message' in err &&
        typeof (err as { message?: unknown }).message === 'string' &&
        (err as { message: string }).message.trim()
          ? (err as { message: string }).message.trim()
          : AUTH_ERROR_DEFAULT_MESSAGES[rawCode];
      return {
        code: rawCode,
        message: msg,
        fieldErrors:
          'fieldErrors' in err
            ? sanitizeFieldErrors((err as { fieldErrors?: unknown }).fieldErrors)
            : {},
        isNetworkError: rawCode === AUTH_ERROR_CODES.NETWORK_ERROR,
        isSessionExpired: rawCode === AUTH_ERROR_CODES.SESSION_EXPIRED,
      };
    }
  }

  if (isNetworkLikeError(err)) {
    return {
      code: AUTH_ERROR_CODES.NETWORK_ERROR,
      message: AUTH_ERROR_DEFAULT_MESSAGES.NETWORK_ERROR,
      fieldErrors: {},
      isNetworkError: true,
      isSessionExpired: false,
    };
  }

  const rawMessage =
    err instanceof Error && err.message.trim() ? err.message.trim() : '';

  // Never surface raw Firebase internals or opaque JSON/HTML errors
  const looksInternal =
    !rawMessage ||
    /Firebase:\s*Error|SQL|Postgres|SELECT\s|INSERT\s|<!DOCTYPE|<html|SyntaxError|Unexpected token/i.test(
      rawMessage
    );

  return {
    code: AUTH_ERROR_CODES.SERVER_ERROR,
    message: looksInternal
      ? fallbackMessage || AUTH_ERROR_DEFAULT_MESSAGES.SERVER_ERROR
      : rawMessage,
    fieldErrors: {},
    isNetworkError: false,
    isSessionExpired: false,
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function isValidEmail(email: string): boolean {
  const trimmed = email.trim();
  return Boolean(trimmed && trimmed.length <= 254 && EMAIL_RE.test(trimmed));
}

export function checkPasswordRules(password: string): {
  hasMinLength: boolean;
  hasLetter: boolean;
  hasNumber: boolean;
  valid: boolean;
  message?: string;
} {
  const hasMinLength = password.length >= 8;
  const hasLetter = /[a-zA-Z]/.test(password);
  const hasNumber = /\d/.test(password);
  const withinMax = password.length <= 128;
  const valid = hasMinLength && hasLetter && hasNumber && withinMax;

  let message: string | undefined;
  if (!hasMinLength) {
    message = 'Password must be at least 8 characters long.';
  } else if (!withinMax) {
    message = 'Password must be 128 characters or fewer.';
  } else if (!hasLetter || !hasNumber) {
    message = 'Password must include at least one letter and one number.';
  }

  return {
    hasMinLength,
    hasLetter,
    hasNumber,
    valid,
    message,
  };
}

export function validateLoginFields(input: {
  email: string;
  password: string;
}): AuthFieldErrors {
  const fieldErrors: AuthFieldErrors = {};
  if (!isValidEmail(input.email)) {
    fieldErrors.email = AUTH_ERROR_DEFAULT_MESSAGES.INVALID_EMAIL;
  }
  if (!input.password) {
    fieldErrors.password = 'Enter your password.';
  }
  return fieldErrors;
}

export function validateRegisterFields(input: {
  fullName: string;
  email: string;
  phone: string;
  password: string;
  confirmPassword: string;
}): AuthFieldErrors {
  const fieldErrors: AuthFieldErrors = {};
  if (input.fullName.trim().length < 2) {
    fieldErrors.fullName = 'Enter your full name (at least 2 characters).';
  }
  if (!isValidEmail(input.email)) {
    fieldErrors.email = AUTH_ERROR_DEFAULT_MESSAGES.INVALID_EMAIL;
  }
  if (input.phone.replace(/\D/g, '').length < 7) {
    fieldErrors.phone = 'Enter a valid contact phone number.';
  }
  const pwCheck = checkPasswordRules(input.password);
  if (!pwCheck.valid && pwCheck.message) {
    fieldErrors.password = pwCheck.message;
  }
  if (!input.confirmPassword) {
    fieldErrors.confirmPassword = 'Confirm your password.';
  } else if (input.password !== input.confirmPassword) {
    fieldErrors.confirmPassword = AUTH_ERROR_DEFAULT_MESSAGES.PASSWORD_MISMATCH;
  }
  return fieldErrors;
}

export function validateResetRequestFields(input: {
  email: string;
}): AuthFieldErrors {
  const fieldErrors: AuthFieldErrors = {};
  if (!isValidEmail(input.email)) {
    fieldErrors.email = AUTH_ERROR_DEFAULT_MESSAGES.INVALID_EMAIL;
  }
  return fieldErrors;
}

export function validateResetConfirmFields(input: {
  email: string;
  code: string;
  newPassword: string;
  confirmPassword: string;
}): AuthFieldErrors {
  const fieldErrors: AuthFieldErrors = {};
  if (!isValidEmail(input.email)) {
    fieldErrors.email = AUTH_ERROR_DEFAULT_MESSAGES.INVALID_EMAIL;
  }
  if (!input.code.trim()) {
    fieldErrors.code = 'Enter the reset code sent to your email.';
  }
  const pwCheck = checkPasswordRules(input.newPassword);
  if (!pwCheck.valid && pwCheck.message) {
    fieldErrors.newPassword = pwCheck.message;
  }
  if (!input.confirmPassword) {
    fieldErrors.confirmPassword = 'Confirm your new password.';
  } else if (input.newPassword !== input.confirmPassword) {
    fieldErrors.confirmPassword = AUTH_ERROR_DEFAULT_MESSAGES.PASSWORD_MISMATCH;
  }
  return fieldErrors;
}

export function validatePasswordChangeFields(input: {
  hasPassword: boolean;
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}): AuthFieldErrors {
  const fieldErrors: AuthFieldErrors = {};
  if (input.hasPassword && !input.currentPassword) {
    fieldErrors.currentPassword = 'Enter your current password.';
  }
  const pwCheck = checkPasswordRules(input.newPassword);
  if (!pwCheck.valid && pwCheck.message) {
    fieldErrors.newPassword = pwCheck.message;
  }
  if (!input.confirmPassword) {
    fieldErrors.confirmPassword = 'Confirm your new password.';
  } else if (input.newPassword !== input.confirmPassword) {
    fieldErrors.confirmPassword = AUTH_ERROR_DEFAULT_MESSAGES.PASSWORD_MISMATCH;
  }
  return fieldErrors;
}
