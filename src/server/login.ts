import {
  AUTH_ERROR_CODES,
  AuthAppError,
  isValidEmailFormat,
  normalizeEmailInput,
} from './auth-errors.ts';
import { SharedRateLimiter } from './rate-limit.ts';

export const LOGIN_MAX_EMAIL_FAILURES = 5;
export const LOGIN_MAX_IP_ATTEMPTS = 25;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;

export interface LoginUserRecord {
  id: number;
  uid: string;
  email: string;
  role: string;
  passwordHash: string | null;
  isActive: boolean;
}

export class LoginAttemptService {
  readonly limiter: SharedRateLimiter;

  constructor(limiter?: SharedRateLimiter) {
    this.limiter = limiter ?? new SharedRateLimiter({ keyPrefix: 'login' });
  }

  async authenticate(params: {
    email: unknown;
    password: unknown;
    clientIp: string;
    findUserByEmail: (email: string) => Promise<LoginUserRecord | null>;
    verifyPasswordFn: (password: string, storedHash: string) => boolean;
  }): Promise<LoginUserRecord> {
    const normalizedEmail = normalizeEmailInput(params.email);
    const password = typeof params.password === 'string' ? params.password : '';
    const fieldErrors: Record<string, string> = {};

    if (!isValidEmailFormat(normalizedEmail)) {
      fieldErrors.email = 'Enter a valid email address.';
    }
    if (!password) {
      fieldErrors.password = 'Enter your password.';
    }

    if (Object.keys(fieldErrors).length > 0) {
      const onlyEmailInvalid =
        Boolean(fieldErrors.email) && !fieldErrors.password;
      throw new AuthAppError({
        code: onlyEmailInvalid
          ? AUTH_ERROR_CODES.INVALID_EMAIL
          : AUTH_ERROR_CODES.VALIDATION_ERROR,
        message: onlyEmailInvalid
          ? 'Enter a valid email address.'
          : 'Enter your email address and password.',
        statusCode: 400,
        fieldErrors,
      });
    }

    const safeIp = (params.clientIp || 'unknown').trim();

    await this.limiter.checkAndRecord({
      key: `login:ip:${safeIp}`,
      windowMs: LOGIN_WINDOW_MS,
      maxHits: LOGIN_MAX_IP_ATTEMPTS,
      message: 'Too many attempts. Please try again later.',
    });

    await this.limiter.assertNotLocked({
      key: `login:fail:${normalizedEmail}`,
      windowMs: LOGIN_WINDOW_MS,
      maxFailures: LOGIN_MAX_EMAIL_FAILURES,
      message: 'Too many attempts. Please try again later.',
    });

    const user = await params.findUserByEmail(normalizedEmail);
    const passwordMatches =
      Boolean(user?.passwordHash) &&
      params.verifyPasswordFn(password, user!.passwordHash!);

    if (!user || !passwordMatches) {
      const failure = await this.limiter.recordFailure({
        key: `login:fail:${normalizedEmail}`,
        windowMs: LOGIN_WINDOW_MS,
        maxFailures: LOGIN_MAX_EMAIL_FAILURES,
      });
      if (failure.locked) {
        throw new AuthAppError({
          code: AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS,
          message: 'Too many attempts. Please try again later.',
          statusCode: 429,
          retryAfterSeconds: failure.retryAfterSeconds,
        });
      }
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.INVALID_CREDENTIALS,
        message: 'The email or password you entered is incorrect.',
        statusCode: 401,
      });
    }

    if (!user.isActive) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message:
          'This account has been deactivated. Contact support if you need help.',
        statusCode: 403,
      });
    }

    await this.limiter.clear(`login:fail:${normalizedEmail}`);
    return user;
  }
}
