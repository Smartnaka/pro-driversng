import crypto from 'node:crypto';
import {
  AUTH_ERROR_CODES,
  isValidEmailFormat,
  normalizeEmailInput,
  validatePasswordStrength,
  type AuthErrorCode,
  type AuthFieldErrors,
} from './auth-errors.ts';
import type { MailTransport } from './mailer.ts';

export const RESET_CODE_TTL_MINUTES = 15;
export const RESET_MAX_CONFIRM_FAILURES = 5;

export interface ResetUserRecord {
  id: number;
  email: string;
  fullName: string;
  isActive: boolean;
}

export interface ResetTokenRecord {
  id: number;
  userId: number;
  tokenHash: string;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
}

export interface PasswordResetRepository {
  findUserByEmail(email: string): Promise<ResetUserRecord | null>;
  invalidateUnusedTokensForUser(userId: number): Promise<void>;
  insertResetToken(params: {
    userId: number;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<ResetTokenRecord>;
  findLatestTokenForUser(
    userId: number,
    tokenHash: string
  ): Promise<ResetTokenRecord | null>;
  consumeTokenAndUpdatePassword(params: {
    userId: number;
    tokenId: number;
    passwordHash: string;
  }): Promise<void>;
}

export class RateLimitError extends Error {
  readonly statusCode = 429;
  readonly code: AuthErrorCode = AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS;
  readonly retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds: number) {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterSeconds));
  }
}

export class ResetValidationError extends Error {
  readonly statusCode: number;
  readonly code: AuthErrorCode;
  readonly fieldErrors?: AuthFieldErrors;

  constructor(
    message: string,
    statusCode = 400,
    code: AuthErrorCode = AUTH_ERROR_CODES.VALIDATION_ERROR,
    fieldErrors?: AuthFieldErrors
  ) {
    super(message);
    this.name = 'ResetValidationError';
    this.statusCode = statusCode;
    this.code = code;
    this.fieldErrors = fieldErrors;
  }
}

interface ThrottleBucket {
  timestamps: number[];
  lastHitAt: number;
}

/**
 * In-memory bounded sliding-window rate limiter keyed by IP and normalized email.
 */
export class ResetRateLimiter {
  private buckets = new Map<string, ThrottleBucket>();
  private readonly maxEntries: number;
  private readonly nowFn: () => number;

  constructor(options?: { maxEntries?: number; nowFn?: () => number }) {
    this.maxEntries = options?.maxEntries ?? 10_000;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  private getOrCreate(key: string, now: number, windowMs: number): ThrottleBucket {
    if (this.buckets.size > this.maxEntries) {
      // Evict stale entries first
      for (const [k, b] of this.buckets.entries()) {
        if (now - b.lastHitAt > windowMs) {
          this.buckets.delete(k);
        }
        if (this.buckets.size <= this.maxEntries * 0.8) break;
      }
      if (this.buckets.size > this.maxEntries) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey) this.buckets.delete(oldestKey);
      }
    }

    const existing = this.buckets.get(key);
    if (!existing) {
      const created: ThrottleBucket = { timestamps: [], lastHitAt: now };
      this.buckets.set(key, created);
      return created;
    }

    existing.timestamps = existing.timestamps.filter((t) => now - t < windowMs);
    return existing;
  }

  checkAndRecord(params: {
    key: string;
    windowMs: number;
    maxHits: number;
    cooldownMs?: number;
    message: string;
  }): void {
    const now = this.nowFn();
    const bucket = this.getOrCreate(params.key, now, params.windowMs);

    if (params.cooldownMs && bucket.timestamps.length > 0) {
      const elapsed = now - bucket.lastHitAt;
      if (elapsed < params.cooldownMs) {
        const retrySec = (params.cooldownMs - elapsed) / 1000;
        throw new RateLimitError(params.message, retrySec);
      }
    }

    if (bucket.timestamps.length >= params.maxHits) {
      const oldest = bucket.timestamps[0];
      const retrySec = (params.windowMs - (now - oldest)) / 1000;
      throw new RateLimitError(params.message, retrySec);
    }

    bucket.timestamps.push(now);
    bucket.lastHitAt = now;
  }

  recordFailure(params: {
    key: string;
    windowMs: number;
    maxFailures: number;
  }): { locked: boolean; count: number; retryAfterSeconds: number } {
    const now = this.nowFn();
    const bucket = this.getOrCreate(params.key, now, params.windowMs);
    bucket.timestamps.push(now);
    bucket.lastHitAt = now;
    const locked = bucket.timestamps.length >= params.maxFailures;
    const oldest = bucket.timestamps[0] ?? now;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((params.windowMs - (now - oldest)) / 1000)
    );
    return { locked, count: bucket.timestamps.length, retryAfterSeconds };
  }

  assertNotLocked(params: {
    key: string;
    windowMs: number;
    maxFailures: number;
    message: string;
  }): void {
    const now = this.nowFn();
    const bucket = this.buckets.get(params.key);
    if (!bucket) return;
    bucket.timestamps = bucket.timestamps.filter((t) => now - t < params.windowMs);
    if (bucket.timestamps.length >= params.maxFailures) {
      const oldest = bucket.timestamps[0] ?? now;
      const retrySec = (params.windowMs - (now - oldest)) / 1000;
      throw new RateLimitError(params.message, retrySec);
    }
  }

  clear(key: string): void {
    this.buckets.delete(key);
  }
}

export function generateResetCode(): string {
  // 8 random bytes = 64 bits of entropy (16 hex characters, formatted XXXX-XXXX-XXXX-XXXX)
  const raw = crypto.randomBytes(8).toString('hex').toUpperCase();
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
}

export function normalizeResetCodeInput(code: string): string {
  return String(code || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
}

export function hashResetCode(rawCode: string): string {
  const normalized = normalizeResetCodeInput(rawCode);
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

export const GENERIC_RESET_RESPONSE_MESSAGE =
  'If an account exists for that email address, password reset instructions have been sent.';

export class PasswordResetService {
  private readonly repo: PasswordResetRepository;
  private readonly mailer: MailTransport;
  private readonly hashPasswordFn: (password: string) => string;
  private readonly nowFn: () => number;
  readonly limiter: ResetRateLimiter;

  constructor(params: {
    repo: PasswordResetRepository;
    mailer: MailTransport;
    hashPasswordFn: (password: string) => string;
    limiter?: ResetRateLimiter;
    nowFn?: () => number;
  }) {
    this.repo = params.repo;
    this.mailer = params.mailer;
    this.hashPasswordFn = params.hashPasswordFn;
    this.limiter = params.limiter ?? new ResetRateLimiter();
    this.nowFn = params.nowFn ?? (() => Date.now());
  }

  async requestReset(params: {
    email: string;
    clientIp: string;
  }): Promise<{ message: string }> {
    const normalizedEmail = normalizeEmailInput(params.email);
    if (!isValidEmailFormat(normalizedEmail)) {
      throw new ResetValidationError(
        'Enter a valid email address.',
        400,
        AUTH_ERROR_CODES.INVALID_EMAIL,
        { email: 'Enter a valid email address.' }
      );
    }

    const safeIp = (params.clientIp || 'unknown').trim();

    // Enforce IP & per-email throttling unconditionally before querying DB
    // so response timing / 429 behavior cannot enumerate whether an email exists.
    this.limiter.checkAndRecord({
      key: `req:ip:${safeIp}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 12,
      message: 'Too many attempts. Please try again later.',
    });

    this.limiter.checkAndRecord({
      key: `req:email:${normalizedEmail}`,
      windowMs: 60 * 60 * 1000,
      maxHits: 4,
      cooldownMs: 60 * 1000,
      message: 'Please wait at least 60 seconds before requesting another reset code.',
    });

    const user = await this.repo.findUserByEmail(normalizedEmail);
    if (!user || !user.isActive) {
      return { message: GENERIC_RESET_RESPONSE_MESSAGE };
    }

    const resetCode = generateResetCode();
    const tokenHash = hashResetCode(resetCode);
    const expiresAt = new Date(
      this.nowFn() + RESET_CODE_TTL_MINUTES * 60 * 1000
    );

    await this.repo.invalidateUnusedTokensForUser(user.id);
    await this.repo.insertResetToken({
      userId: user.id,
      tokenHash,
      expiresAt,
    });

    this.limiter.clear(`confirm:fail:${normalizedEmail}`);

    await this.mailer.sendPasswordReset({
      to: user.email,
      fullName: user.fullName,
      resetCode,
      expiresInMinutes: RESET_CODE_TTL_MINUTES,
    });

    return { message: GENERIC_RESET_RESPONSE_MESSAGE };
  }

  async confirmReset(params: {
    email: string;
    code: string;
    newPassword: string;
    confirmPassword?: string;
    clientIp: string;
  }): Promise<{ message: string }> {
    const normalizedEmail = normalizeEmailInput(params.email);
    const normalizedCode = normalizeResetCodeInput(params.code);
    const newPassword = typeof params.newPassword === 'string' ? params.newPassword : '';
    const fieldErrors: AuthFieldErrors = {};

    if (!isValidEmailFormat(normalizedEmail)) {
      fieldErrors.email = 'Enter a valid email address.';
    }
    if (!normalizedCode) {
      fieldErrors.code = 'Enter the reset code sent to your email.';
    }
    const pwStrength = validatePasswordStrength(newPassword);
    if (!pwStrength.valid) {
      fieldErrors.newPassword = pwStrength.message || 'Password requirements not met.';
    }
    if (
      typeof params.confirmPassword === 'string' &&
      newPassword !== params.confirmPassword
    ) {
      fieldErrors.confirmPassword = 'Passwords do not match.';
    }

    if (Object.keys(fieldErrors).length > 0) {
      let code: AuthErrorCode = AUTH_ERROR_CODES.VALIDATION_ERROR;
      let message = 'Please fix the highlighted fields and try again.';
      if (fieldErrors.confirmPassword && Object.keys(fieldErrors).length === 1) {
        code = AUTH_ERROR_CODES.PASSWORD_MISMATCH;
        message = fieldErrors.confirmPassword;
      } else if (fieldErrors.newPassword && Object.keys(fieldErrors).length === 1) {
        code = AUTH_ERROR_CODES.WEAK_PASSWORD;
        message = fieldErrors.newPassword;
      } else if (fieldErrors.email && Object.keys(fieldErrors).length === 1) {
        code = AUTH_ERROR_CODES.INVALID_EMAIL;
        message = fieldErrors.email;
      } else if (fieldErrors.code && Object.keys(fieldErrors).length === 1) {
        code = AUTH_ERROR_CODES.INVALID_RESET_TOKEN;
        message = fieldErrors.code;
      }
      throw new ResetValidationError(message, 400, code, fieldErrors);
    }

    const safeIp = (params.clientIp || 'unknown').trim();

    this.limiter.assertNotLocked({
      key: `confirm:ip:${safeIp}`,
      windowMs: 15 * 60 * 1000,
      maxFailures: 15,
      message: 'Too many attempts. Please try again later.',
    });

    this.limiter.assertNotLocked({
      key: `confirm:fail:${normalizedEmail}`,
      windowMs: 15 * 60 * 1000,
      maxFailures: RESET_MAX_CONFIRM_FAILURES,
      message: 'Too many incorrect reset code attempts. Request a new reset code to continue.',
    });

    const user = await this.repo.findUserByEmail(normalizedEmail);
    const tokenHash = hashResetCode(normalizedCode);

    const tokenRow =
      user && user.isActive
        ? await this.repo.findLatestTokenForUser(user.id, tokenHash)
        : null;

    const isTokenExpired = Boolean(
      user &&
        user.isActive &&
        tokenRow &&
        tokenRow.usedAt === null &&
        tokenRow.expiresAt.getTime() < this.nowFn()
    );

    if (
      !user ||
      !user.isActive ||
      !tokenRow ||
      tokenRow.usedAt !== null ||
      isTokenExpired
    ) {
      this.limiter.recordFailure({
        key: `confirm:ip:${safeIp}`,
        windowMs: 15 * 60 * 1000,
        maxFailures: 15,
      });
      const emailFailures = this.limiter.recordFailure({
        key: `confirm:fail:${normalizedEmail}`,
        windowMs: 15 * 60 * 1000,
        maxFailures: RESET_MAX_CONFIRM_FAILURES,
      });
      if (emailFailures.locked && user) {
        await this.repo.invalidateUnusedTokensForUser(user.id);
        throw new RateLimitError(
          'Too many incorrect reset code attempts. This reset code has been invalidated; request a new one.',
          emailFailures.retryAfterSeconds
        );
      }
      if (isTokenExpired) {
        throw new ResetValidationError(
          'This reset code has expired. Request a new code to continue.',
          400,
          AUTH_ERROR_CODES.RESET_TOKEN_EXPIRED,
          { code: 'This reset code has expired. Request a new code.' }
        );
      }
      throw new ResetValidationError(
        'The reset code you entered is invalid. Check your email or request a new code.',
        400,
        AUTH_ERROR_CODES.INVALID_RESET_TOKEN,
        { code: 'The reset code you entered is invalid.' }
      );
    }

    const passwordHash = this.hashPasswordFn(newPassword);
    await this.repo.consumeTokenAndUpdatePassword({
      userId: user.id,
      tokenId: tokenRow.id,
      passwordHash,
    });

    this.limiter.clear(`confirm:fail:${normalizedEmail}`);
    return { message: 'Password has been updated. You can now sign in.' };
  }
}
