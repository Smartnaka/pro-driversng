import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { eq, like } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import { passwordResetTokens, rateLimitBuckets, users, userSessions } from '../src/db/schema.ts';
import { hashPassword, verifyPassword } from '../src/server/auth.ts';
import { sendAuthError } from '../src/server/auth-errors.ts';
import type { MailTransport, ResetEmailPayload } from '../src/server/mailer.ts';
import {
  DrizzlePasswordResetRepository,
  GENERIC_RESET_RESPONSE_MESSAGE,
  generateResetCode,
  hashResetCode,
  isValidResetCodeFormat,
  normalizeResetCodeInput,
  PasswordResetService,
  RateLimitError,
  RESET_CODE_TTL_MINUTES,
  RESET_MAX_CONFIRM_FAILURES,
  RESET_TOKEN_BITS,
  RESET_TOKEN_BYTES,
  ResetRateLimiter,
  ResetValidationError,
  timingSafeEqualHex,
  verifyResetCodeHash,
  type PasswordResetRepository,
  type ResetTokenRecord,
  type ResetUserRecord,
} from '../src/server/password-reset.ts';
import { createPostgresRateLimiter, InMemoryRateLimitStore } from '../src/server/rate-limit.ts';

class ConcurrentSafeMemoryResetRepository implements PasswordResetRepository {
  users = new Map<string, ResetUserRecord & { passwordHash: string }>();
  tokens: ResetTokenRecord[] = [];
  private nextTokenId = 1;
  private lockQueue: Promise<void> = Promise.resolve();

  private withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.lockQueue.then(fn, fn);
    this.lockQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  seedUser(user: ResetUserRecord & { passwordHash?: string }) {
    this.users.set(user.email.toLowerCase(), {
      ...user,
      email: user.email.toLowerCase(),
      passwordHash: user.passwordHash ?? 'initial-hash',
    });
  }

  async findUserByEmail(email: string): Promise<ResetUserRecord | null> {
    const u = this.users.get(email.toLowerCase());
    if (!u) return null;
    return {
      id: u.id,
      email: u.email,
      fullName: u.fullName,
      isActive: u.isActive,
    };
  }

  async invalidateUnusedTokensForUser(userId: number, now: Date = new Date()): Promise<void> {
    await this.withLock(() => {
      for (const t of this.tokens) {
        if (t.userId === userId && t.usedAt === null) {
          t.usedAt = now;
        }
      }
    });
  }

  async insertResetToken(params: {
    userId: number;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<ResetTokenRecord> {
    return this.withLock(() => {
      const record: ResetTokenRecord = {
        id: this.nextTokenId++,
        userId: params.userId,
        tokenHash: params.tokenHash,
        attemptCount: 0,
        expiresAt: new Date(params.expiresAt),
        usedAt: null,
        createdAt: new Date(),
      };
      this.tokens.push(record);
      return { ...record };
    });
  }

  async findLatestTokenForUser(
    userId: number,
    tokenHash: string
  ): Promise<ResetTokenRecord | null> {
    const matching = this.tokens
      .filter((t) => t.userId === userId && timingSafeEqualHex(t.tokenHash, tokenHash))
      .sort((a, b) => b.id - a.id);
    return matching[0] ? { ...matching[0] } : null;
  }

  async recordFailedAttemptForUser(params: {
    userId: number;
    maxAttempts: number;
    now?: Date;
  }): Promise<{ attempts: number; invalidated: boolean }> {
    const now = params.now ?? new Date();
    return this.withLock(() => {
      let maxSeen = 0;
      let invalidated = false;
      for (const t of this.tokens) {
        if (
          t.userId === params.userId &&
          t.usedAt === null &&
          t.expiresAt.getTime() > now.getTime()
        ) {
          t.attemptCount = (t.attemptCount ?? 0) + 1;
          if (t.attemptCount >= params.maxAttempts) {
            t.usedAt = now;
            invalidated = true;
          }
          if (t.attemptCount > maxSeen) maxSeen = t.attemptCount;
        }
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
    const now = params.now ?? new Date();
    const maxAttempts = params.maxAttempts ?? RESET_MAX_CONFIRM_FAILURES;
    // Simulate async yield before entering serialized critical section to expose races
    await new Promise((resolve) => setTimeout(resolve, 4));
    return this.withLock(() => {
      const target = this.tokens.find(
        (t) =>
          t.id === params.tokenId &&
          t.userId === params.userId &&
          t.usedAt === null &&
          t.expiresAt.getTime() > now.getTime() &&
          (t.attemptCount ?? 0) < maxAttempts
      );
      if (!target) return false;
      for (const t of this.tokens) {
        if (t.userId === params.userId || t.id === params.tokenId) {
          t.usedAt = now;
        }
      }
      for (const u of this.users.values()) {
        if (u.id === params.userId) {
          u.passwordHash = params.passwordHash;
        }
      }
      return true;
    });
  }
}

class MemoryMailTransport implements MailTransport {
  readonly isConfigured: boolean;
  sent: ResetEmailPayload[] = [];

  constructor(isConfigured = true) {
    this.isConfigured = isConfigured;
  }

  async sendPasswordReset(payload: ResetEmailPayload): Promise<void> {
    this.sent.push(payload);
  }
}

test('1. Reset token generator produces >=128-bit unique CSPRNG tokens and keyed HMAC-SHA256 storage', () => {
  assert.ok(RESET_TOKEN_BYTES >= 16);
  assert.ok(RESET_TOKEN_BITS >= 128);

  const generated = new Set<string>();
  for (let i = 0; i < 100; i++) {
    const code = generateResetCode();
    assert.equal(isValidResetCodeFormat(code), true);
    const normalized = normalizeResetCodeInput(code);
    assert.equal(normalized.length, 32); // 32 hex chars = 128 bits
    assert.match(normalized, /^[0-9A-F]{32}$/);
    generated.add(normalized);
  }
  assert.equal(generated.size, 100);

  const sampleCode = generateResetCode();
  const normalized = normalizeResetCodeInput(sampleCode);
  const plainSha256 = crypto.createHash('sha256').update(normalized).digest('hex');
  const keyedHash = hashResetCode(sampleCode);

  assert.notEqual(keyedHash, sampleCode);
  assert.notEqual(keyedHash, normalized);
  assert.notEqual(keyedHash, plainSha256);
  assert.match(keyedHash, /^[0-9a-f]{64}$/);
  assert.equal(verifyResetCodeHash(sampleCode.toLowerCase().replaceAll('-', ' '), keyedHash), true);
  assert.equal(verifyResetCodeHash(generateResetCode(), keyedHash), false);

  const secretA = 'reset_secret_alpha_at_least_32_characters_long';
  const secretB = 'reset_secret_beta_at_least_32_characters_long_';
  const hashA = hashResetCode(sampleCode, secretA);
  const hashB = hashResetCode(sampleCode, secretB);
  assert.notEqual(hashA, hashB);
  assert.equal(verifyResetCodeHash(sampleCode, hashA, secretA), true);
  assert.equal(verifyResetCodeHash(sampleCode, hashA, secretB), false);
});

test('2. Expired tokens reject at exact TTL boundary without leaking existence on wrong codes', async () => {
  const repo = new ConcurrentSafeMemoryResetRepository();
  repo.seedUser({
    id: 10,
    email: 'driver@prodrivers.ng',
    fullName: 'Emeka Driver',
    isActive: true,
  });
  const mailer = new MemoryMailTransport();
  let fakeNow = 1_750_000_000_000;
  const limiter = new ResetRateLimiter({
    store: new InMemoryRateLimitStore(),
    nowFn: () => fakeNow,
  });
  const service = new PasswordResetService({
    repo,
    mailer,
    hashPasswordFn: (pw) => `hashed:${pw}`,
    limiter,
    nowFn: () => fakeNow,
  });

  await service.requestReset({ email: 'driver@prodrivers.ng', clientIp: '192.0.2.21' });
  const resetCode = mailer.sent[0].resetCode;

  // Wrong code on same account must NOT return RESET_TOKEN_EXPIRED after expiration
  fakeNow += RESET_CODE_TTL_MINUTES * 60 * 1000; // Exact expiry boundary (<= now)
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'driver@prodrivers.ng',
        code: generateResetCode(),
        newPassword: 'ValidPassword!1',
        confirmPassword: 'ValidPassword!1',
        clientIp: '192.0.2.21',
      }),
    (err: unknown) => err instanceof ResetValidationError && err.code === 'INVALID_RESET_TOKEN'
  );

  // Exact expired code returns RESET_TOKEN_EXPIRED and never modifies password
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'driver@prodrivers.ng',
        code: resetCode,
        newPassword: 'ValidPassword!1',
        confirmPassword: 'ValidPassword!1',
        clientIp: '192.0.2.21',
      }),
    (err: unknown) => err instanceof ResetValidationError && err.code === 'RESET_TOKEN_EXPIRED'
  );
  assert.equal(repo.users.get('driver@prodrivers.ng')?.passwordHash, 'initial-hash');
});

test('3. Token reuse and concurrent double-consume races permit strictly one password reset', async () => {
  const repo = new ConcurrentSafeMemoryResetRepository();
  repo.seedUser({
    id: 11,
    email: 'race@prodrivers.ng',
    fullName: 'Race Tester',
    isActive: true,
  });
  const mailer = new MemoryMailTransport();
  let fakeNow = 1_750_000_000_000;
  const limiter = new ResetRateLimiter({
    store: new InMemoryRateLimitStore(),
    nowFn: () => fakeNow,
  });
  const service = new PasswordResetService({
    repo,
    mailer,
    hashPasswordFn: (pw) => `hashed:${pw}`,
    limiter,
    nowFn: () => fakeNow,
  });

  await service.requestReset({ email: 'race@prodrivers.ng', clientIp: '192.0.2.30' });
  const code = mailer.sent[0].resetCode;

  // 8 simultaneous confirmations with the exact same valid token -> strictly 1 succeeds, 7 fail
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, idx) =>
      service
        .confirmReset({
          email: 'race@prodrivers.ng',
          code,
          newPassword: `RacedPass${idx}!A`,
          confirmPassword: `RacedPass${idx}!A`,
          clientIp: `198.51.100.${idx + 1}`,
        })
        .then((res) => ({ ok: true as const, res }))
        .catch((err: unknown) => ({ ok: false as const, err }))
    )
  );

  const successes = results.filter((r) => r.ok);
  const failures = results.filter((r) => !r.ok);
  assert.equal(successes.length, 1);
  assert.equal(failures.length, 7);
  for (const fail of failures) {
    assert.ok(fail.err instanceof ResetValidationError);
    assert.equal(fail.err.code, 'INVALID_RESET_TOKEN');
  }

  // Subsequent replay also fails
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'race@prodrivers.ng',
        code,
        newPassword: 'ReplayPassword!9',
        confirmPassword: 'ReplayPassword!9',
        clientIp: '198.51.100.99',
      }),
    (err: unknown) => err instanceof ResetValidationError && err.code === 'INVALID_RESET_TOKEN'
  );
});

test('4. Invalid, malformed, cross-account, and inactive-account reset tokens all reject safely', async () => {
  const repo = new ConcurrentSafeMemoryResetRepository();
  repo.seedUser({
    id: 21,
    email: 'alice@prodrivers.ng',
    fullName: 'Alice User',
    isActive: true,
  });
  repo.seedUser({
    id: 22,
    email: 'bob@prodrivers.ng',
    fullName: 'Bob User',
    isActive: true,
  });
  repo.seedUser({
    id: 23,
    email: 'disabled@prodrivers.ng',
    fullName: 'Disabled User',
    isActive: false,
  });
  const mailer = new MemoryMailTransport();
  let fakeNow = 1_750_000_000_000;
  const limiter = new ResetRateLimiter({
    store: new InMemoryRateLimitStore(),
    nowFn: () => fakeNow,
  });
  const service = new PasswordResetService({
    repo,
    mailer,
    hashPasswordFn: (pw) => `hashed:${pw}`,
    limiter,
    nowFn: () => fakeNow,
  });

  // Disabled account receives identical generic response and sends zero mail
  const disabledReq = await service.requestReset({
    email: 'disabled@prodrivers.ng',
    clientIp: '192.0.2.40',
  });
  assert.deepEqual(disabledReq, { message: GENERIC_RESET_RESPONSE_MESSAGE });
  assert.equal(mailer.sent.length, 0);

  await service.requestReset({ email: 'alice@prodrivers.ng', clientIp: '192.0.2.41' });
  const aliceCode = mailer.sent[0].resetCode;

  // Cross-account replay (Alice's token for Bob) fails
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'bob@prodrivers.ng',
        code: aliceCode,
        newPassword: 'StrongPassword!1',
        confirmPassword: 'StrongPassword!1',
        clientIp: '192.0.2.42',
      }),
    (err: unknown) => err instanceof ResetValidationError && err.code === 'INVALID_RESET_TOKEN'
  );

  // Malformed / short code fails cleanly with INVALID_RESET_TOKEN (and records an attempt!)
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'alice@prodrivers.ng',
        code: '1234',
        newPassword: 'StrongPassword!1',
        confirmPassword: 'StrongPassword!1',
        clientIp: '192.0.2.43',
      }),
    (err: unknown) => err instanceof ResetValidationError && err.code === 'INVALID_RESET_TOKEN'
  );
  assert.equal(repo.tokens[0].attemptCount, 1);

  // Inactive account confirm fails with INVALID_RESET_TOKEN
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'disabled@prodrivers.ng',
        code: generateResetCode(),
        newPassword: 'StrongPassword!1',
        confirmPassword: 'StrongPassword!1',
        clientIp: '192.0.2.44',
      }),
    (err: unknown) => err instanceof ResetValidationError && err.code === 'INVALID_RESET_TOKEN'
  );
});

test('5. Brute-force protection invalidates token at DB layer across rotating IPs and prevents post-window redemption', async () => {
  const repo = new ConcurrentSafeMemoryResetRepository();
  repo.seedUser({
    id: 31,
    email: 'brute@prodrivers.ng',
    fullName: 'Target Account',
    isActive: true,
  });
  const mailer = new MemoryMailTransport();
  let fakeNow = 1_750_000_000_000;
  const limiter = new ResetRateLimiter({
    store: new InMemoryRateLimitStore(),
    nowFn: () => fakeNow,
  });
  const service = new PasswordResetService({
    repo,
    mailer,
    hashPasswordFn: (pw) => `hashed:${pw}`,
    limiter,
    nowFn: () => fakeNow,
  });

  await service.requestReset({ email: 'brute@prodrivers.ng', clientIp: '198.51.100.1' });
  const realCode = mailer.sent[0].resetCode;

  // Attacker rotates IP on every attempt
  for (let i = 1; i <= RESET_MAX_CONFIRM_FAILURES - 1; i++) {
    await assert.rejects(
      () =>
        service.confirmReset({
          email: 'brute@prodrivers.ng',
          code: '0000-0000-0000-0000',
          newPassword: 'AttackerPassword1!',
          confirmPassword: 'AttackerPassword1!',
          clientIp: `203.0.113.${i}`,
        }),
      (err: unknown) => err instanceof ResetValidationError && err.code === 'INVALID_RESET_TOKEN'
    );
    assert.equal(repo.tokens[0].attemptCount, i);
    assert.equal(repo.tokens[0].usedAt, null);
  }

  // 5th attempt hits DB limit + email lockout -> token permanently marked used in DB
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'brute@prodrivers.ng',
        code: generateResetCode(),
        newPassword: 'AttackerPassword1!',
        confirmPassword: 'AttackerPassword1!',
        clientIp: '203.0.113.99',
      }),
    (err: unknown) => err instanceof RateLimitError && err.statusCode === 429
  );
  assert.equal(repo.tokens[0].attemptCount, RESET_MAX_CONFIRM_FAILURES);
  assert.notEqual(repo.tokens[0].usedAt, null);

  // Even after the 15-minute rate-limit window expires (if TTL had been longer or limiter cleared),
  // the burned token cannot be redeemed.
  await limiter.clear('confirm:fail:brute@prodrivers.ng');
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'brute@prodrivers.ng',
        code: realCode,
        newPassword: 'LegitPassword1!',
        confirmPassword: 'LegitPassword1!',
        clientIp: '203.0.113.200',
      }),
    (err: unknown) => err instanceof ResetValidationError && err.code === 'INVALID_RESET_TOKEN'
  );
});

test('6. Anti-enumeration: identical requestReset/confirmReset responses, lockout-clear parity, and prod mailer pre-check', async () => {
  const repo = new ConcurrentSafeMemoryResetRepository();
  repo.seedUser({
    id: 41,
    email: 'exists@prodrivers.ng',
    fullName: 'Real User',
    isActive: true,
  });
  const mailer = new MemoryMailTransport();
  let fakeNow = 1_750_000_000_000;
  const limiter = new ResetRateLimiter({
    store: new InMemoryRateLimitStore(),
    nowFn: () => fakeNow,
  });
  const service = new PasswordResetService({
    repo,
    mailer,
    hashPasswordFn: (pw) => `hashed:${pw}`,
    limiter,
    nowFn: () => fakeNow,
  });

  // Trigger 5 failed confirms on BOTH existing and non-existing email -> BOTH must return 429 on 5th!
  for (const targetEmail of ['exists@prodrivers.ng', 'missing@prodrivers.ng']) {
    for (let i = 0; i < RESET_MAX_CONFIRM_FAILURES - 1; i++) {
      await assert.rejects(
        () =>
          service.confirmReset({
            email: targetEmail,
            code: generateResetCode(),
            newPassword: 'Password123!',
            confirmPassword: 'Password123!',
            clientIp: `198.51.100.${i + 10}`,
          }),
        (err: unknown) => err instanceof ResetValidationError && err.code === 'INVALID_RESET_TOKEN'
      );
    }
    await assert.rejects(
      () =>
        service.confirmReset({
          email: targetEmail,
          code: generateResetCode(),
          newPassword: 'Password123!',
          confirmPassword: 'Password123!',
          clientIp: '198.51.100.88',
        }),
      (err: unknown) => err instanceof RateLimitError && err.statusCode === 429
    );
  }

  // Calling requestReset on both must behave identically (including clearing confirm:fail lockout parity)
  const reqExists = await service.requestReset({
    email: 'exists@prodrivers.ng',
    clientIp: '198.51.100.1',
  });
  const reqMissing = await service.requestReset({
    email: 'missing@prodrivers.ng',
    clientIp: '198.51.100.2',
  });
  assert.deepEqual(reqExists, reqMissing);

  // Confirm status after requestReset must also be identical (400 INVALID_RESET_TOKEN for both)
  const nextConfirmExists = await service
    .confirmReset({
      email: 'exists@prodrivers.ng',
      code: generateResetCode(),
      newPassword: 'Password123!',
      confirmPassword: 'Password123!',
      clientIp: '198.51.100.3',
    })
    .catch((e) => e);
  const nextConfirmMissing = await service
    .confirmReset({
      email: 'missing@prodrivers.ng',
      code: generateResetCode(),
      newPassword: 'Password123!',
      confirmPassword: 'Password123!',
      clientIp: '198.51.100.4',
    })
    .catch((e) => e);

  assert.equal((nextConfirmExists as ResetValidationError).code, 'INVALID_RESET_TOKEN');
  assert.equal((nextConfirmMissing as ResetValidationError).code, 'INVALID_RESET_TOKEN');
  assert.equal(
    (nextConfirmExists as ResetValidationError).message,
    (nextConfirmMissing as ResetValidationError).message
  );

  // Production unconfigured mailer fails uniformly before checking whether email exists
  const prevNodeEnv = process.env.NODE_ENV;
  const prevSecret = process.env.AUTH_SESSION_SECRET;
  try {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_SESSION_SECRET = 'prod_secret_at_least_32_characters_long_987654';
    const unconfiguredService = new PasswordResetService({
      repo,
      mailer: new MemoryMailTransport(false),
      hashPasswordFn: (pw) => `hashed:${pw}`,
      limiter: new ResetRateLimiter({ store: new InMemoryRateLimitStore(), nowFn: () => fakeNow }),
      nowFn: () => fakeNow,
    });
    await assert.rejects(
      () => unconfiguredService.requestReset({ email: 'missing@prodrivers.ng', clientIp: '192.0.2.99' }),
      /No outbound email transport configured/
    );
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevSecret === undefined) delete process.env.AUTH_SESSION_SECRET;
    else process.env.AUTH_SESSION_SECRET = prevSecret;
  }
});

test('7. HTTP integration & Drizzle PostgreSQL integration: attempt tracking, atomic consumption, and session revocation', async () => {
  const uniqueSuffix = `${Date.now()}_${crypto.randomInt(1000, 9999)}`;
  const testEmail = `pwreset_pg_${uniqueSuffix}@example.com`;
  const ratePrefix = `test_pwreset_${uniqueSuffix}`;
  const mailer = new MemoryMailTransport();

  const [insertedUser] = await db
    .insert(users)
    .values({
      uid: `uid_pw_${uniqueSuffix}`,
      email: testEmail,
      fullName: 'Postgres Reset Tester',
      passwordHash: hashPassword('OldPassword123!'),
      role: 'CUSTOMER',
      isActive: true,
    })
    .returning();

  // Seed an active user session that MUST be revoked upon password reset
  const sessionId = `sess_pw_${uniqueSuffix}`;
  await db.insert(userSessions).values({
    sessionId,
    userId: insertedUser.id,
    tokenHash: crypto.createHash('sha256').update(`token_${uniqueSuffix}`).digest('hex'),
    authMethod: 'PASSWORD',
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    idleExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });

  let fakeNow = Date.now();
  const repo = new DrizzlePasswordResetRepository(db);
  const limiter = createPostgresRateLimiter({
    keyPrefix: ratePrefix,
    nowFn: () => fakeNow,
  });
  const resetService = new PasswordResetService({
    repo,
    mailer,
    hashPasswordFn: hashPassword,
    limiter,
    nowFn: () => fakeNow,
    minResponseMs: 0,
  });

  const app = express();
  app.use(express.json());
  app.post('/api/auth/password-reset/request', async (req, res) => {
    try {
      const result = await resetService.requestReset({
        email: req.body?.email ?? '',
        clientIp: req.header('x-forwarded-for') || '127.0.0.1',
      });
      res.json(result);
    } catch (err) {
      if (err instanceof RateLimitError) {
        return sendAuthError(res, {
          code: err.code,
          message: err.message,
          statusCode: err.statusCode,
          retryAfterSeconds: err.retryAfterSeconds,
        });
      }
      if (err instanceof ResetValidationError) {
        return sendAuthError(res, {
          code: err.code,
          message: err.message,
          statusCode: err.statusCode,
          fieldErrors: err.fieldErrors,
        });
      }
      res.status(500).json({ success: false });
    }
  });
  app.post('/api/auth/password-reset/confirm', async (req, res) => {
    try {
      const result = await resetService.confirmReset({
        email: req.body?.email ?? '',
        code: req.body?.code ?? '',
        newPassword: req.body?.newPassword ?? '',
        confirmPassword: req.body?.confirmPassword,
        clientIp: req.header('x-forwarded-for') || '127.0.0.1',
      });
      res.json(result);
    } catch (err) {
      if (err instanceof RateLimitError) {
        return sendAuthError(res, {
          code: err.code,
          message: err.message,
          statusCode: err.statusCode,
          retryAfterSeconds: err.retryAfterSeconds,
        });
      }
      if (err instanceof ResetValidationError) {
        return sendAuthError(res, {
          code: err.code,
          message: err.message,
          statusCode: err.statusCode,
          fieldErrors: err.fieldErrors,
        });
      }
      res.status(500).json({ success: false });
    }
  });

  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Request reset -> persisted in password_reset_tokens with HMAC hash
    const reqResp = await fetch(`${baseUrl}/api/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.10' },
      body: JSON.stringify({ email: testEmail }),
    });
    assert.equal(reqResp.status, 200);
    assert.equal(mailer.sent.length, 1);
    const firstCode = mailer.sent[0].resetCode;

    const [firstRow] = await db
      .select()
      .from(passwordResetTokens)
      .where(eq(passwordResetTokens.userId, insertedUser.id));
    assert.ok(firstRow);
    assert.equal(firstRow.attemptCount, 0);
    assert.equal(firstRow.tokenHash, hashResetCode(firstCode));

    // 5 wrong confirms across rotating IPs -> DB attempt_count reaches 5 & marks token used
    for (let i = 0; i < 4; i++) {
      const badResp = await fetch(`${baseUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': `203.0.113.${i + 1}`,
        },
        body: JSON.stringify({
          email: testEmail,
          code: generateResetCode(),
          newPassword: 'TempPassword1!',
          confirmPassword: 'TempPassword1!',
        }),
      });
      assert.equal(badResp.status, 400);
    }
    const fifthResp = await fetch(`${baseUrl}/api/auth/password-reset/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.5' },
      body: JSON.stringify({
        email: testEmail,
        code: generateResetCode(),
        newPassword: 'TempPassword1!',
        confirmPassword: 'TempPassword1!',
      }),
    });
    assert.equal(fifthResp.status, 429);

    const [burnedRow] = await db
      .select()
      .from(passwordResetTokens)
      .where(eq(passwordResetTokens.id, firstRow.id));
    assert.equal(burnedRow.attemptCount, 5);
    assert.notEqual(burnedRow.usedAt, null);

    // Advance past 60s cooldown and request a fresh token
    fakeNow += 65_000;
    const req2Resp = await fetch(`${baseUrl}/api/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.11' },
      body: JSON.stringify({ email: testEmail }),
    });
    assert.equal(req2Resp.status, 200);
    assert.equal(mailer.sent.length, 2);
    const secondCode = mailer.sent[1].resetCode;

    // Concurrent race against real PostgreSQL with the valid second code -> strictly 1 succeeds!
    const concurrentResps = await Promise.all(
      Array.from({ length: 4 }, (_, idx) =>
        fetch(`${baseUrl}/api/auth/password-reset/confirm`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-for': `198.51.100.${50 + idx}`,
          },
          body: JSON.stringify({
            email: testEmail,
            code: secondCode,
            newPassword: 'FinalStrongPassword1!',
            confirmPassword: 'FinalStrongPassword1!',
          }),
        })
      )
    );
    const okCount = concurrentResps.filter((r) => r.status === 200).length;
    const rejectedCount = concurrentResps.filter((r) => r.status === 400).length;
    assert.equal(okCount, 1);
    assert.equal(rejectedCount, 3);

    // Verify user password updated & active user_sessions revoked in DB
    const [updatedUser] = await db
      .select()
      .from(users)
      .where(eq(users.id, insertedUser.id));
    assert.equal(verifyPassword('FinalStrongPassword1!', updatedUser.passwordHash ?? ''), true);

    const [sessionRow] = await db
      .select()
      .from(userSessions)
      .where(eq(userSessions.sessionId, sessionId));
    assert.notEqual(sessionRow.revokedAt, null);
    assert.equal(sessionRow.revokedReason, 'PASSWORD_RESET');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.delete(users).where(eq(users.id, insertedUser.id));
    await db.delete(rateLimitBuckets).where(like(rateLimitBuckets.key, `${ratePrefix}:%`));
  }
});

test('8. Migration 0005 and schema enforce attempt_count and lookup indexes', () => {
  const migrationPath = path.resolve('drizzle/0005_password_reset_hardening.sql');
  assert.equal(fs.existsSync(migrationPath), true);
  const sqlText = fs.readFileSync(migrationPath, 'utf8');
  assert.match(sqlText, /attempt_count INTEGER NOT NULL DEFAULT 0/i);
  assert.match(sqlText, /chk_password_reset_tokens_attempt_count_non_negative/i);
  assert.match(sqlText, /idx_password_reset_tokens_user_hash/i);
});
