import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { and, eq, isNull, lt, ne } from 'drizzle-orm';
import { db as defaultDb } from '../db/index.ts';
import { users, userSessions } from '../db/schema.ts';
import { getAllowedCorsOrigins } from './config/env.ts';

export const SESSION_COOKIE_NAME = 'prodrivers_session';
export const SESSION_ABSOLUTE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const SESSION_IDLE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const SESSION_ROTATION_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
export const SESSION_ROTATION_GRACE_MS = 15 * 1000; // 15 seconds for parallel in-flight fetches
export const SESSION_ACTIVITY_TOUCH_MS = 60 * 1000; // 1 minute throttle on DB last_seen_at touch

export type SessionAuthMethod = 'PASSWORD' | 'GOOGLE' | 'BOOTSTRAP';

export interface UserSessionRecord {
  id: number;
  sessionId: string;
  userId: number;
  tokenHash: string;
  authMethod: string;
  userAgent: string | null;
  ipAddress: string | null;
  expiresAt: Date;
  idleExpiresAt: Date;
  rotatedFromId: number | null;
  graceUntil: Date | null;
  revokedAt: Date | null;
  revokedReason: string | null;
  lastSeenAt: Date;
  createdAt: Date;
}

export type SessionUserRow = typeof users.$inferSelect;

export interface SessionWithUser {
  session: UserSessionRecord;
  user: SessionUserRow;
}

export interface SessionRepository {
  insertSession(params: {
    sessionId: string;
    userId: number;
    tokenHash: string;
    authMethod: string;
    userAgent: string | null;
    ipAddress: string | null;
    expiresAt: Date;
    idleExpiresAt: Date;
    rotatedFromId?: number | null;
    now: Date;
  }): Promise<UserSessionRecord>;

  findSessionWithUserBySessionId(sessionId: string): Promise<SessionWithUser | null>;

  markSessionRotated(params: {
    id: number;
    revokedAt: Date;
    revokedReason: string;
    graceUntil: Date | null;
  }): Promise<boolean>;

  touchSessionActivity(params: {
    id: number;
    lastSeenAt: Date;
    idleExpiresAt: Date;
  }): Promise<void>;

  revokeBySessionId(params: {
    sessionId: string;
    revokedAt: Date;
    revokedReason: string;
  }): Promise<boolean>;

  revokeAllForUser(params: {
    userId: number;
    revokedAt: Date;
    revokedReason: string;
    exceptSessionId?: string;
  }): Promise<number>;

  pruneExpired?(cutoff: Date): Promise<number>;
}

export class DrizzleSessionRepository implements SessionRepository {
  private readonly db: typeof defaultDb;

  constructor(database: typeof defaultDb = defaultDb) {
    this.db = database;
  }

  async insertSession(params: {
    sessionId: string;
    userId: number;
    tokenHash: string;
    authMethod: string;
    userAgent: string | null;
    ipAddress: string | null;
    expiresAt: Date;
    idleExpiresAt: Date;
    rotatedFromId?: number | null;
    now: Date;
  }): Promise<UserSessionRecord> {
    const [inserted] = await this.db
      .insert(userSessions)
      .values({
        sessionId: params.sessionId,
        userId: params.userId,
        tokenHash: params.tokenHash,
        authMethod: params.authMethod,
        userAgent: params.userAgent,
        ipAddress: params.ipAddress,
        expiresAt: params.expiresAt,
        idleExpiresAt: params.idleExpiresAt,
        rotatedFromId: params.rotatedFromId ?? null,
        lastSeenAt: params.now,
        createdAt: params.now,
      })
      .returning();
    return inserted;
  }

  async findSessionWithUserBySessionId(
    sessionId: string
  ): Promise<SessionWithUser | null> {
    const rows = await this.db
      .select({
        session: userSessions,
        user: users,
      })
      .from(userSessions)
      .innerJoin(users, eq(userSessions.userId, users.id))
      .where(eq(userSessions.sessionId, sessionId))
      .limit(1);
    return rows[0] ?? null;
  }

  async markSessionRotated(params: {
    id: number;
    revokedAt: Date;
    revokedReason: string;
    graceUntil: Date | null;
  }): Promise<boolean> {
    const updated = await this.db
      .update(userSessions)
      .set({
        revokedAt: params.revokedAt,
        revokedReason: params.revokedReason,
        graceUntil: params.graceUntil,
      })
      .where(and(eq(userSessions.id, params.id), isNull(userSessions.revokedAt)))
      .returning({ id: userSessions.id });
    return updated.length > 0;
  }

  async touchSessionActivity(params: {
    id: number;
    lastSeenAt: Date;
    idleExpiresAt: Date;
  }): Promise<void> {
    await this.db
      .update(userSessions)
      .set({
        lastSeenAt: params.lastSeenAt,
        idleExpiresAt: params.idleExpiresAt,
      })
      .where(and(eq(userSessions.id, params.id), isNull(userSessions.revokedAt)));
  }

  async revokeBySessionId(params: {
    sessionId: string;
    revokedAt: Date;
    revokedReason: string;
  }): Promise<boolean> {
    const updated = await this.db
      .update(userSessions)
      .set({
        revokedAt: params.revokedAt,
        revokedReason: params.revokedReason,
        graceUntil: null,
      })
      .where(
        and(eq(userSessions.sessionId, params.sessionId), isNull(userSessions.revokedAt))
      )
      .returning({ id: userSessions.id });
    return updated.length > 0;
  }

  async revokeAllForUser(params: {
    userId: number;
    revokedAt: Date;
    revokedReason: string;
    exceptSessionId?: string;
  }): Promise<number> {
    const conditions = [
      eq(userSessions.userId, params.userId),
      isNull(userSessions.revokedAt),
    ];
    if (params.exceptSessionId) {
      conditions.push(ne(userSessions.sessionId, params.exceptSessionId));
    }
    const updated = await this.db
      .update(userSessions)
      .set({
        revokedAt: params.revokedAt,
        revokedReason: params.revokedReason,
        graceUntil: null,
      })
      .where(and(...conditions))
      .returning({ id: userSessions.id });
    return updated.length;
  }

  async pruneExpired(cutoff: Date): Promise<number> {
    const deleted = await this.db
      .delete(userSessions)
      .where(lt(userSessions.expiresAt, cutoff))
      .returning({ id: userSessions.id });
    return deleted.length;
  }
}

export function parseCookieHeader(
  cookieHeader: string | undefined
): Record<string, string> {
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return {};
  }
  const cookies: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const rawVal = part.slice(eqIndex + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

export function getSessionCookieFromRequest(req: {
  headers: Record<string, string | string[] | undefined>;
}): string | null {
  const rawHeader = req.headers.cookie;
  const headerStr = Array.isArray(rawHeader) ? rawHeader.join('; ') : rawHeader;
  const parsed = parseCookieHeader(headerStr);
  const val = parsed[SESSION_COOKIE_NAME];
  return val && val.trim() ? val.trim() : null;
}

export function isHttpsRequest(req: {
  secure?: boolean;
  protocol?: string;
  headers: Record<string, string | string[] | undefined>;
}): boolean {
  if (req.secure || req.protocol === 'https') return true;
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (typeof forwardedProto === 'string') {
    return forwardedProto
      .split(',')
      .some((proto) => proto.trim().toLowerCase() === 'https');
  }
  if (Array.isArray(forwardedProto)) {
    return forwardedProto.some((p) => p.toLowerCase().includes('https'));
  }
  return false;
}

export function serializeSessionCookie(
  value: string,
  options: {
    maxAgeSeconds?: number;
    secure: boolean;
  }
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds ?? SESSION_ABSOLUTE_TTL_MS / 1000))}`,
    'HttpOnly',
  ];
  if (options.secure) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

export function serializeClearSessionCookie(options: { secure: boolean }): string {
  return serializeSessionCookie('', {
    maxAgeSeconds: 0,
    secure: options.secure,
  });
}

function appendSetCookieHeader(res: Response, cookieHeader: string) {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) {
    res.setHeader('Set-Cookie', cookieHeader);
    return;
  }
  const list = Array.isArray(existing)
    ? existing.map(String)
    : [String(existing)];
  const filtered = list.filter((c) => !c.startsWith(`${SESSION_COOKIE_NAME}=`));
  res.setHeader('Set-Cookie', [...filtered, cookieHeader]);
}

export function setSessionCookieOnResponse(
  res: Response,
  req: Request,
  cookieValue: string,
  options?: { isProduction?: boolean; maxAgeSeconds?: number }
) {
  const secure =
    Boolean(options?.isProduction) || isHttpsRequest(req);
  const header = serializeSessionCookie(cookieValue, {
    secure,
    maxAgeSeconds: options?.maxAgeSeconds,
  });
  appendSetCookieHeader(res, header);
}

export function clearSessionCookieOnResponse(
  res: Response,
  req: Request,
  options?: { isProduction?: boolean }
) {
  const secure =
    Boolean(options?.isProduction) || isHttpsRequest(req);
  appendSetCookieHeader(res, serializeClearSessionCookie({ secure }));
}

function extractHostFromHeader(headerValue: string | string[] | undefined): string | null {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw || typeof raw !== 'string') return null;
  const first = raw.split(',')[0].trim().toLowerCase();
  return first || null;
}

/**
 * CSRF protection for HTTP-only cookie authenticated state-changing requests.
 * Verifies same-host or explicitly allowlisted frontend Origin (or Referer when Origin absent)
 * or custom X-Requested-With header.
 */
export function verifyCookieCsrfProtection(
  req: {
    method: string;
    headers: Record<string, string | string[] | undefined>;
  },
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }

  const expectedHost =
    extractHostFromHeader(req.headers['x-forwarded-host']) ||
    extractHostFromHeader(req.headers.host);
  const allowedOrigins = getAllowedCorsOrigins(env);

  const originHeader = Array.isArray(req.headers.origin)
    ? req.headers.origin[0]
    : req.headers.origin;
  if (typeof originHeader === 'string' && originHeader.trim()) {
    const trimmed = originHeader.trim();
    if (trimmed.toLowerCase() === 'null') {
      return false;
    }
    try {
      const originUrl = new URL(trimmed);
      if (allowedOrigins.has(originUrl.origin.toLowerCase())) {
        return true;
      }
      if (!expectedHost) {
        return false;
      }
      return originUrl.host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  const refererHeader = Array.isArray(req.headers.referer)
    ? req.headers.referer[0]
    : req.headers.referer;
  if (typeof refererHeader === 'string' && refererHeader.trim()) {
    try {
      const refererUrl = new URL(refererHeader.trim());
      if (allowedOrigins.has(refererUrl.origin.toLowerCase())) {
        return true;
      }
      if (expectedHost && refererUrl.host.toLowerCase() === expectedHost) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  const requestedWith = Array.isArray(req.headers['x-requested-with'])
    ? req.headers['x-requested-with'][0]
    : req.headers['x-requested-with'];
  return typeof requestedWith === 'string' && requestedWith.trim().length > 0;
}

export function hashSessionPayload(sessionId: string, secret: string): string {
  return crypto
    .createHash('sha256')
    .update(`${sessionId}.${secret}`)
    .digest('hex');
}

export function signSessionCookieToken(
  sessionId: string,
  secret: string,
  hmacSecret: string
): string {
  const body = `${sessionId}.${secret}`;
  const sig = crypto
    .createHmac('sha256', hmacSecret)
    .update(body)
    .digest('base64url');
  return `pds.${body}.${sig}`;
}

export function parseAndVerifySessionCookieToken(
  rawCookie: string,
  hmacSecret: string
): { sessionId: string; secret: string; tokenHash: string } | null {
  if (!rawCookie || typeof rawCookie !== 'string' || !rawCookie.startsWith('pds.')) {
    return null;
  }
  const parts = rawCookie.split('.');
  if (parts.length !== 4) return null;
  const [, sessionId, secret, sig] = parts;
  if (!sessionId || !secret || !sig) return null;

  const body = `${sessionId}.${secret}`;
  const expectedSig = crypto
    .createHmac('sha256', hmacSecret)
    .update(body)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;

  return {
    sessionId,
    secret,
    tokenHash: hashSessionPayload(sessionId, secret),
  };
}

export type ServerSessionValidationResult =
  | {
      status: 'VALID';
      user: SessionUserRow;
      session: UserSessionRecord;
      rotatedCookieToken?: string;
    }
  | { status: 'EXPIRED' }
  | { status: 'REVOKED'; reason: string | null }
  | { status: 'INACTIVE'; user: SessionUserRow }
  | { status: 'INVALID' };

export class ServerSessionService {
  private readonly repo: SessionRepository;
  private readonly getHmacSecret: () => string;
  private readonly nowFn: () => number;
  private readonly absoluteTtlMs: number;
  private readonly idleTtlMs: number;
  private readonly rotationIntervalMs: number;
  private readonly rotationGraceMs: number;
  private readonly activityTouchMs: number;

  constructor(options: {
    repo?: SessionRepository;
    getHmacSecret: () => string;
    nowFn?: () => number;
    absoluteTtlMs?: number;
    idleTtlMs?: number;
    rotationIntervalMs?: number;
    rotationGraceMs?: number;
    activityTouchMs?: number;
  }) {
    this.repo = options.repo ?? new DrizzleSessionRepository();
    this.getHmacSecret = options.getHmacSecret;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.absoluteTtlMs = options.absoluteTtlMs ?? SESSION_ABSOLUTE_TTL_MS;
    this.idleTtlMs = options.idleTtlMs ?? SESSION_IDLE_TTL_MS;
    this.rotationIntervalMs =
      options.rotationIntervalMs ?? SESSION_ROTATION_INTERVAL_MS;
    this.rotationGraceMs = options.rotationGraceMs ?? SESSION_ROTATION_GRACE_MS;
    this.activityTouchMs = options.activityTouchMs ?? SESSION_ACTIVITY_TOUCH_MS;
  }

  async createSession(params: {
    userId: number;
    authMethod?: SessionAuthMethod;
    userAgent?: string | null;
    ipAddress?: string | null;
    rotatedFromId?: number | null;
    expiresAt?: Date;
  }): Promise<{ session: UserSessionRecord; cookieToken: string }> {
    const nowMs = this.nowFn();
    const now = new Date(nowMs);
    const sessionId = crypto.randomUUID();
    const secret = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashSessionPayload(sessionId, secret);
    const cookieToken = signSessionCookieToken(
      sessionId,
      secret,
      this.getHmacSecret()
    );

    const expiresAt = params.expiresAt ?? new Date(nowMs + this.absoluteTtlMs);
    const idleExpiresAt = new Date(
      Math.min(expiresAt.getTime(), nowMs + this.idleTtlMs)
    );

    const session = await this.repo.insertSession({
      sessionId,
      userId: params.userId,
      tokenHash,
      authMethod: params.authMethod ?? 'PASSWORD',
      userAgent: params.userAgent ? params.userAgent.slice(0, 255) : null,
      ipAddress: params.ipAddress ? params.ipAddress.slice(0, 64) : null,
      expiresAt,
      idleExpiresAt,
      rotatedFromId: params.rotatedFromId ?? null,
      now,
    });

    return { session, cookieToken };
  }

  async rotateSession(
    currentSession: UserSessionRecord,
    params?: {
      authMethod?: SessionAuthMethod;
      userAgent?: string | null;
      ipAddress?: string | null;
      reason?: string;
      allowGraceWindow?: boolean;
      preserveAbsoluteExpiry?: boolean;
    }
  ): Promise<{ session: UserSessionRecord; cookieToken: string; rotated: boolean }> {
    const nowMs = this.nowFn();
    const now = new Date(nowMs);
    const allowGrace = params?.allowGraceWindow ?? false;
    const reason = params?.reason ?? 'ROTATED';
    const graceUntil =
      allowGrace && reason === 'ROTATED'
        ? new Date(nowMs + this.rotationGraceMs)
        : null;

    const didRevokeOld = await this.repo.markSessionRotated({
      id: currentSession.id,
      revokedAt: now,
      revokedReason: reason,
      graceUntil,
    });

    if (!didRevokeOld) {
      return {
        session: currentSession,
        cookieToken: '',
        rotated: false,
      };
    }

    const next = await this.createSession({
      userId: currentSession.userId,
      authMethod:
        params?.authMethod ??
        (currentSession.authMethod as SessionAuthMethod) ??
        'PASSWORD',
      userAgent: params?.userAgent ?? currentSession.userAgent,
      ipAddress: params?.ipAddress ?? currentSession.ipAddress,
      rotatedFromId: currentSession.id,
      expiresAt: params?.preserveAbsoluteExpiry
        ? currentSession.expiresAt
        : undefined,
    });

    return {
      session: next.session,
      cookieToken: next.cookieToken,
      rotated: true,
    };
  }

  async validateSession(
    rawCookieToken: string,
    options?: {
      rotateIfDue?: boolean;
      userAgent?: string | null;
      ipAddress?: string | null;
    }
  ): Promise<ServerSessionValidationResult> {
    const parsed = parseAndVerifySessionCookieToken(
      rawCookieToken,
      this.getHmacSecret()
    );
    if (!parsed) {
      return { status: 'INVALID' };
    }

    const found = await this.repo.findSessionWithUserBySessionId(parsed.sessionId);
    if (!found) {
      return { status: 'INVALID' };
    }

    const { session, user } = found;
    const expectedHashBuf = Buffer.from(session.tokenHash, 'hex');
    const actualHashBuf = Buffer.from(parsed.tokenHash, 'hex');
    if (
      expectedHashBuf.length !== actualHashBuf.length ||
      !crypto.timingSafeEqual(expectedHashBuf, actualHashBuf)
    ) {
      return { status: 'INVALID' };
    }

    const nowMs = this.nowFn();

    if (session.revokedAt !== null) {
      const withinGrace =
        session.revokedReason === 'ROTATED' &&
        session.graceUntil !== null &&
        nowMs <= session.graceUntil.getTime();
      if (!withinGrace) {
        return { status: 'REVOKED', reason: session.revokedReason };
      }
    }

    if (
      nowMs > session.expiresAt.getTime() ||
      nowMs > session.idleExpiresAt.getTime()
    ) {
      return { status: 'EXPIRED' };
    }

    if (!user.isActive) {
      return { status: 'INACTIVE', user };
    }

    if (
      session.revokedAt === null &&
      options?.rotateIfDue &&
      nowMs - session.createdAt.getTime() >= this.rotationIntervalMs
    ) {
      const rotated = await this.rotateSession(session, {
        userAgent: options.userAgent ?? session.userAgent,
        ipAddress: options.ipAddress ?? session.ipAddress,
        reason: 'ROTATED',
        allowGraceWindow: true,
        preserveAbsoluteExpiry: true,
      });
      if (rotated.rotated) {
        return {
          status: 'VALID',
          user,
          session: rotated.session,
          rotatedCookieToken: rotated.cookieToken,
        };
      }
    }

    if (
      session.revokedAt === null &&
      nowMs - session.lastSeenAt.getTime() >= this.activityTouchMs
    ) {
      const nextIdleExpiresAt = new Date(
        Math.min(session.expiresAt.getTime(), nowMs + this.idleTtlMs)
      );
      await this.repo.touchSessionActivity({
        id: session.id,
        lastSeenAt: new Date(nowMs),
        idleExpiresAt: nextIdleExpiresAt,
      });
    }

    return { status: 'VALID', user, session };
  }

  async revokeSessionByCookie(
    rawCookieToken: string,
    reason = 'USER_LOGOUT'
  ): Promise<boolean> {
    const parsed = parseAndVerifySessionCookieToken(
      rawCookieToken,
      this.getHmacSecret()
    );
    if (!parsed) return false;
    return this.repo.revokeBySessionId({
      sessionId: parsed.sessionId,
      revokedAt: new Date(this.nowFn()),
      revokedReason: reason,
    });
  }

  async revokeSessionById(
    sessionId: string,
    reason = 'REVOKED'
  ): Promise<boolean> {
    return this.repo.revokeBySessionId({
      sessionId,
      revokedAt: new Date(this.nowFn()),
      revokedReason: reason,
    });
  }

  async revokeAllUserSessions(
    userId: number,
    reason = 'ALL_SESSIONS_REVOKED',
    exceptSessionId?: string
  ): Promise<number> {
    return this.repo.revokeAllForUser({
      userId,
      revokedAt: new Date(this.nowFn()),
      revokedReason: reason,
      exceptSessionId,
    });
  }
}
