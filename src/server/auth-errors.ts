import type { Response } from 'express';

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

export interface StandardAuthErrorPayload {
  success: false;
  error: {
    code: AuthErrorCode;
    message: string;
    fieldErrors?: AuthFieldErrors;
    retryAfterSeconds?: number;
  };
}

export class AuthAppError extends Error {
  readonly statusCode: number;
  readonly code: AuthErrorCode;
  readonly fieldErrors?: AuthFieldErrors;
  readonly retryAfterSeconds?: number;

  constructor(params: {
    code: AuthErrorCode;
    message: string;
    statusCode?: number;
    fieldErrors?: AuthFieldErrors;
    retryAfterSeconds?: number;
  }) {
    super(params.message);
    this.name = 'AuthAppError';
    this.code = params.code;
    this.statusCode = params.statusCode ?? defaultStatusForCode(params.code);
    this.fieldErrors = params.fieldErrors;
    this.retryAfterSeconds = params.retryAfterSeconds;
  }
}

export function defaultStatusForCode(code: AuthErrorCode): number {
  switch (code) {
    case AUTH_ERROR_CODES.INVALID_CREDENTIALS:
    case AUTH_ERROR_CODES.UNAUTHORIZED:
    case AUTH_ERROR_CODES.SESSION_EXPIRED:
      return 401;
    case AUTH_ERROR_CODES.FORBIDDEN:
      return 403;
    case AUTH_ERROR_CODES.EMAIL_ALREADY_EXISTS:
      return 409;
    case AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS:
      return 429;
    case AUTH_ERROR_CODES.SERVER_ERROR:
      return 500;
    default:
      return 400;
  }
}

export function buildAuthErrorPayload(params: {
  code: AuthErrorCode;
  message: string;
  fieldErrors?: AuthFieldErrors;
  retryAfterSeconds?: number;
}): StandardAuthErrorPayload {
  const hasFieldErrors =
    params.fieldErrors && Object.keys(params.fieldErrors).length > 0;

  return {
    success: false,
    error: {
      code: params.code,
      message: params.message,
      ...(hasFieldErrors ? { fieldErrors: params.fieldErrors } : {}),
      ...(typeof params.retryAfterSeconds === 'number' &&
      params.retryAfterSeconds > 0
        ? { retryAfterSeconds: Math.ceil(params.retryAfterSeconds) }
        : {}),
    },
  };
}

export function sendAuthError(
  res: Response,
  params: {
    code: AuthErrorCode;
    message: string;
    statusCode?: number;
    fieldErrors?: AuthFieldErrors;
    retryAfterSeconds?: number;
  }
) {
  const statusCode = params.statusCode ?? defaultStatusForCode(params.code);
  if (
    typeof params.retryAfterSeconds === 'number' &&
    params.retryAfterSeconds > 0
  ) {
    res.setHeader('Retry-After', String(Math.ceil(params.retryAfterSeconds)));
  }
  return res.status(statusCode).json(
    buildAuthErrorPayload({
      code: params.code,
      message: params.message,
      fieldErrors: params.fieldErrors,
      retryAfterSeconds: params.retryAfterSeconds,
    })
  );
}

const EMAIL_FORMAT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function normalizeEmailInput(email: unknown): string {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

export function isValidEmailFormat(email: string): boolean {
  if (!email || email.length > 254) return false;
  return EMAIL_FORMAT_RE.test(email);
}

export function validatePasswordStrength(password: unknown): {
  valid: boolean;
  message?: string;
} {
  if (typeof password !== 'string' || password.length < 8) {
    return {
      valid: false,
      message: 'Password must be at least 8 characters long.',
    };
  }
  if (password.length > 128) {
    return {
      valid: false,
      message: 'Password must be 128 characters or fewer.',
    };
  }
  if (!/[a-zA-Z]/.test(password) || !/\d/.test(password)) {
    return {
      valid: false,
      message: 'Password must include at least one letter and one number.',
    };
  }
  return { valid: true };
}
