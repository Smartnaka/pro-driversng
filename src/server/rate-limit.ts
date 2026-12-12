import { eq, inArray, lt } from 'drizzle-orm';
import { db as defaultDb } from '../db/index.ts';
import { rateLimitBuckets } from '../db/schema.ts';
import { AUTH_ERROR_CODES, type AuthErrorCode } from './auth-errors.ts';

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

export interface RateLimitBucketRow {
  key: string;
  hits: number;
  timestamps: number[];
  windowStart: Date;
  lastHitAt: Date;
  expiresAt: Date;
}

export interface ConsumeResult {
  allowed: boolean;
  count: number;
  retryAfterSeconds: number;
}

export interface RecordFailureResult {
  locked: boolean;
  count: number;
  retryAfterSeconds: number;
}

export interface RateLimitStore {
  consume(params: {
    key: string;
    windowMs: number;
    maxHits: number;
    cooldownMs?: number;
    now: number;
  }): Promise<ConsumeResult>;
  recordHit(params: {
    key: string;
    windowMs: number;
    maxHits: number;
    now: number;
  }): Promise<RecordFailureResult>;
  inspect(params: {
    key: string;
    windowMs: number;
    now: number;
  }): Promise<{ count: number; oldestTimestamp: number | null; lastHitAt: number | null }>;
  delete(key: string): Promise<void>;
  pruneExpired?(now: number, limit?: number): Promise<number>;
}

export interface PostgresRateLimitTx {
  ensureBucket(params: {
    key: string;
    windowStart: Date;
    lastHitAt: Date;
    expiresAt: Date;
  }): Promise<void>;
  lockBucketForUpdate(key: string): Promise<RateLimitBucketRow | null>;
  saveBucket(params: {
    key: string;
    hits: number;
    timestamps: number[];
    windowStart: Date;
    lastHitAt: Date;
    expiresAt: Date;
  }): Promise<void>;
}

export interface PostgresRateLimitExecutor {
  transaction<T>(fn: (tx: PostgresRateLimitTx) => Promise<T>): Promise<T>;
  readBucket(key: string): Promise<RateLimitBucketRow | null>;
  deleteBucket(key: string): Promise<void>;
  deleteExpiredBuckets(cutoff: Date, limit: number): Promise<number>;
}

export function normalizeTimestamps(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const valid: number[] = [];
  for (const item of raw) {
    if (typeof item === 'number' && Number.isFinite(item)) {
      valid.push(item);
    }
  }
  valid.sort((a, b) => a - b);
  return valid;
}

export class DrizzlePostgresRateLimitExecutor implements PostgresRateLimitExecutor {
  private readonly db: typeof defaultDb;

  constructor(database: typeof defaultDb = defaultDb) {
    this.db = database;
  }

  async transaction<T>(fn: (tx: PostgresRateLimitTx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (drizzleTx) => {
      const txAdapter: PostgresRateLimitTx = {
        async ensureBucket({ key, windowStart, lastHitAt, expiresAt }) {
          await drizzleTx
            .insert(rateLimitBuckets)
            .values({
              key,
              hits: 0,
              timestamps: [],
              windowStart,
              lastHitAt,
              expiresAt,
            })
            .onConflictDoNothing({ target: rateLimitBuckets.key });
        },
        async lockBucketForUpdate(key: string) {
          const [row] = await drizzleTx
            .select({
              key: rateLimitBuckets.key,
              hits: rateLimitBuckets.hits,
              timestamps: rateLimitBuckets.timestamps,
              windowStart: rateLimitBuckets.windowStart,
              lastHitAt: rateLimitBuckets.lastHitAt,
              expiresAt: rateLimitBuckets.expiresAt,
            })
            .from(rateLimitBuckets)
            .where(eq(rateLimitBuckets.key, key))
            .for('update')
            .limit(1);
          return row ?? null;
        },
        async saveBucket({ key, hits, timestamps, windowStart, lastHitAt, expiresAt }) {
          await drizzleTx
            .update(rateLimitBuckets)
            .set({
              hits,
              timestamps,
              windowStart,
              lastHitAt,
              expiresAt,
            })
            .where(eq(rateLimitBuckets.key, key));
        },
      };
      return fn(txAdapter);
    });
  }

  async readBucket(key: string): Promise<RateLimitBucketRow | null> {
    const [row] = await this.db
      .select({
        key: rateLimitBuckets.key,
        hits: rateLimitBuckets.hits,
        timestamps: rateLimitBuckets.timestamps,
        windowStart: rateLimitBuckets.windowStart,
        lastHitAt: rateLimitBuckets.lastHitAt,
        expiresAt: rateLimitBuckets.expiresAt,
      })
      .from(rateLimitBuckets)
      .where(eq(rateLimitBuckets.key, key))
      .limit(1);
    return row ?? null;
  }

  async deleteBucket(key: string): Promise<void> {
    await this.db.delete(rateLimitBuckets).where(eq(rateLimitBuckets.key, key));
  }

  async deleteExpiredBuckets(cutoff: Date, limit: number): Promise<number> {
    const expiredKeys = await this.db
      .select({ key: rateLimitBuckets.key })
      .from(rateLimitBuckets)
      .where(lt(rateLimitBuckets.expiresAt, cutoff))
      .limit(limit);
    if (expiredKeys.length === 0) return 0;
    const keysToDelete = expiredKeys.map((r) => r.key);
    const deleted = await this.db
      .delete(rateLimitBuckets)
      .where(inArray(rateLimitBuckets.key, keysToDelete))
      .returning({ key: rateLimitBuckets.key });
    return deleted.length;
  }
}

/**
 * Shared PostgreSQL-backed sliding-window rate-limit store.
 * Uses `INSERT ... ON CONFLICT DO NOTHING` + `SELECT ... FOR UPDATE` inside a
 * PostgreSQL transaction so concurrent serverless instances serialize atomically
 * per key and counters persist across Vercel cold starts.
 */
export class PostgresRateLimitStore implements RateLimitStore {
  private readonly executor: PostgresRateLimitExecutor;
  private readonly pruneProbability: number;

  constructor(options?: {
    executor?: PostgresRateLimitExecutor;
    db?: typeof defaultDb;
    pruneProbability?: number;
  }) {
    this.executor =
      options?.executor ?? new DrizzlePostgresRateLimitExecutor(options?.db ?? defaultDb);
    this.pruneProbability = options?.pruneProbability ?? 0.02;
  }

  private async ensureAndLock(
    tx: PostgresRateLimitTx,
    key: string,
    nowDate: Date,
    expiresAtDate: Date
  ): Promise<RateLimitBucketRow> {
    await tx.ensureBucket({
      key,
      windowStart: nowDate,
      lastHitAt: nowDate,
      expiresAt: expiresAtDate,
    });
    let row = await tx.lockBucketForUpdate(key);
    if (!row) {
      await tx.ensureBucket({
        key,
        windowStart: nowDate,
        lastHitAt: nowDate,
        expiresAt: expiresAtDate,
      });
      row = await tx.lockBucketForUpdate(key);
    }
    if (!row) {
      throw new Error(`Unable to acquire PostgreSQL rate-limit bucket for key "${key}".`);
    }
    return row;
  }

  private maybePruneInBackground(now: number) {
    if (this.pruneProbability <= 0 || Math.random() >= this.pruneProbability) {
      return;
    }
    void this.pruneExpired(now, 100).catch((err) => {
      console.warn('Rate-limit background cleanup warning:', err);
    });
  }

  async consume(params: {
    key: string;
    windowMs: number;
    maxHits: number;
    cooldownMs?: number;
    now: number;
  }): Promise<ConsumeResult> {
    const ttlMs = Math.max(params.windowMs, params.cooldownMs ?? 0);
    const nowDate = new Date(params.now);
    const expiresAtDate = new Date(params.now + ttlMs);

    const result = await this.executor.transaction(async (tx) => {
      const row = await this.ensureAndLock(tx, params.key, nowDate, expiresAtDate);
      const activeTimestamps = normalizeTimestamps(row.timestamps).filter(
        (t) => params.now - t < params.windowMs
      );

      if (params.cooldownMs && activeTimestamps.length > 0) {
        const latestHit = activeTimestamps[activeTimestamps.length - 1];
        const elapsed = params.now - latestHit;
        if (elapsed < params.cooldownMs) {
          const retryAfterSeconds = Math.max(
            1,
            Math.ceil((params.cooldownMs - elapsed) / 1000)
          );
          return {
            allowed: false,
            count: activeTimestamps.length,
            retryAfterSeconds,
          };
        }
      }

      if (activeTimestamps.length >= params.maxHits) {
        const oldest = activeTimestamps[0];
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((params.windowMs - (params.now - oldest)) / 1000)
        );
        return {
          allowed: false,
          count: activeTimestamps.length,
          retryAfterSeconds,
        };
      }

      const nextTimestamps = [...activeTimestamps, params.now];
      await tx.saveBucket({
        key: params.key,
        hits: nextTimestamps.length,
        timestamps: nextTimestamps,
        windowStart: new Date(nextTimestamps[0]),
        lastHitAt: nowDate,
        expiresAt: expiresAtDate,
      });

      return {
        allowed: true,
        count: nextTimestamps.length,
        retryAfterSeconds: 0,
      };
    });

    this.maybePruneInBackground(params.now);
    return result;
  }

  async recordHit(params: {
    key: string;
    windowMs: number;
    maxHits: number;
    now: number;
  }): Promise<RecordFailureResult> {
    const nowDate = new Date(params.now);
    const expiresAtDate = new Date(params.now + params.windowMs);

    const result = await this.executor.transaction(async (tx) => {
      const row = await this.ensureAndLock(tx, params.key, nowDate, expiresAtDate);
      const activeTimestamps = normalizeTimestamps(row.timestamps).filter(
        (t) => params.now - t < params.windowMs
      );
      const cap = Math.max(params.maxHits + 50, 100);
      const nextTimestamps = [...activeTimestamps, params.now].slice(-cap);

      await tx.saveBucket({
        key: params.key,
        hits: nextTimestamps.length,
        timestamps: nextTimestamps,
        windowStart: new Date(nextTimestamps[0]),
        lastHitAt: nowDate,
        expiresAt: expiresAtDate,
      });

      const oldest = nextTimestamps[0] ?? params.now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((params.windowMs - (params.now - oldest)) / 1000)
      );

      return {
        locked: nextTimestamps.length >= params.maxHits,
        count: nextTimestamps.length,
        retryAfterSeconds,
      };
    });

    this.maybePruneInBackground(params.now);
    return result;
  }

  async inspect(params: {
    key: string;
    windowMs: number;
    now: number;
  }): Promise<{ count: number; oldestTimestamp: number | null; lastHitAt: number | null }> {
    const row = await this.executor.readBucket(params.key);
    if (!row) {
      return { count: 0, oldestTimestamp: null, lastHitAt: null };
    }
    const activeTimestamps = normalizeTimestamps(row.timestamps).filter(
      (t) => params.now - t < params.windowMs
    );
    return {
      count: activeTimestamps.length,
      oldestTimestamp: activeTimestamps[0] ?? null,
      lastHitAt:
        activeTimestamps.length > 0
          ? activeTimestamps[activeTimestamps.length - 1]
          : null,
    };
  }

  async delete(key: string): Promise<void> {
    await this.executor.deleteBucket(key);
  }

  async pruneExpired(now: number, limit = 100): Promise<number> {
    // 60s grace period ensures active buckets right at expiration boundary are never evicted mid-check
    const cutoff = new Date(now - 60_000);
    return this.executor.deleteExpiredBuckets(cutoff, limit);
  }
}

class KeyMutex {
  private locked = false;
  private queue: Array<() => void> = [];

  async run<T>(fn: () => Promise<T> | T): Promise<T> {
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
 * Isolated test-only RateLimitStore with per-key async mutex serialization.
 * Never used as a production default; production instances must use PostgresRateLimitStore.
 */
export class InMemoryRateLimitStore implements RateLimitStore {
  private buckets = new Map<string, { timestamps: number[]; lastHitAt: number }>();
  private mutexes = new Map<string, KeyMutex>();
  private readonly maxEntries: number;
  private readonly ioDelayMs: number;

  constructor(options?: { maxEntries?: number; ioDelayMs?: number }) {
    this.maxEntries = options?.maxEntries ?? 10_000;
    this.ioDelayMs = options?.ioDelayMs ?? 0;
  }

  private getMutex(key: string): KeyMutex {
    let mutex = this.mutexes.get(key);
    if (!mutex) {
      mutex = new KeyMutex();
      this.mutexes.set(key, mutex);
    }
    return mutex;
  }

  private async simulateIo() {
    if (this.ioDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.ioDelayMs));
    }
  }

  private evictIfNeeded(now: number, windowMs: number) {
    if (this.buckets.size <= this.maxEntries) return;
    for (const [k, b] of this.buckets.entries()) {
      if (now - b.lastHitAt > windowMs) {
        this.buckets.delete(k);
        this.mutexes.delete(k);
      }
      if (this.buckets.size <= this.maxEntries * 0.8) break;
    }
    if (this.buckets.size > this.maxEntries) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey) {
        this.buckets.delete(oldestKey);
        this.mutexes.delete(oldestKey);
      }
    }
  }

  async consume(params: {
    key: string;
    windowMs: number;
    maxHits: number;
    cooldownMs?: number;
    now: number;
  }): Promise<ConsumeResult> {
    return this.getMutex(params.key).run(async () => {
      await this.simulateIo();
      this.evictIfNeeded(params.now, params.windowMs);
      const existing = this.buckets.get(params.key);
      const active = existing
        ? existing.timestamps.filter((t) => params.now - t < params.windowMs)
        : [];

      if (params.cooldownMs && active.length > 0) {
        const lastHit = active[active.length - 1];
        const elapsed = params.now - lastHit;
        if (elapsed < params.cooldownMs) {
          return {
            allowed: false,
            count: active.length,
            retryAfterSeconds: Math.max(
              1,
              Math.ceil((params.cooldownMs - elapsed) / 1000)
            ),
          };
        }
      }

      if (active.length >= params.maxHits) {
        const oldest = active[0];
        return {
          allowed: false,
          count: active.length,
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((params.windowMs - (params.now - oldest)) / 1000)
          ),
        };
      }

      const next = [...active, params.now];
      this.buckets.set(params.key, { timestamps: next, lastHitAt: params.now });
      return { allowed: true, count: next.length, retryAfterSeconds: 0 };
    });
  }

  async recordHit(params: {
    key: string;
    windowMs: number;
    maxHits: number;
    now: number;
  }): Promise<RecordFailureResult> {
    return this.getMutex(params.key).run(async () => {
      await this.simulateIo();
      this.evictIfNeeded(params.now, params.windowMs);
      const existing = this.buckets.get(params.key);
      const active = existing
        ? existing.timestamps.filter((t) => params.now - t < params.windowMs)
        : [];
      const next = [...active, params.now];
      this.buckets.set(params.key, { timestamps: next, lastHitAt: params.now });
      const oldest = next[0] ?? params.now;
      return {
        locked: next.length >= params.maxHits,
        count: next.length,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((params.windowMs - (params.now - oldest)) / 1000)
        ),
      };
    });
  }

  async inspect(params: {
    key: string;
    windowMs: number;
    now: number;
  }): Promise<{ count: number; oldestTimestamp: number | null; lastHitAt: number | null }> {
    return this.getMutex(params.key).run(async () => {
      await this.simulateIo();
      const existing = this.buckets.get(params.key);
      if (!existing) {
        return { count: 0, oldestTimestamp: null, lastHitAt: null };
      }
      const active = existing.timestamps.filter((t) => params.now - t < params.windowMs);
      return {
        count: active.length,
        oldestTimestamp: active[0] ?? null,
        lastHitAt: active.length > 0 ? active[active.length - 1] : null,
      };
    });
  }

  async delete(key: string): Promise<void> {
    await this.getMutex(key).run(async () => {
      this.buckets.delete(key);
    });
  }
}

export interface SharedRateLimiterOptions {
  store?: RateLimitStore;
  nowFn?: () => number;
  keyPrefix?: string;
}

/**
 * Shared sliding-window rate limiter defaulting to PostgreSQL storage (`PostgresRateLimitStore`).
 */
export class SharedRateLimiter {
  readonly store: RateLimitStore;
  private readonly nowFn: () => number;
  private readonly keyPrefix: string;

  constructor(options?: SharedRateLimiterOptions) {
    this.store = options?.store ?? new PostgresRateLimitStore();
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.keyPrefix = options?.keyPrefix ? `${options.keyPrefix}:` : '';
  }

  private fullKey(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  async checkAndRecord(params: {
    key: string;
    windowMs: number;
    maxHits: number;
    cooldownMs?: number;
    message: string;
  }): Promise<void> {
    const now = this.nowFn();
    const res = await this.store.consume({
      key: this.fullKey(params.key),
      windowMs: params.windowMs,
      maxHits: params.maxHits,
      cooldownMs: params.cooldownMs,
      now,
    });
    if (!res.allowed) {
      throw new RateLimitError(params.message, res.retryAfterSeconds);
    }
  }

  async recordFailure(params: {
    key: string;
    windowMs: number;
    maxFailures: number;
  }): Promise<RecordFailureResult> {
    const now = this.nowFn();
    return this.store.recordHit({
      key: this.fullKey(params.key),
      windowMs: params.windowMs,
      maxHits: params.maxFailures,
      now,
    });
  }

  async assertNotLocked(params: {
    key: string;
    windowMs: number;
    maxFailures: number;
    message: string;
  }): Promise<void> {
    const now = this.nowFn();
    const status = await this.store.inspect({
      key: this.fullKey(params.key),
      windowMs: params.windowMs,
      now,
    });
    if (status.count >= params.maxFailures) {
      const oldest = status.oldestTimestamp ?? now;
      const retrySec = Math.max(1, (params.windowMs - (now - oldest)) / 1000);
      throw new RateLimitError(params.message, retrySec);
    }
  }

  async clear(key: string): Promise<void> {
    await this.store.delete(this.fullKey(key));
  }
}

export function createPostgresRateLimiter(
  options?: Omit<SharedRateLimiterOptions, 'store'> & {
    executor?: PostgresRateLimitExecutor;
    db?: typeof defaultDb;
  }
): SharedRateLimiter {
  return new SharedRateLimiter({
    store: new PostgresRateLimitStore({
      executor: options?.executor,
      db: options?.db,
    }),
    nowFn: options?.nowFn,
    keyPrefix: options?.keyPrefix,
  });
}

export interface RateLimitMiddlewareRequest {
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
  authUser?: { id: number; role?: string };
}

export interface RateLimitMiddlewareResponse {
  setHeader(name: string, value: string): unknown;
  status(code: number): RateLimitMiddlewareResponse;
  json(body: unknown): unknown;
}

export function extractClientIp(req: RateLimitMiddlewareRequest): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded[0]) {
    return String(forwarded[0]).split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

export function createRateLimitMiddleware(options: {
  limiter: SharedRateLimiter;
  scope: string;
  windowMs: number;
  maxHits: number;
  cooldownMs?: number;
  message?: string;
  keyBuilder?: (req: RateLimitMiddlewareRequest) => string;
}) {
  return async (
    req: RateLimitMiddlewareRequest,
    res: RateLimitMiddlewareResponse,
    next: (err?: unknown) => void
  ): Promise<void> => {
    try {
      const clientIp = extractClientIp(req);
      const key = options.keyBuilder
        ? options.keyBuilder(req)
        : req.authUser?.id
          ? `${options.scope}:user:${req.authUser.id}:ip:${clientIp}`
          : `${options.scope}:ip:${clientIp}`;
      await options.limiter.checkAndRecord({
        key,
        windowMs: options.windowMs,
        maxHits: options.maxHits,
        cooldownMs: options.cooldownMs,
        message: options.message ?? 'Too many attempts. Please try again later.',
      });
      next();
    } catch (err) {
      if (err instanceof RateLimitError) {
        res.setHeader('Retry-After', String(err.retryAfterSeconds));
        res.status(429).json({
          success: false,
          error: {
            code: err.code,
            message: err.message,
            retryAfterSeconds: err.retryAfterSeconds,
          },
          code: err.code,
          retryAfterSeconds: err.retryAfterSeconds,
        });
        return;
      }
      console.error(`Rate limiter error (${options.scope}):`, err);
      res.status(503).json({
        success: false,
        error: {
          code: AUTH_ERROR_CODES.SERVER_ERROR,
          message: 'Service temporarily unavailable. Please try again.',
        },
        code: AUTH_ERROR_CODES.SERVER_ERROR,
      });
    }
  };
}
