import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { hashPassword, verifyPassword } from '../src/server/auth.ts';
import { AUTH_ERROR_CODES, AuthAppError, sendAuthError } from '../src/server/auth-errors.ts';
import {
  LOGIN_MAX_IP_ATTEMPTS,
  LoginAttemptService,
  type LoginUserRecord,
} from '../src/server/login.ts';
import type { MailTransport, ResetEmailPayload } from '../src/server/mailer.ts';
import {
  PasswordResetService,
  type PasswordResetRepository,
  type ResetTokenRecord,
  type ResetUserRecord,
} from '../src/server/password-reset.ts';
import {
  createPostgresRateLimiter,
  createRateLimitMiddleware,
  PostgresRateLimitStore,
  RateLimitError,
  type PostgresRateLimitExecutor,
  type PostgresRateLimitTx,
  type RateLimitBucketRow,
} from '../src/server/rate-limit.ts';

class AsyncMutex {
  private locked = false;
  private queue: Array<() => void> = [];

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.locked) {
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    } else {
      this.locked = true;
    }

    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) {
        next();
      } else {
        this.locked = false;
      }
    }
  }
}

/**
 * Simulates a shared PostgreSQL database accessed concurrently by multiple
 * independent Vercel serverless instances, including row-level `FOR UPDATE`
 * locking and realistic async network latency between query statements.
 */
class SharedSimulatedPostgresExecutor implements PostgresRateLimitExecutor {
  rows = new Map<string, RateLimitBucketRow>();
  private rowMutexes = new Map<string, AsyncMutex>();
  private insertMutex = new AsyncMutex();
  private readonly ioDelayMs: number;
  shouldFailWith: Error | null = null;
  transactionCount = 0;

  constructor(options?: { ioDelayMs?: number }) {
    this.ioDelayMs = options?.ioDelayMs ?? 4;
  }

  private async delay() {
    if (this.ioDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.ioDelayMs));
    }
  }

  private getRowMutex(key: string): AsyncMutex {
    let mutex = this.rowMutexes.get(key);
    if (!mutex) {
      mutex = new AsyncMutex();
      this.rowMutexes.set(key, mutex);
    }
    return mutex;
  }

  async transaction<T>(fn: (tx: PostgresRateLimitTx) => Promise<T>): Promise<T> {
    if (this.shouldFailWith) throw this.shouldFailWith;
    this.transactionCount += 1;

    let lockedKey: string | null = null;
    const heldReleases: Array<() => void> = [];

    const acquireKeyLock = async (key: string) => {
      if (lockedKey === key) return;
      const mutex = this.getRowMutex(key);
      await new Promise<void>((resolveOuter) => {
        void mutex.run(async () => {
          await new Promise<void>((releaseLock) => {
            heldReleases.push(releaseLock);
            lockedKey = key;
            resolveOuter();
          });
        });
      });
    };

    const tx: PostgresRateLimitTx = {
      ensureBucket: async ({ key, windowStart, lastHitAt, expiresAt }) => {
        await this.delay();
        await this.insertMutex.run(async () => {
          if (!this.rows.has(key)) {
            this.rows.set(key, {
              key,
              hits: 0,
              timestamps: [],
              windowStart: new Date(windowStart),
              lastHitAt: new Date(lastHitAt),
              expiresAt: new Date(expiresAt),
            });
          }
        });
      },
      lockBucketForUpdate: async (key: string) => {
        await acquireKeyLock(key);
        await this.delay();
        const row = this.rows.get(key);
        if (!row) return null;
        return {
          ...row,
          timestamps: [...row.timestamps],
          windowStart: new Date(row.windowStart),
          lastHitAt: new Date(row.lastHitAt),
          expiresAt: new Date(row.expiresAt),
        };
      },
      saveBucket: async ({ key, hits, timestamps, windowStart, lastHitAt, expiresAt }) => {
        await this.delay();
        this.rows.set(key, {
          key,
          hits,
          timestamps: [...timestamps],
          windowStart: new Date(windowStart),
          lastHitAt: new Date(lastHitAt),
          expiresAt: new Date(expiresAt),
        });
      },
    };

    try {
      return await fn(tx);
    } finally {
      for (const release of heldReleases) {
        release();
      }
    }
  }

  async readBucket(key: string): Promise<RateLimitBucketRow | null> {
    if (this.shouldFailWith) throw this.shouldFailWith;
    await this.delay();
    const row = this.rows.get(key);
    if (!row) return null;
    return {
      ...row,
      timestamps: [...row.timestamps],
      windowStart: new Date(row.windowStart),
      lastHitAt: new Date(row.lastHitAt),
      expiresAt: new Date(row.expiresAt),
    };
  }

  async deleteBucket(key: string): Promise<void> {
    if (this.shouldFailWith) throw this.shouldFailWith;
    await this.delay();
    this.rows.delete(key);
  }

  async deleteExpiredBuckets(cutoff: Date, limit: number): Promise<number> {
    if (this.shouldFailWith) throw this.shouldFailWith;
    let deleted = 0;
    for (const [key, row] of this.rows.entries()) {
      if (row.expiresAt.getTime() < cutoff.getTime()) {
        this.rows.delete(key);
        deleted += 1;
        if (deleted >= limit) break;
      }
    }
    return deleted;
  }
}

class SharedResetRepository implements PasswordResetRepository {
  users = new Map<string, ResetUserRecord & { passwordHash: string }>();
  tokens: ResetTokenRecord[] = [];
  private nextTokenId = 1;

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
    return { id: u.id, email: u.email, fullName: u.fullName, isActive: u.isActive };
  }

  async invalidateUnusedTokensForUser(userId: number, now: Date = new Date()): Promise<void> {
    for (const t of this.tokens) {
      if (t.userId === userId && t.usedAt === null) t.usedAt = now;
    }
  }

  async insertResetToken(params: {
    userId: number;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<ResetTokenRecord> {
    const rec: ResetTokenRecord = {
      id: this.nextTokenId++,
      userId: params.userId,
      tokenHash: params.tokenHash,
      attemptCount: 0,
      expiresAt: params.expiresAt,
      usedAt: null,
      createdAt: new Date(),
    };
    this.tokens.push(rec);
    return rec;
  }

  async findLatestTokenForUser(
    userId: number,
    tokenHash: string
  ): Promise<ResetTokenRecord | null> {
    for (let i = this.tokens.length - 1; i >= 0; i--) {
      const t = this.tokens[i];
      if (t.userId === userId && t.tokenHash === tokenHash) return t;
    }
    return null;
  }

  async recordFailedAttemptForUser(params: {
    userId: number;
    maxAttempts: number;
    now?: Date;
  }): Promise<{ attempts: number; invalidated: boolean }> {
    const now = params.now ?? new Date();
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
  }

  async consumeTokenAndUpdatePassword(params: {
    userId: number;
    tokenId: number;
    passwordHash: string;
    now?: Date;
    maxAttempts?: number;
  }): Promise<boolean> {
    const now = params.now ?? new Date();
    const maxAttempts = params.maxAttempts ?? 5;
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
      if (u.id === params.userId) u.passwordHash = params.passwordHash;
    }
    return true;
  }
}

class MemoryMailTransport implements MailTransport {
  readonly isConfigured = true;
  sent: ResetEmailPayload[] = [];
  async sendPasswordReset(payload: ResetEmailPayload): Promise<void> {
    this.sent.push(payload);
  }
}

async function withExpressApp<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = app.listen(0);
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Distributed PostgreSQL rate limiter enforces exact quota across concurrent multi-instance bursts and cold starts', async () => {
  const pgExecutor = new SharedSimulatedPostgresExecutor({ ioDelayMs: 5 });
  let fakeNow = 1_700_000_000_000;

  // Two independent serverless instances sharing one PostgreSQL backend
  const instanceA = createPostgresRateLimiter({
    executor: pgExecutor,
    keyPrefix: 'auth:register',
    nowFn: () => fakeNow,
  });
  const instanceB = createPostgresRateLimiter({
    executor: pgExecutor,
    keyPrefix: 'auth:register',
    nowFn: () => fakeNow,
  });

  // Fire 20 parallel requests alternating between Instance A and Instance B for a limit of 12
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => {
      const limiter = i % 2 === 0 ? instanceA : instanceB;
      return limiter
        .checkAndRecord({
          key: 'register:ip:198.51.100.10',
          windowMs: 15 * 60 * 1000,
          maxHits: 12,
          message: 'Too many attempts. Please try again later.',
        })
        .then(() => ({ allowed: true as const }))
        .catch((err: unknown) => ({ allowed: false as const, err }));
    })
  );

  const allowedCount = results.filter((r) => r.allowed).length;
  const rejected = results.filter((r) => !r.allowed);
  assert.equal(allowedCount, 12);
  assert.equal(rejected.length, 8);
  for (const r of rejected) {
    assert.ok(r.err instanceof RateLimitError);
    assert.equal(r.err.statusCode, 429);
    assert.ok(r.err.retryAfterSeconds >= 1);
  }

  // Simulate Vercel cold start: discard A & B and boot a fresh Instance C
  const coldStartInstanceC = createPostgresRateLimiter({
    executor: pgExecutor,
    keyPrefix: 'auth:register',
    nowFn: () => fakeNow,
  });

  await assert.rejects(
    () =>
      coldStartInstanceC.checkAndRecord({
        key: 'register:ip:198.51.100.10',
        windowMs: 15 * 60 * 1000,
        maxHits: 12,
        message: 'Too many attempts. Please try again later.',
      }),
    (err: unknown) => err instanceof RateLimitError && err.statusCode === 429
  );

  // Advance clock past window expiration -> fresh request succeeds and expired cleanup removes stale row
  fakeNow += 15 * 60 * 1000 + 5_000;
  await coldStartInstanceC.checkAndRecord({
    key: 'register:ip:198.51.100.10',
    windowMs: 15 * 60 * 1000,
    maxHits: 12,
    message: 'Too many attempts. Please try again later.',
  });

  // Also test expired pruning after grace period on an unused key
  await coldStartInstanceC.checkAndRecord({
    key: 'register:ip:203.0.113.99',
    windowMs: 1_000,
    maxHits: 5,
    message: 'Too many attempts.',
  });
  fakeNow += 120_000;
  const store = new PostgresRateLimitStore({ executor: pgExecutor });
  const deleted = await store.pruneExpired(fakeNow, 100);
  assert.equal(deleted, 1);
  assert.equal(pgExecutor.rows.has('auth:register:register:ip:203.0.113.99'), false);
});

test('Concurrent login brute-force across instances persists lockout across cold starts and handles IP bursts', async () => {
  const pgExecutor = new SharedSimulatedPostgresExecutor({ ioDelayMs: 4 });
  let fakeNow = 1_700_000_000_000;

  const usersByEmail = new Map<string, LoginUserRecord>([
    [
      'driver@prodrivers.ng',
      {
        id: 10,
        uid: 'local_10',
        email: 'driver@prodrivers.ng',
        role: 'DRIVER',
        passwordHash: hashPassword('StrongDriverPass1'),
        isActive: true,
      },
    ],
  ]);

  const serviceA = new LoginAttemptService(
    createPostgresRateLimiter({
      executor: pgExecutor,
      keyPrefix: 'auth:login',
      nowFn: () => fakeNow,
    })
  );
  const serviceB = new LoginAttemptService(
    createPostgresRateLimiter({
      executor: pgExecutor,
      keyPrefix: 'auth:login',
      nowFn: () => fakeNow,
    })
  );

  // Fire 10 simultaneous wrong-password logins across Instance A & B (lockout at 5 failures)
  const burst = await Promise.all(
    Array.from({ length: 10 }, (_, i) => {
      const svc = i % 2 === 0 ? serviceA : serviceB;
      return svc
        .authenticate({
          email: 'driver@prodrivers.ng',
          password: 'WrongPassword123',
          clientIp: `192.0.2.${i + 1}`,
          findUserByEmail: async (email) => usersByEmail.get(email) ?? null,
          verifyPasswordFn: verifyPassword,
        })
        .catch((err: unknown) => err);
    })
  );

  const lockouts = burst.filter(
    (err) => err instanceof AuthAppError && err.code === AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS
  );
  assert.ok(lockouts.length >= 6, `Expected at least 6 lockouts, got ${lockouts.length}`);

  // Cold-start Instance C still rejects even the real password while locked out
  const coldStartServiceC = new LoginAttemptService(
    createPostgresRateLimiter({
      executor: pgExecutor,
      keyPrefix: 'auth:login',
      nowFn: () => fakeNow,
    })
  );
  await assert.rejects(
    () =>
      coldStartServiceC.authenticate({
        email: 'driver@prodrivers.ng',
        password: 'StrongDriverPass1',
        clientIp: '192.0.2.250',
        findUserByEmail: async (email) => usersByEmail.get(email) ?? null,
        verifyPasswordFn: verifyPassword,
      }),
    (err: unknown) =>
      (err instanceof RateLimitError ||
        (err instanceof AuthAppError && err.code === AUTH_ERROR_CODES.TOO_MANY_ATTEMPTS)) &&
      err.statusCode === 429
  );

  // Concurrent IP flood across distinct emails enforces LOGIN_MAX_IP_ATTEMPTS (25)
  const ipFloodResults = await Promise.all(
    Array.from({ length: LOGIN_MAX_IP_ATTEMPTS + 10 }, (_, i) => {
      const svc = i % 2 === 0 ? serviceA : serviceB;
      return svc
        .authenticate({
          email: `probe${i}@prodrivers.ng`,
          password: 'SomePassword1',
          clientIp: '203.0.113.77',
          findUserByEmail: async () => null,
          verifyPasswordFn: verifyPassword,
        })
        .catch((err: unknown) => err);
    })
  );
  const ipThrottled = ipFloodResults.filter(
    (err) => err instanceof RateLimitError && err.statusCode === 429
  );
  assert.equal(ipThrottled.length, 10);
});

test('Concurrent password reset cooldown and confirmation lockout synchronize across instances', async () => {
  const pgExecutor = new SharedSimulatedPostgresExecutor({ ioDelayMs: 4 });
  const repo = new SharedResetRepository();
  repo.seedUser({
    id: 22,
    email: 'owner@prodrivers.ng',
    fullName: 'Fleet Partner',
    isActive: true,
  });
  const mailer = new MemoryMailTransport();
  let fakeNow = 1_700_000_000_000;

  const resetA = new PasswordResetService({
    repo,
    mailer,
    hashPasswordFn: hashPassword,
    limiter: createPostgresRateLimiter({
      executor: pgExecutor,
      keyPrefix: 'auth:pwreset',
      nowFn: () => fakeNow,
    }),
    nowFn: () => fakeNow,
  });
  const resetB = new PasswordResetService({
    repo,
    mailer,
    hashPasswordFn: hashPassword,
    limiter: createPostgresRateLimiter({
      executor: pgExecutor,
      keyPrefix: 'auth:pwreset',
      nowFn: () => fakeNow,
    }),
    nowFn: () => fakeNow,
  });

  // 10 simultaneous reset requests across Instance A & B -> strictly 1 email sent, 9 throttled
  const reqResults = await Promise.all(
    Array.from({ length: 10 }, (_, i) => {
      const svc = i % 2 === 0 ? resetA : resetB;
      return svc
        .requestReset({
          email: 'owner@prodrivers.ng',
          clientIp: `198.51.100.${i + 10}`,
        })
        .then(() => ({ ok: true as const }))
        .catch((err: unknown) => ({ ok: false as const, err }));
    })
  );
  assert.equal(reqResults.filter((r) => r.ok).length, 1);
  assert.equal(reqResults.filter((r) => !r.ok).length, 9);
  assert.equal(mailer.sent.length, 1);

  const realCode = mailer.sent[0].resetCode;

  // 8 parallel wrong confirm attempts across Instance A & B -> locks out & invalidates token
  const confirmResults = await Promise.all(
    Array.from({ length: 8 }, (_, i) => {
      const svc = i % 2 === 0 ? resetA : resetB;
      return svc
        .confirmReset({
          email: 'owner@prodrivers.ng',
          code: '0000-0000-0000-0000',
          newPassword: 'UpdatedPassword!9',
          clientIp: `198.51.100.${i + 50}`,
        })
        .catch((err: unknown) => err);
    })
  );
  assert.ok(confirmResults.some((err) => err instanceof RateLimitError && err.statusCode === 429));
  assert.notEqual(repo.tokens[0].usedAt, null);

  // Cold-start Instance C still rejects even the real code while locked
  const coldStartResetC = new PasswordResetService({
    repo,
    mailer,
    hashPasswordFn: hashPassword,
    limiter: createPostgresRateLimiter({
      executor: pgExecutor,
      keyPrefix: 'auth:pwreset',
      nowFn: () => fakeNow,
    }),
    nowFn: () => fakeNow,
  });
  await assert.rejects(
    () =>
      coldStartResetC.confirmReset({
        email: 'owner@prodrivers.ng',
        code: realCode,
        newPassword: 'UpdatedPassword!9',
        clientIp: '198.51.100.200',
      }),
    (err: unknown) => err instanceof RateLimitError && err.statusCode === 429
  );
});

test('HTTP integration: multi-instance registration and sensitive admin endpoints enforce shared PostgreSQL limits and fail closed', async () => {
  const pgExecutor = new SharedSimulatedPostgresExecutor({ ioDelayMs: 3 });

  const buildInstanceApp = () => {
    const app = express();
    app.use(express.json());

    const regLimiter = createPostgresRateLimiter({
      executor: pgExecutor,
      keyPrefix: 'auth:register',
    });
    const adminLimiter = createPostgresRateLimiter({
      executor: pgExecutor,
      keyPrefix: 'admin:api',
    });

    const injectAdmin = (
      req: express.Request & { authUser?: { id: number; role: string } },
      _res: express.Response,
      next: express.NextFunction
    ) => {
      req.authUser = { id: Number(req.header('x-admin-id') || 1), role: 'ADMIN' };
      next();
    };

    const adminSensitive = createRateLimitMiddleware({
      limiter: adminLimiter,
      scope: 'sensitive',
      windowMs: 5 * 60 * 1000,
      maxHits: 10,
      message: 'Too many sensitive administrative requests. Please wait before retrying.',
    });

    app.post('/api/auth/register', async (req, res) => {
      try {
        await regLimiter.checkAndRecord({
          key: `register:ip:${req.header('x-forwarded-for') || req.ip || 'unknown'}`,
          windowMs: 15 * 60 * 1000,
          maxHits: 12,
          message: 'Too many attempts. Please try again later.',
        });
        res.status(201).json({ ok: true });
      } catch (err) {
        if (err instanceof RateLimitError) {
          return sendAuthError(res, {
            code: err.code,
            message: err.message,
            statusCode: err.statusCode,
            retryAfterSeconds: err.retryAfterSeconds,
          });
        }
        return sendAuthError(res, {
          code: AUTH_ERROR_CODES.SERVER_ERROR,
          message: 'Unavailable',
          statusCode: 500,
        });
      }
    });

    app.post('/api/admin/bookings/:id/refund', injectAdmin, adminSensitive, (_req, res) => {
      res.json({ refunded: true });
    });

    app.patch('/api/admin/settings/commission', injectAdmin, adminSensitive, (_req, res) => {
      res.json({ commissionRatePct: 12 });
    });

    return app;
  };

  await withExpressApp(buildInstanceApp(), async (urlA) => {
    await withExpressApp(buildInstanceApp(), async (urlB) => {
      // 1) Concurrent /api/auth/register across Instance A & B -> 12 allowed, 4 rejected with 429
      const regResponses = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          fetch(`${i % 2 === 0 ? urlA : urlB}/api/auth/register`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Forwarded-For': '203.0.113.10',
            },
            body: JSON.stringify({}),
          }).then(async (res) => ({
            status: res.status,
            retryAfter: res.headers.get('retry-after'),
            body: (await res.json()) as { success?: boolean; error?: { code?: string } },
          }))
        )
      );
      assert.equal(regResponses.filter((r) => r.status === 201).length, 12);
      const regBlocked = regResponses.filter((r) => r.status === 429);
      assert.equal(regBlocked.length, 4);
      for (const r of regBlocked) {
        assert.equal(r.body.success, false);
        assert.equal(r.body.error?.code, 'TOO_MANY_ATTEMPTS');
        assert.ok(Number(r.retryAfter) >= 1);
      }

      // 2) Concurrent sensitive admin calls split across Instance A & B (limit 10 / 5min)
      const adminResponses = await Promise.all(
        Array.from({ length: 16 }, (_, i) => {
          const targetUrl = i % 2 === 0 ? urlA : urlB;
          const endpoint =
            i % 3 === 0
              ? '/api/admin/settings/commission'
              : '/api/admin/bookings/42/refund';
          const method = i % 3 === 0 ? 'PATCH' : 'POST';
          return fetch(`${targetUrl}${endpoint}`, {
            method,
            headers: {
              'Content-Type': 'application/json',
              'X-Forwarded-For': '198.51.100.88',
              'X-Admin-Id': '900',
            },
            body: JSON.stringify({}),
          }).then(async (res) => ({
            status: res.status,
            retryAfter: res.headers.get('retry-after'),
            body: (await res.json()) as {
              success?: boolean;
              error?: { code?: string; message?: string };
            },
          }));
        })
      );

      assert.equal(adminResponses.filter((r) => r.status === 200).length, 10);
      const adminBlocked = adminResponses.filter((r) => r.status === 429);
      assert.equal(adminBlocked.length, 6);
      for (const r of adminBlocked) {
        assert.equal(r.body.success, false);
        assert.equal(r.body.error?.code, 'TOO_MANY_ATTEMPTS');
        assert.ok(Number(r.retryAfter) >= 1);
      }
    });
  });

  // 3) Cold-start Instance C still rejects admin ID 900 immediately
  await withExpressApp(buildInstanceApp(), async (urlC) => {
    const coldRes = await fetch(`${urlC}/api/admin/bookings/42/refund`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.88',
        'X-Admin-Id': '900',
      },
      body: JSON.stringify({}),
    });
    assert.equal(coldRes.status, 429);

    // 4) Fail-closed when PostgreSQL is unavailable (returns 503 instead of bypassing)
    pgExecutor.shouldFailWith = new Error('ECONNREFUSED postgres');
    const dbDownRes = await fetch(`${urlC}/api/admin/bookings/42/refund`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.89',
        'X-Admin-Id': '901',
      },
      body: JSON.stringify({}),
    });
    assert.equal(dbDownRes.status, 503);
  });
});

test('Migration and source checks: PostgreSQL rate_limit_buckets exists and in-memory Map limiters removed from production paths', () => {
  const migrationSql = fs.readFileSync(
    path.resolve(process.cwd(), 'drizzle/0002_rate_limits.sql'),
    'utf8'
  );
  assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS rate_limit_buckets/i);
  assert.match(migrationSql, /key TEXT PRIMARY KEY/i);
  assert.match(migrationSql, /idx_rate_limit_buckets_expires_at/i);

  const resetSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/server/password-reset.ts'),
    'utf8'
  );
  assert.doesNotMatch(resetSrc, /new Map\s*</);
  assert.doesNotMatch(resetSrc, /interface ThrottleBucket/);

  const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
  const rateLimitMiddlewareSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/server/middleware/rate-limit.middleware.ts'),
    'utf8'
  );
  const routesSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/server/routes/admin.routes.ts'),
    'utf8'
  );
  const combinedServerSrc = `${serverSrc}\n${rateLimitMiddlewareSrc}\n${routesSrc}`;
  assert.doesNotMatch(combinedServerSrc, /new ResetRateLimiter/);
  assert.match(rateLimitMiddlewareSrc, /createPostgresRateLimiter/);
  assert.match(routesSrc, /adminSensitiveRateLimit/);
  assert.match(routesSrc, /adminMutationRateLimit/);
  assert.match(routesSrc, /adminReadRateLimit/);
  assert.match(routesSrc, /adminIpFloodRateLimit/);
});
