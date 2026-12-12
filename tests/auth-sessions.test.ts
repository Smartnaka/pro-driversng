import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { eq } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import { users, userSessions } from '../src/db/schema.ts';
import {
  clearSessionCookieOnResponse,
  createRequireAuthMiddleware,
  getSessionCookieFromRequest,
  setSessionCookieOnResponse,
  verifyCookieCsrfProtection,
  type AuthRequest,
} from '../src/server/auth.ts';
import {
  DrizzleSessionRepository,
  isHttpsRequest,
  parseCookieHeader,
  serializeClearSessionCookie,
  serializeSessionCookie,
  ServerSessionService,
  SESSION_COOKIE_NAME,
  type SessionRepository,
  type SessionUserRow,
  type SessionWithUser,
  type UserSessionRecord,
} from '../src/server/sessions.ts';

const TEST_SECRET = 'unit_test_hmac_secret_with_more_than_32_characters_12345';

function makeUserRow(overrides: Partial<SessionUserRow> = {}): SessionUserRow {
  return {
    id: overrides.id ?? 101,
    uid: overrides.uid ?? 'usr_101',
    email: overrides.email ?? 'session.tester@example.com',
    fullName: overrides.fullName ?? 'Session Tester',
    phone: overrides.phone ?? '+234 800 111 2222',
    role: overrides.role ?? 'CUSTOMER',
    passwordHash: overrides.passwordHash ?? 'salt:hash',
    avatarUrl: overrides.avatarUrl ?? null,
    defaultPickupLocation: overrides.defaultPickupLocation ?? null,
    onboardingCompleted: overrides.onboardingCompleted ?? true,
    notificationPrefs: overrides.notificationPrefs ?? {
      bookingAlerts: true,
      paymentAlerts: true,
      marketingEmails: false,
    },
    isActive: overrides.isActive ?? true,
    isDemo: overrides.isDemo ?? false,
    createdAt: overrides.createdAt ?? new Date('2026-01-01T00:00:00Z'),
  };
}

class InMemorySessionRepository implements SessionRepository {
  private nextId = 1;
  users = new Map<number, SessionUserRow>();
  sessions = new Map<string, UserSessionRecord>();

  seedUser(user: SessionUserRow) {
    this.users.set(user.id, { ...user });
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
    const rec: UserSessionRecord = {
      id: this.nextId++,
      sessionId: params.sessionId,
      userId: params.userId,
      tokenHash: params.tokenHash,
      authMethod: params.authMethod,
      userAgent: params.userAgent,
      ipAddress: params.ipAddress,
      expiresAt: new Date(params.expiresAt),
      idleExpiresAt: new Date(params.idleExpiresAt),
      rotatedFromId: params.rotatedFromId ?? null,
      graceUntil: null,
      revokedAt: null,
      revokedReason: null,
      lastSeenAt: new Date(params.now),
      createdAt: new Date(params.now),
    };
    this.sessions.set(rec.sessionId, rec);
    return { ...rec };
  }

  async findSessionWithUserBySessionId(
    sessionId: string
  ): Promise<SessionWithUser | null> {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    const u = this.users.get(s.userId);
    if (!u) return null;
    return { session: { ...s }, user: { ...u } };
  }

  async markSessionRotated(params: {
    id: number;
    revokedAt: Date;
    revokedReason: string;
    graceUntil: Date | null;
  }): Promise<boolean> {
    for (const s of this.sessions.values()) {
      if (s.id === params.id && s.revokedAt === null) {
        s.revokedAt = new Date(params.revokedAt);
        s.revokedReason = params.revokedReason;
        s.graceUntil = params.graceUntil ? new Date(params.graceUntil) : null;
        return true;
      }
    }
    return false;
  }

  async touchSessionActivity(params: {
    id: number;
    lastSeenAt: Date;
    idleExpiresAt: Date;
  }): Promise<void> {
    for (const s of this.sessions.values()) {
      if (s.id === params.id && s.revokedAt === null) {
        s.lastSeenAt = new Date(params.lastSeenAt);
        s.idleExpiresAt = new Date(params.idleExpiresAt);
      }
    }
  }

  async revokeBySessionId(params: {
    sessionId: string;
    revokedAt: Date;
    revokedReason: string;
  }): Promise<boolean> {
    const s = this.sessions.get(params.sessionId);
    if (!s || s.revokedAt !== null) return false;
    s.revokedAt = new Date(params.revokedAt);
    s.revokedReason = params.revokedReason;
    s.graceUntil = null;
    return true;
  }

  async revokeAllForUser(params: {
    userId: number;
    revokedAt: Date;
    revokedReason: string;
    exceptSessionId?: string;
  }): Promise<number> {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (
        s.userId === params.userId &&
        s.revokedAt === null &&
        s.sessionId !== params.exceptSessionId
      ) {
        s.revokedAt = new Date(params.revokedAt);
        s.revokedReason = params.revokedReason;
        s.graceUntil = null;
        count++;
      }
    }
    return count;
  }
}

test('1. ServerSessionService stores only hashed tokens, validates, and enforces idle + absolute expiry', async () => {
  let now = Date.UTC(2026, 5, 1, 12, 0, 0);
  const repo = new InMemorySessionRepository();
  const user = makeUserRow();
  repo.seedUser(user);

  const svc = new ServerSessionService({
    repo,
    getHmacSecret: () => TEST_SECRET,
    nowFn: () => now,
    absoluteTtlMs: 7 * 24 * 60 * 60 * 1000,
    idleTtlMs: 24 * 60 * 60 * 1000,
    rotationIntervalMs: 60 * 60 * 1000,
    rotationGraceMs: 15 * 1000,
    activityTouchMs: 60 * 1000,
  });

  const { session, cookieToken } = await svc.createSession({
    userId: user.id,
    authMethod: 'PASSWORD',
    userAgent: 'TestBrowser/1.0',
    ipAddress: '127.0.0.1',
  });

  assert.equal(cookieToken.startsWith('pds.'), true);
  assert.equal(session.tokenHash.length, 64);
  assert.equal(cookieToken.includes(session.tokenHash), false);

  // Tampered cookie is rejected
  const tampered = cookieToken.slice(0, -4) + 'AAAA';
  assert.equal((await svc.validateSession(tampered)).status, 'INVALID');

  // Valid cookie resolves user
  const valid1 = await svc.validateSession(cookieToken);
  assert.equal(valid1.status, 'VALID');
  if (valid1.status === 'VALID') {
    assert.equal(valid1.user.email, user.email);
  }

  // Advance 5 minutes -> touchSessionActivity extends idleExpiresAt
  now += 5 * 60 * 1000;
  const valid2 = await svc.validateSession(cookieToken);
  assert.equal(valid2.status, 'VALID');
  const storedAfterTouch = repo.sessions.get(session.sessionId)!;
  assert.equal(storedAfterTouch.idleExpiresAt.getTime(), now + 24 * 60 * 60 * 1000);

  // Advance past 24h idle TTL without activity -> EXPIRED
  now += 24 * 60 * 60 * 1000 + 1000;
  const expiredIdle = await svc.validateSession(cookieToken);
  assert.equal(expiredIdle.status, 'EXPIRED');

  // Create fresh session and verify absolute 7d expiry cannot be bypassed even with activity
  const { cookieToken: absCookie } = await svc.createSession({ userId: user.id });
  for (let day = 1; day <= 6; day++) {
    now += 24 * 60 * 60 * 1000;
    // keep alive within 24h windows
    now -= 60 * 60 * 1000;
    const step = await svc.validateSession(absCookie);
    assert.equal(step.status, 'VALID');
    now += 60 * 60 * 1000;
  }
  now += 24 * 60 * 60 * 1000 + 1000;
  const expiredAbs = await svc.validateSession(absCookie);
  assert.equal(expiredAbs.status, 'EXPIRED');
});

test('2. Session rotation: sliding grace window for parallel fetches vs immediate revocation on explicit rotation', async () => {
  let now = Date.UTC(2026, 5, 1, 12, 0, 0);
  const repo = new InMemorySessionRepository();
  const user = makeUserRow();
  repo.seedUser(user);

  const svc = new ServerSessionService({
    repo,
    getHmacSecret: () => TEST_SECRET,
    nowFn: () => now,
    rotationIntervalMs: 60 * 60 * 1000,
    rotationGraceMs: 15 * 1000,
  });

  const { cookieToken: initialCookie, session: initialSession } =
    await svc.createSession({ userId: user.id });

  // Advance 61 minutes -> automatic sliding rotation triggers on validateSession
  now += 61 * 60 * 1000;
  const rotatedRes = await svc.validateSession(initialCookie, { rotateIfDue: true });
  assert.equal(rotatedRes.status, 'VALID');
  assert.ok(rotatedRes.status === 'VALID' && rotatedRes.rotatedCookieToken);
  if (rotatedRes.status !== 'VALID') throw new Error('Expected VALID');

  const rotatedCookie = rotatedRes.rotatedCookieToken!;
  assert.notEqual(rotatedCookie, initialCookie);
  assert.equal(rotatedRes.session.rotatedFromId, initialSession.id);

  // Within 15s grace window, concurrent fetch with old cookie is still accepted
  now += 5 * 1000;
  const withinGrace = await svc.validateSession(initialCookie);
  assert.equal(withinGrace.status, 'VALID');

  // Past 15s grace window, old cookie is permanently REVOKED
  now += 11 * 1000;
  const afterGrace = await svc.validateSession(initialCookie);
  assert.equal(afterGrace.status, 'REVOKED');

  // New rotated cookie remains valid
  const newValid = await svc.validateSession(rotatedCookie);
  assert.equal(newValid.status, 'VALID');

  // Explicit security rotation (e.g. password change / privilege escalation) has ZERO grace window
  const explicitRotated = await svc.rotateSession(rotatedRes.session, {
    reason: 'PASSWORD_CHANGE',
    allowGraceWindow: false,
  });
  assert.equal(explicitRotated.rotated, true);
  const immediateOld = await svc.validateSession(rotatedCookie);
  assert.equal(immediateOld.status, 'REVOKED');
  const explicitNew = await svc.validateSession(explicitRotated.cookieToken);
  assert.equal(explicitNew.status, 'VALID');
});

test('3. Logout, logout-all, deactivation, and password reset revoke sessions cleanly', async () => {
  const now = Date.UTC(2026, 5, 1, 12, 0, 0);
  const repo = new InMemorySessionRepository();
  const user = makeUserRow();
  repo.seedUser(user);

  const svc = new ServerSessionService({
    repo,
    getHmacSecret: () => TEST_SECRET,
    nowFn: () => now,
  });

  const s1 = await svc.createSession({ userId: user.id, userAgent: 'Device-1' });
  const s2 = await svc.createSession({ userId: user.id, userAgent: 'Device-2' });
  const s3 = await svc.createSession({ userId: user.id, userAgent: 'Device-3' });

  // Single-device logout revokes only s1
  assert.equal(await svc.revokeSessionByCookie(s1.cookieToken, 'USER_LOGOUT'), true);
  assert.equal((await svc.validateSession(s1.cookieToken)).status, 'REVOKED');
  assert.equal((await svc.validateSession(s2.cookieToken)).status, 'VALID');
  assert.equal((await svc.validateSession(s3.cookieToken)).status, 'VALID');

  // Revoke all except s2 (like password change keeping current browser)
  const revokedOthers = await svc.revokeAllUserSessions(
    user.id,
    'PASSWORD_CHANGE',
    s2.session.sessionId
  );
  assert.equal(revokedOthers, 1);
  assert.equal((await svc.validateSession(s3.cookieToken)).status, 'REVOKED');
  assert.equal((await svc.validateSession(s2.cookieToken)).status, 'VALID');

  // Revoke remaining sessions (like logout-all or password reset)
  const revokedAll = await svc.revokeAllUserSessions(user.id, 'PASSWORD_RESET');
  assert.equal(revokedAll, 1);
  assert.equal((await svc.validateSession(s2.cookieToken)).status, 'REVOKED');

  // Inactive user cannot authenticate even with unrevoked session
  const s4 = await svc.createSession({ userId: user.id });
  const seededUser = repo.users.get(user.id)!;
  seededUser.isActive = false;
  assert.equal((await svc.validateSession(s4.cookieToken)).status, 'INACTIVE');
});

test('4. HTTP-only cookie attributes & CSRF protection headers are enforced', () => {
  const secureCookie = serializeSessionCookie('pds.abc.def.ghi', {
    secure: true,
    maxAgeSeconds: 604800,
  });
  assert.match(secureCookie, /^prodrivers_session=pds\.abc\.def\.ghi/);
  assert.match(secureCookie, /HttpOnly/);
  assert.match(secureCookie, /Secure/);
  assert.match(secureCookie, /SameSite=None/);
  assert.match(secureCookie, /Partitioned/);
  assert.match(secureCookie, /Path=\//);

  const cleared = serializeClearSessionCookie({ secure: true });
  assert.match(cleared, /Max-Age=0/);
  assert.match(cleared, /HttpOnly/);
  assert.match(cleared, /Secure/);

  const parsed = parseCookieHeader(`other=1; ${SESSION_COOKIE_NAME}=pds.x.y.z`);
  assert.equal(parsed[SESSION_COOKIE_NAME], 'pds.x.y.z');

  assert.equal(
    isHttpsRequest({ headers: { 'x-forwarded-proto': 'https' } }),
    true
  );
  assert.equal(isHttpsRequest({ protocol: 'http', headers: {} }), false);

  // CSRF guard rules
  assert.equal(
    verifyCookieCsrfProtection({ method: 'GET', headers: {} }),
    true
  );
  assert.equal(
    verifyCookieCsrfProtection({
      method: 'POST',
      headers: { host: 'app.prodrivers.ng', origin: 'https://evil.attacker' },
    }),
    false
  );
  assert.equal(
    verifyCookieCsrfProtection({
      method: 'POST',
      headers: { host: 'app.prodrivers.ng', origin: 'null' },
    }),
    false
  );
  assert.equal(
    verifyCookieCsrfProtection({
      method: 'POST',
      headers: { host: 'app.prodrivers.ng' },
    }),
    false
  );
  assert.equal(
    verifyCookieCsrfProtection({
      method: 'POST',
      headers: {
        host: 'app.prodrivers.ng',
        origin: 'https://app.prodrivers.ng',
      },
    }),
    true
  );
  assert.equal(
    verifyCookieCsrfProtection({
      method: 'POST',
      headers: {
        'x-forwarded-host': 'preview.prodrivers.ng',
        origin: 'https://preview.prodrivers.ng',
      },
    }),
    true
  );
  assert.equal(
    verifyCookieCsrfProtection({
      method: 'POST',
      headers: {
        host: 'app.prodrivers.ng',
        'x-requested-with': 'XMLHttpRequest',
      },
    }),
    true
  );
});

test('5. HTTP cookie lifecycle: login -> browser refresh (/api/auth/me) -> rotate -> CSRF rejection -> logout revocation', async () => {
  let now = Date.UTC(2026, 5, 1, 12, 0, 0);
  const repo = new InMemorySessionRepository();
  const user = makeUserRow({ id: 505, email: 'http.session@example.com' });
  repo.seedUser(user);

  const svc = new ServerSessionService({
    repo,
    getHmacSecret: () => TEST_SECRET,
    nowFn: () => now,
  });

  const requireAuthMw = createRequireAuthMiddleware({ sessionSvc: svc });
  const app = express();
  app.use(express.json());

  app.post('/api/auth/login', async (req, res) => {
    const { cookieToken } = await svc.createSession({
      userId: user.id,
      authMethod: 'PASSWORD',
      userAgent: req.headers['user-agent'] ?? null,
      ipAddress: '127.0.0.1',
    });
    setSessionCookieOnResponse(res, req, cookieToken);
    res.json({ user: { id: user.id, email: user.email, role: user.role } });
  });

  app.get('/api/auth/me', requireAuthMw, (req: AuthRequest, res) => {
    res.json({
      user: req.authUser,
      sessionId: req.authSession?.sessionId,
      authMethod: req.authMethod,
    });
  });

  app.post('/api/auth/session/rotate', requireAuthMw, async (req: AuthRequest, res) => {
    const rotated = await svc.rotateSession(req.authSession!, {
      reason: 'EXPLICIT_ROTATE',
      allowGraceWindow: false,
    });
    setSessionCookieOnResponse(res, req, rotated.cookieToken);
    res.json({ sessionId: rotated.session.sessionId });
  });

  app.post('/api/auth/logout', async (req, res) => {
    const rawCookie = getSessionCookieFromRequest(req);
    if (rawCookie && !verifyCookieCsrfProtection(req)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN' } });
    }
    if (rawCookie) {
      await svc.revokeSessionByCookie(rawCookie, 'USER_LOGOUT');
    }
    clearSessionCookieOnResponse(res, req);
    res.json({ success: true });
  });

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Login: receives Set-Cookie HttpOnly, no token in JSON body
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: user.email }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = (await loginRes.json()) as {
      token?: unknown;
      user: { email: string };
    };
    assert.equal(loginJson.token, undefined);
    assert.equal(loginJson.user.email, user.email);

    const setCookie1 = loginRes.headers.get('set-cookie') || '';
    assert.match(setCookie1, /prodrivers_session=pds\./);
    assert.match(setCookie1, /HttpOnly/);
    const cookiePair1 = setCookie1.split(';')[0];

    // Simulated browser refresh: GET /api/auth/me with cookie only (no Bearer header)
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: cookiePair1 },
    });
    assert.equal(meRes.status, 200);
    const meJson = (await meRes.json()) as {
      user: { email: string };
      sessionId: string;
      authMethod: string;
    };
    assert.equal(meJson.user.email, user.email);
    assert.equal(meJson.authMethod, 'cookie');
    assert.ok(meJson.sessionId);

    // Cross-origin POST with cookie is rejected (CSRF protection)
    const csrfBlocked = await fetch(`${baseUrl}/api/auth/session/rotate`, {
      method: 'POST',
      headers: {
        Cookie: cookiePair1,
        Origin: 'https://evil-site.example',
      },
    });
    assert.equal(csrfBlocked.status, 403);

    // Explicit rotation with X-Requested-With rotates cookie and invalidates old cookie immediately
    const rotateRes = await fetch(`${baseUrl}/api/auth/session/rotate`, {
      method: 'POST',
      headers: {
        Cookie: cookiePair1,
        'X-Requested-With': 'XMLHttpRequest',
      },
    });
    assert.equal(rotateRes.status, 200);
    const setCookie2 = rotateRes.headers.get('set-cookie') || '';
    const cookiePair2 = setCookie2.split(';')[0];
    assert.notEqual(cookiePair2, cookiePair1);

    const oldCookieAttempt = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: cookiePair1 },
    });
    assert.equal(oldCookieAttempt.status, 401);

    const newCookieAttempt = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: cookiePair2 },
    });
    assert.equal(newCookieAttempt.status, 200);

    // Logout clears cookie and revokes server session
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Cookie: cookiePair2,
        'X-Requested-With': 'XMLHttpRequest',
      },
    });
    assert.equal(logoutRes.status, 200);
    const logoutSetCookie = logoutRes.headers.get('set-cookie') || '';
    assert.match(logoutSetCookie, /Max-Age=0/);

    // Replaying revoked cookie after logout returns 401
    const replayAfterLogout = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: cookiePair2 },
    });
    assert.equal(replayAfterLogout.status, 401);

    // Advance time to ensure no errors on expiry path with fresh cookie
    now += 1000;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('6. DrizzleSessionRepository persists, rotates, and revokes sessions in PostgreSQL user_sessions', async () => {
  const repo = new DrizzleSessionRepository(db);
  const uniqueEmail = `session-db-test-${Date.now()}@example.com`;
  const [insertedUser] = await db
    .insert(users)
    .values({
      uid: `test_sess_${Date.now()}`,
      email: uniqueEmail,
      fullName: 'DB Session Tester',
      role: 'CUSTOMER',
      isActive: true,
    })
    .returning();

  try {
    const svc = new ServerSessionService({
      repo,
      getHmacSecret: () => TEST_SECRET,
    });

    const created = await svc.createSession({
      userId: insertedUser.id,
      authMethod: 'PASSWORD',
      userAgent: 'DrizzleTest/1.0',
      ipAddress: '127.0.0.1',
    });

    const validated = await svc.validateSession(created.cookieToken);
    assert.equal(validated.status, 'VALID');

    const rotated = await svc.rotateSession(created.session, {
      reason: 'EXPLICIT_ROTATE',
      allowGraceWindow: false,
    });
    assert.equal(rotated.rotated, true);

    const [oldDbRow] = await db
      .select()
      .from(userSessions)
      .where(eq(userSessions.sessionId, created.session.sessionId))
      .limit(1);
    assert.ok(oldDbRow?.revokedAt);
    assert.equal(oldDbRow?.revokedReason, 'EXPLICIT_ROTATE');

    const revoked = await svc.revokeSessionByCookie(rotated.cookieToken, 'USER_LOGOUT');
    assert.equal(revoked, true);

    const afterLogout = await svc.validateSession(rotated.cookieToken);
    assert.equal(afterLogout.status, 'REVOKED');
  } finally {
    await db.delete(users).where(eq(users.id, insertedUser.id));
  }
});

test('7. Migration & frontend code never store auth tokens in localStorage and use cookie credentials', () => {
  const migrationPath = path.resolve('drizzle/0003_auth_sessions.sql');
  assert.equal(fs.existsSync(migrationPath), true);
  const migrationSql = fs.readFileSync(migrationPath, 'utf8');
  assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS user_sessions/i);
  assert.match(migrationSql, /token_hash TEXT NOT NULL UNIQUE/i);

  const authCtxSrc = fs.readFileSync(path.resolve('src/context/AuthContext.tsx'), 'utf8');
  assert.equal(/localStorage|sessionStorage/i.test(authCtxSrc), false);
  assert.equal(/memoryTokenRef/.test(authCtxSrc), false);
  assert.match(authCtxSrc, /\/api\/auth\/me/);
  assert.match(authCtxSrc, /\/api\/auth\/logout/);

  const apiSrc = fs.readFileSync(path.resolve('src/lib/api.ts'), 'utf8');
  assert.equal(/localStorage|sessionStorage/i.test(apiSrc), false);
  assert.match(apiSrc, /credentials:\s*options\.credentials\s*\?\?\s*'include'/);
  assert.match(apiSrc, /credentials:\s*'include'/);
  assert.match(apiSrc, /X-Requested-With/);
});
