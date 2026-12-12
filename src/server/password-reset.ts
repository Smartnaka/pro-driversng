import crypto from 'node:crypto';
import { and, desc, eq, gt, isNull, lt } from 'drizzle-orm';
import { db as defaultDb } from '../db/index.ts';
import { passwordResetTokens, userSessions, users } from '../db/schema.ts';
import {
  getSessionSecret,
  isProductionRuntime,
  MIN_PRODUCTION_SESSION_SECRET_LENGTH,
} from './auth.ts';
import {
  AUTH_ERROR_CODES,
  isValidEmailFormat,
  normalizeEmailInput,
  validatePasswordStrength,
  type AuthErrorCode,
  type AuthFieldErrors,
} from './auth-errors.ts';
import type { MailTransport } from './mailer.ts';
import {
  RateLimitError,
  SharedRateLimiter,
  type SharedRateLimiterOptions,
} from './rate-limit.ts';

export { RateLimitError };

export const RESET_TOKEN_BYTES = 16; // 128 bits of CSPRNG entropy
export const RESET_TOKEN_BITS = RESET_TOKEN_BYTES * 8;
export const RESET_TOKEN_HEX_LENGTH = RESET_TOKEN_BYTES * 2;
export const RESET_CODE_TTL_MINUTES = 15;
export const RESET_MAX_CONFIRM_FAILURES = 5;

const DUMMY_TOKEN_HASH = '0'.repeat(64);
const RESET_CODE_FORMAT_RE = new RegExp(`^[0-9A-F]{${RESET_TOKEN_HEX_LENGTH}}$`);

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
  attemptCount?: number;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
}

export interface PasswordResetRepository {
  findUserByEmail(email: string): Promise<ResetUserRecord | null>;
  invalidateUnusedTokensForUser(userId: number, now?: Date): Promise<void>;
  insertResetToken(params: {
    userId: number;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<ResetTokenRecord>;
  findLatestTokenForUser(
    userId: number,
    tokenHash: string
  ): Promise<ResetTokenRecord | null>;
  recordFailedAttemptForUser?(params: {
    userId: number;
    maxAttempts: number;
    now?: Date;
  }): Promise<{ attempts: number; invalidated: boolean }>;
  consumeTokenAndUpdatePassword(params: {
    userId: number;
    tokenId: number;
    passwordHash: string;
    now?: Date;
    maxAttempts?: number;
  }): Promise<boolean | void>;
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

/**
 * Shared sliding-window rate limiter backed by PostgreSQL (`PostgresRateLimitStore`).
 */
export class ResetRateLimiter extends SharedRateLimiter {
  constructor(options?: SharedRateLimiterOptions) {
    super({
      keyPrefix: options?.keyPrefix ?? 'pwreset',
      store: options?.store,
      nowFn: options?.nowFn,
    });
  }
}

export function getResetTokenSecret(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PASSWORD_RESET_SECRET?.trim() || '';
  if (configured) {
    if (
      isProductionRuntime(env) &&
      configured.length < MIN_PRODUCTION_SESSION_SECRET_LENGTH
    ) {
      throw new Error(
        `PASSWORD_RESET_SECRET must be set to at least ${MIN_PRODUCTION_SESSION_SECRET_LENGTH} characters in production.`
      );
    }
    return configured;
  }
  return getSessionSecret(env);
}

export function generateResetCode(): string {
  // 16 random bytes = 128 bits of CSPRNG entropy (32 uppercase hex chars grouped in 4s)
  const raw = crypto.randomBytes(RESET_TOKEN_BYTES).toString('hex').toUpperCase();
  const groups: string[] = [];
  for (let i = 0; i < raw.length; i += 4) {
    groups.push(raw.slice(i, i + 4));
  }
  return groups.join('-');
}

export function normalizeResetCodeInput(code: string): string {
  return String(code || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
}

export function isValidResetCodeFormat(code: string): boolean {
  return RESET_CODE_FORMAT_RE.test(normalizeResetCodeInput(code));
}

export function hashResetCode(rawCode: string, secretOverride?: string): string {
  const normalized = normalizeResetCodeInput(rawCode);
  const secret = secretOverride ?? getResetTokenSecret();
  const derivedKey = crypto
    .createHmac('sha256', secret)
    .update('prodrivers:password-reset-token-key:v2')
    .digest();
  return crypto
    .createHmac('sha256', derivedKey)
    .update(`v2:${normalized}`)
    .digest('hex');
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length || a.length === 0 || a.length % 2 !== 0) return false;
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) return false;
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyResetCodeHash(
  rawCode: string,
  storedHash: string,
  secretOverride?: string
): boolean {
  const computed = hashResetCode(rawCode, secretOverride);
  return timingSafeEqualHex(computed, storedHash);
}

export class DrizzlePasswordResetRepository implements PasswordResetRepository {
  private readonly db: typeof defaultDb;

  constructor(dbInstance: typeof defaultDb = defaultDb) {
    this.db = dbInstance;
  }

  async findUserByEmail(email: string): Promise<ResetUserRecord | null> {
    const [row] = await this.db
      .select({
        id: users.id,
        email: users.email,
        fullName: users.fullName,
        isActive: users.isActive,
      })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    return row ?? null;
  }

  async invalidateUnusedTokensForUser(
    userId: number,
    now: Date = new Date()
  ): Promise<void> {
    await this.db
      .update(passwordResetTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(passwordResetTokens.userId, userId),
          isNull(passwordResetTokens.usedAt)
        )
      );
  }

  async insertResetToken(params: {
    userId: number;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<ResetTokenRecord> {
    const [inserted] = await this.db
      .insert(passwordResetTokens)
      .values({
        userId: params.userId,
        tokenHash: params.tokenHash,
        attemptCount: 0,
        expiresAt: params.expiresAt,
      })
      .returning();
    return inserted;
  }

  async findLatestTokenForUser(
    userId: number,
    tokenHash: string
  ): Promise<ResetTokenRecord | null> {
    const [row] = await this.db
      .select()
      .from(passwordResetTokens)
      .where(
        and(
          eq(passwordResetTokens.userId, userId),
          eq(passwordResetTokens.tokenHash, tokenHash)
        )
      )
      .orderBy(desc(passwordResetTokens.createdAt), desc(passwordResetTokens.id))
      .limit(1);
    if (!row || !timingSafeEqualHex(row.tokenHash, tokenHash)) {
      timingSafeEqualHex(tokenHash, DUMMY_TOKEN_HASH);
      return null;
    }
    return row;
  }

  async recordFailedAttemptForUser(params: {
    userId: number;
    maxAttempts: number;
    now?: Date;
  }): Promise<{ attempts: number; invalidated: boolean }> {
    const effectiveNow = params.now ?? new Date();
    return this.db.transaction(async (tx) => {
      const activeTokens = await tx
        .select({
          id: passwordResetTokens.id,
          attemptCount: passwordResetTokens.attemptCount,
        })
        .from(passwordResetTokens)
        .where(
          and(
            eq(passwordResetTokens.userId, params.userId),
            isNull(passwordResetTokens.usedAt),
            gt(passwordResetTokens.expiresAt, effectiveNow)
          )
        )
        .for('update');

      let maxSeen = 0;
      let invalidated = false;
      for (const token of activeTokens) {
        const nextAttempts = token.attemptCount + 1;
        const shouldInvalidate = nextAttempts >= params.maxAttempts;
        await tx
          .update(passwordResetTokens)
          .set({
            attemptCount: nextAttempts,
            ...(shouldInvalidate ? { usedAt: effectiveNow } : {}),
          })
          .where(eq(passwordResetTokens.id, token.id));
        if (nextAttempts > maxSeen) maxSeen = nextAttempts;
        if (shouldInvalidate) invalidated = true;
      }

      return { attempts: maxSeen, invalidated };
    });
  }

  async consumeTokenAndUpdatePassword(params: {
    userId: number;
    tokenId: number;
    passwordHash: string;
    now?: Date;
    maxAttempts?: number;
  }): Promise<boolean> {
    const effectiveNow = params.now ?? new Date();
    const maxAttempts = params.maxAttempts ?? RESET_MAX_CONFIRM_FAILURES;

    return this.db.transaction(async (tx) => {
      const consumed = await tx
        .update(passwordResetTokens)
        .set({ usedAt: effectiveNow })
        .where(
          and(
            eq(passwordResetTokens.id, params.tokenId),
            eq(passwordResetTokens.userId, params.userId),
            isNull(passwordResetTokens.usedAt),
            gt(passwordResetTokens.expiresAt, effectiveNow),
            lt(passwordResetTokens.attemptCount, maxAttempts)
          )
        )
        .returning({ id: passwordResetTokens.id });

      if (consumed.length === 0) {
        return false;
      }

      await tx
        .update(users)
        .set({ passwordHash: params.passwordHash })
        .where(eq(users.id, params.userId));

      await tx
        .update(passwordResetTokens)
        .set({ usedAt: effectiveNow })
        .where(
          and(
            eq(passwordResetTokens.userId, params.userId),
            isNull(passwordResetTokens.usedAt)
          )
        );

      await tx
        .update(userSessions)
        .set({
          revokedAt: effectiveNow,
          revokedReason: 'PASSWORD_RESET',
          graceUntil: null,
        })
        .where(
          and(eq(userSessions.userId, params.userId), isNull(userSessions.revokedAt))
        );

      return true;
    });
  }
}

export const GENERIC_RESET_RESPONSE_MESSAGE =
  'If an account exists for that email address, password reset instructions have been sent.';

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export class PasswordResetService {
  private readonly repo: PasswordResetRepository;
  private readonly mailer: MailTransport;
  private readonly hashPasswordFn: (password: string) => string;
  private readonly nowFn: () => number;
  private readonly minResponseMs: number;
  readonly limiter: SharedRateLimiter;

  constructor(params: {
    repo: PasswordResetRepository;
    mailer: MailTransport;
    hashPasswordFn: (password: string) => string;
    limiter?: SharedRateLimiter;
    nowFn?: () => number;
    minResponseMs?: number;
  }) {
    this.repo = params.repo;
    this.mailer = params.mailer;
    this.hashPasswordFn = params.hashPasswordFn;
    this.limiter = params.limiter ?? new ResetRateLimiter({ nowFn: params.nowFn });
    this.nowFn = params.nowFn ?? (() => Date.now());
    this.minResponseMs =
      typeof params.minResponseMs === 'number'
        ? Math.max(0, params.minResponseMs)
        : params.nowFn
          ? 0
          : 25;
  }

  private async equalizeTiming(startedAtMs: number): Promise<void> {
    if (this.minResponseMs <= 0) return;
    const elapsed = performance.now() - startedAtMs;
    const jitter = crypto.randomInt(0, 12);
    const remaining = this.minResponseMs + jitter - elapsed;
    if (remaining > 0) {
      await sleepMs(remaining);
    }
  }

  async requestReset(params: {
    email: string;
    clientIp: string;
  }): Promise<{ message: string }> {
    const startedAtMs = performance.now();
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
    await this.limiter.checkAndRecord({
      key: `req:ip:${safeIp}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 12,
      message: 'Too many attempts. Please try again later.',
    });

    await this.limiter.checkAndRecord({
      key: `req:email:${normalizedEmail}`,
      windowMs: 60 * 60 * 1000,
      maxHits: 4,
      cooldownMs: 60 * 1000,
      message: 'Please wait at least 60 seconds before requesting another reset code.',
    });

    // Validate outbound transport availability in production before user lookup
    // so an unconfigured mail transport cannot selectively fail only on real accounts.
    if (isProductionRuntime() && !this.mailer.isConfigured) {
      throw new Error(
        'No outbound email transport configured (set RESEND_API_KEY, EMAIL_WEBHOOK_URL, or SMTP_HOST).'
      );
    }

    // Clear prior confirmation lockout unconditionally on every valid-email reset request
    // (protected by the 60s email cooldown above) so attackers cannot probe account
    // existence by checking whether requesting a reset lifted a confirm lockout.
    await this.limiter.clear(`confirm:fail:${normalizedEmail}`);

    const user = await this.repo.findUserByEmail(normalizedEmail);
    const resetCode = generateResetCode();
    const tokenHash = hashResetCode(resetCode);
    const nowDate = new Date(this.nowFn());

    if (!user || !user.isActive) {
      await this.equalizeTiming(startedAtMs);
      return { message: GENERIC_RESET_RESPONSE_MESSAGE };
    }

    const expiresAt = new Date(
      this.nowFn() + RESET_CODE_TTL_MINUTES * 60 * 1000
    );

    await this.repo.invalidateUnusedTokensForUser(user.id, nowDate);
    await this.repo.insertResetToken({
      userId: user.id,
      tokenHash,
      expiresAt,
    });

    await this.mailer.sendPasswordReset({
      to: user.email,
      fullName: user.fullName,
      resetCode,
      expiresInMinutes: RESET_CODE_TTL_MINUTES,
    });

    await this.equalizeTiming(startedAtMs);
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
    const safeIp = (params.clientIp || 'unknown').trim();

    await this.limiter.assertNotLocked({
      key: `confirm:ip:${safeIp}`,
      windowMs: 15 * 60 * 1000,
      maxFailures: 15,
      message: 'Too many attempts. Please try again later.',
    });

    if (isValidEmailFormat(normalizedEmail)) {
      await this.limiter.assertNotLocked({
        key: `confirm:fail:${normalizedEmail}`,
        windowMs: 15 * 60 * 1000,
        maxFailures: RESET_MAX_CONFIRM_FAILURES,
        message: 'Too many incorrect reset code attempts. Request a new reset code to continue.',
      });
    }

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

    const nowMs = this.nowFn();
    const nowDate = new Date(nowMs);
    const user = await this.repo.findUserByEmail(normalizedEmail);
    const tokenHash = hashResetCode(normalizedCode);
    const hasExpectedFormat = isValidResetCodeFormat(normalizedCode);

    const tokenRow =
      user && user.isActive && hasExpectedFormat
        ? await this.repo.findLatestTokenForUser(user.id, tokenHash)
        : null;

    if (!tokenRow) {
      timingSafeEqualHex(tokenHash, DUMMY_TOKEN_HASH);
    }

    const isHashMatched = Boolean(
      tokenRow && timingSafeEqualHex(tokenRow.tokenHash, tokenHash)
    );
    const isAlreadyUsed = Boolean(isHashMatched && tokenRow!.usedAt !== null);
    const isAttemptExhausted = Boolean(
      isHashMatched &&
        (tokenRow!.attemptCount ?? 0) >= RESET_MAX_CONFIRM_FAILURES
    );
    const isTokenExpired = Boolean(
      user &&
        user.isActive &&
        isHashMatched &&
        !isAlreadyUsed &&
        !isAttemptExhausted &&
        tokenRow!.expiresAt.getTime() <= nowMs
    );
    const isValidToken = Boolean(
      user &&
        user.isActive &&
        isHashMatched &&
        !isAlreadyUsed &&
        !isAttemptExhausted &&
        !isTokenExpired
    );

    if (!isValidToken) {
      let dbInvalidated = false;
      if (user && user.isActive && !isTokenExpired && this.repo.recordFailedAttemptForUser) {
        const dbAttempt = await this.repo.recordFailedAttemptForUser({
          userId: user.id,
          maxAttempts: RESET_MAX_CONFIRM_FAILURES,
          now: nowDate,
        });
        dbInvalidated = dbAttempt.invalidated;
      }

      await this.limiter.recordFailure({
        key: `confirm:ip:${safeIp}`,
        windowMs: 15 * 60 * 1000,
        maxFailures: 15,
      });
      const emailFailures = await this.limiter.recordFailure({
        key: `confirm:fail:${normalizedEmail}`,
        windowMs: 15 * 60 * 1000,
        maxFailures: RESET_MAX_CONFIRM_FAILURES,
      });

      if (emailFailures.locked || dbInvalidated) {
        if (user) {
          await this.repo.invalidateUnusedTokensForUser(user.id, nowDate);
        }
        throw new RateLimitError(
          'Too many incorrect reset code attempts. This reset code has been invalidated; request a new one.',
          Math.max(emailFailures.retryAfterSeconds || 15 * 60, 1)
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
    const consumed = await this.repo.consumeTokenAndUpdatePassword({
      userId: user!.id,
      tokenId: tokenRow!.id,
      passwordHash,
      now: nowDate,
      maxAttempts: RESET_MAX_CONFIRM_FAILURES,
    });

    if (consumed === false) {
      throw new ResetValidationError(
        'This reset code is invalid or has already been used.',
        400,
        AUTH_ERROR_CODES.INVALID_RESET_TOKEN,
        { code: 'This reset code is invalid or has already been used.' }
      );
    }

    await this.limiter.clear(`confirm:fail:${normalizedEmail}`);
    return { message: 'Password has been updated. You can now sign in.' };
  }
}
