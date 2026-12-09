import crypto from 'node:crypto';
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
  readonly retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds: number) {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterSeconds));
  }
}

export class ResetValidationError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'ResetValidationError';
    this.statusCode = statusCode;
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
  readonly limiter: ResetRateLimiter;

  constructor(params: {
    repo: PasswordResetRepository;
    mailer: MailTransport;
    hashPasswordFn: (password: string) => string;
    limiter?: ResetRateLimiter;
  }) {
    this.repo = params.repo;
    this.mailer = params.mailer;
    this.hashPasswordFn = params.hashPasswordFn;
    this.limiter = params.limiter ?? new ResetRateLimiter();
  }

  async requestReset(params: {
    email: string;
    clientIp: string;
  }): Promise<{ message: string }> {
    const normalizedEmail = String(params.email || '').trim().toLowerCase();
    if (!normalizedEmail || !normalizedEmail.includes('@') || normalizedEmail.length > 254) {
      throw new ResetValidationError('Valid email address is required.', 400);
    }

    const safeIp = (params.clientIp || 'unknown').trim();

    // Enforce IP & per-email throttling unconditionally before querying DB
    // so response timing / 429 behavior cannot enumerate whether an email exists.
    this.limiter.checkAndRecord({
      key: `req:ip:${safeIp}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 12,
      message: 'Too many password reset requests from this network. Please wait before trying again.',
    });

    this.limiter.checkAndRecord({
      key: `req:email:${normalizedEmail}`,
      windowMs: 60 * 60 * 1000,
      maxHits: 4,
      cooldownMs: 60 * 1000,
      message: 'Please wait at least 60 seconds before requesting another reset code for this email.',
    });

    const user = await this.repo.findUserByEmail(normalizedEmail);
    if (!user || !user.isActive) {
      return { message: GENERIC_RESET_RESPONSE_MESSAGE };
    }

    const resetCode = generateResetCode();
    const tokenHash = hashResetCode(resetCode);
    const expiresAt = new Date(Date.now() + RESET_CODE_TTL_MINUTES * 60 * 1000);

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
    clientIp: string;
  }): Promise<{ message: string }> {
    const normalizedEmail = String(params.email || '').trim().toLowerCase();
    const normalizedCode = normalizeResetCodeInput(params.code);
    const newPassword = String(params.newPassword || '');

    if (
      !normalizedEmail ||
      !normalizedEmail.includes('@') ||
      !normalizedCode ||
      newPassword.length < 8
    ) {
      throw new ResetValidationError(
        'Email, reset code, and a new password (8+ characters) are required.',
        400
      );
    }

    const safeIp = (params.clientIp || 'unknown').trim();

    this.limiter.assertNotLocked({
      key: `confirm:ip:${safeIp}`,
      windowMs: 15 * 60 * 1000,
      maxFailures: 15,
      message: 'Too many failed reset attempts from this network. Please try again later.',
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

    if (
      !user ||
      !user.isActive ||
      !tokenRow ||
      tokenRow.usedAt !== null ||
      tokenRow.expiresAt.getTime() < Date.now()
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
      throw new ResetValidationError('Invalid or expired reset code.', 400);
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
