import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import {
  adminAuditLogs,
  adminBootstrapTokens,
  platformSettings,
  users,
} from '../src/db/schema.ts';
import {
  ADMIN_BOOTSTRAP_DISABLED_KEY,
  ADMIN_BOOTSTRAP_DISABLED_META_KEY,
  AdminBootstrapService,
  DrizzleAdminBootstrapRepository,
  hashBootstrapToken,
  type AdminAuditLogRecord,
  type AdminBootstrapRepository,
  type AdminBootstrapTokenRecord,
  type AdminBootstrapTransaction,
} from '../src/server/admin-bootstrap.ts';
import {
  createRequireAuthMiddleware,
  isApprovedBootstrapIdentity,
  parseApprovedBootstrapEmails,
  requireRole,
  resolveRoleAssignment,
  setSessionCookieOnResponse,
  verifyAdminBootstrapToken,
  type AuthRequest,
} from '../src/server/auth.ts';
import { AUTH_ERROR_CODES, AuthAppError, sendAuthError } from '../src/server/auth-errors.ts';
import {
  ServerSessionService,
  type SessionRepository,
  type SessionUserRow,
  type SessionWithUser,
  type UserSessionRecord,
} from '../src/server/sessions.ts';

const STRONG_BOOTSTRAP_SECRET =
  'prod_only_9f8e7d6c5b4a39281726354453627180_entropy';
const STRONG_ROTATED_SECRET =
  'rotated_9a8b7c6d5e4f30291827364554637281_entropy';
const TEST_SESSION_SECRET =
  'unit_test_session_secret_with_at_least_32_characters';

function makeUser(overrides: Partial<SessionUserRow> = {}): SessionUserRow {
  return {
    id: overrides.id ?? 1,
    uid: overrides.uid ?? `uid_${overrides.id ?? 1}`,
    email: overrides.email ?? 'customer@example.com',
    fullName: overrides.fullName ?? 'Test User',
    phone: overrides.phone ?? '+234 800 000 0000',
    role: overrides.role ?? 'CUSTOMER',
    passwordHash: overrides.passwordHash ?? 'salt:hash',
    avatarUrl: null,
    defaultPickupLocation: null,
    onboardingCompleted: true,
    notificationPrefs: {
      bookingAlerts: true,
      paymentAlerts: true,
      marketingEmails: false,
    },
    isActive: overrides.isActive ?? true,
    isDemo: overrides.isDemo ?? false,
    createdAt: overrides.createdAt ?? new Date('2026-01-01T00:00:00Z'),
  };
}

class InMemoryBootstrapRepo implements AdminBootstrapRepository {
  users = new Map<number, SessionUserRow>();
  tokens = new Map<string, AdminBootstrapTokenRecord>();
  auditLogs: AdminAuditLogRecord[] = [];
  settings = new Map<string, string>();
  private nextTokenId = 1;
  private nextAuditId = 1;
  private lockTail: Promise<void> = Promise.resolve();

  seedUser(user: SessionUserRow) {
    this.users.set(user.id, { ...user });
  }

  seedGrant(params: {
    rawToken: string;
    approvedEmail: string;
    expiresAt: Date;
    revokedAt?: Date | null;
  }) {
    const tokenHash = hashBootstrapToken(params.rawToken);
    const rec: AdminBootstrapTokenRecord = {
      id: this.nextTokenId++,
      tokenHash,
      tokenPrefix: tokenHash.slice(0, 8),
      approvedEmail: params.approvedEmail.trim().toLowerCase(),
      source: 'ONE_TIME_GRANT',
      createdByUserId: null,
      usedByUserId: null,
      usedAt: null,
      revokedAt: params.revokedAt ?? null,
      expiresAt: params.expiresAt,
      createdAt: new Date(),
    };
    this.tokens.set(tokenHash, rec);
    return { ...rec };
  }

  async withBootstrapLock<T>(
    fn: (tx: AdminBootstrapTransaction) => Promise<T>
  ): Promise<T> {
    const prev = this.lockTail;
    let release!: () => void;
    this.lockTail = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      const tx: AdminBootstrapTransaction = {
        isBootstrapDisabled: async () =>
          this.settings.get(ADMIN_BOOTSTRAP_DISABLED_KEY) === 'true',
        setBootstrapDisabled: async ({ disabledAt, disabledByUserId, reason }) => {
          this.settings.set(ADMIN_BOOTSTRAP_DISABLED_KEY, 'true');
          this.settings.set(
            ADMIN_BOOTSTRAP_DISABLED_META_KEY,
            JSON.stringify({
              disabled: true,
              disabledAt: disabledAt.toISOString(),
              disabledByUserId,
              reason,
            })
          );
        },
        findUserById: async (userId) => {
          const u = this.users.get(userId);
          return u ? { ...u } : null;
        },
        countActiveNonDemoAdmins: async () => {
          let total = 0;
          for (const u of this.users.values()) {
            if (u.role === 'ADMIN' && u.isActive && !u.isDemo) {
              total++;
            }
          }
          return total;
        },
        findBootstrapTokenByHash: async (tokenHash) => {
          const t = this.tokens.get(tokenHash);
          return t ? { ...t } : null;
        },
        recordConsumedEnvToken: async (params) => {
          const rec: AdminBootstrapTokenRecord = {
            id: this.nextTokenId++,
            tokenHash: params.tokenHash,
            tokenPrefix: params.tokenPrefix,
            approvedEmail: params.approvedEmail,
            source: 'ENV_BOOTSTRAP',
            createdByUserId: null,
            usedByUserId: params.usedByUserId,
            usedAt: params.usedAt,
            revokedAt: null,
            expiresAt: params.usedAt,
            createdAt: params.usedAt,
          };
          this.tokens.set(rec.tokenHash, rec);
          return { ...rec };
        },
        consumeGrantedToken: async ({ tokenId, usedByUserId, usedAt }) => {
          for (const rec of this.tokens.values()) {
            if (
              rec.id === tokenId &&
              rec.usedAt === null &&
              rec.revokedAt === null
            ) {
              rec.usedByUserId = usedByUserId;
              rec.usedAt = usedAt;
              return true;
            }
          }
          return false;
        },
        revokeUnusedGrants: async (revokedAt) => {
          let count = 0;
          for (const rec of this.tokens.values()) {
            if (rec.usedAt === null && rec.revokedAt === null) {
              rec.revokedAt = revokedAt;
              count++;
            }
          }
          return count;
        },
        promoteUserToAdmin: async (userId) => {
          const u = this.users.get(userId)!;
          u.role = 'ADMIN';
          return { ...u };
        },
        insertAuditLog: async (entry) => {
          const rec: AdminAuditLogRecord = {
            id: this.nextAuditId++,
            eventType: entry.eventType,
            outcome: entry.outcome,
            actorUserId: entry.actorUserId ?? null,
            actorEmail: entry.actorEmail ?? null,
            targetUserId: entry.targetUserId ?? null,
            targetEmail: entry.targetEmail ?? null,
            tokenFingerprint: entry.tokenFingerprint ?? null,
            reason: entry.reason,
            ipAddress: entry.ipAddress ?? null,
            userAgent: entry.userAgent ?? null,
            metadata: entry.metadata ?? null,
            createdAt: entry.createdAt,
          };
          this.auditLogs.push(rec);
          return { ...rec };
        },
      };
      return await fn(tx);
    } finally {
      release();
    }
  }

  async isBootstrapDisabled(): Promise<boolean> {
    return this.settings.get(ADMIN_BOOTSTRAP_DISABLED_KEY) === 'true';
  }

  async countActiveNonDemoAdmins(): Promise<number> {
    let total = 0;
    for (const u of this.users.values()) {
      if (u.role === 'ADMIN' && u.isActive && !u.isDemo) {
        total++;
      }
    }
    return total;
  }

  async insertAuditLogOutsideTx(entry: {
    eventType: string;
    outcome: 'ALLOWED' | 'DENIED';
    actorUserId?: number | null;
    actorEmail?: string | null;
    targetUserId?: number | null;
    targetEmail?: string | null;
    tokenFingerprint?: string | null;
    reason: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    metadata?: Record<string, unknown> | null;
    createdAt?: Date;
  }): Promise<AdminAuditLogRecord> {
    const rec: AdminAuditLogRecord = {
      id: this.nextAuditId++,
      eventType: entry.eventType,
      outcome: entry.outcome,
      actorUserId: entry.actorUserId ?? null,
      actorEmail: entry.actorEmail ?? null,
      targetUserId: entry.targetUserId ?? null,
      targetEmail: entry.targetEmail ?? null,
      tokenFingerprint: entry.tokenFingerprint ?? null,
      reason: entry.reason,
      ipAddress: entry.ipAddress ?? null,
      userAgent: entry.userAgent ?? null,
      metadata: entry.metadata ?? null,
      createdAt: entry.createdAt ?? new Date(),
    };
    this.auditLogs.push(rec);
    return { ...rec };
  }

  async listRecentAuditLogs(limit = 50): Promise<AdminAuditLogRecord[]> {
    return [...this.auditLogs].reverse().slice(0, limit);
  }
}

class InMemorySessionRepo implements SessionRepository {
  private nextId = 1;
  users: Map<number, SessionUserRow>;
  sessions = new Map<string, UserSessionRecord>();

  constructor(usersMap: Map<number, SessionUserRow>) {
    this.users = usersMap;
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
      expiresAt: params.expiresAt,
      idleExpiresAt: params.idleExpiresAt,
      rotatedFromId: params.rotatedFromId ?? null,
      graceUntil: null,
      revokedAt: null,
      revokedReason: null,
      lastSeenAt: params.now,
      createdAt: params.now,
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
        s.revokedAt = params.revokedAt;
        s.revokedReason = params.revokedReason;
        s.graceUntil = params.graceUntil;
        return true;
      }
    }
    return false;
  }

  async touchSessionActivity(): Promise<void> {}
  async revokeBySessionId(): Promise<boolean> {
    return false;
  }
  async revokeAllForUser(): Promise<number> {
    return 0;
  }
}

test('1. verifyAdminBootstrapToken enforces 32+ chars, placeholder rejection, kill switch, and approved identities', () => {
  // Rejects < 32 chars
  assert.equal(
    verifyAdminBootstrapToken('short_secret_24_chars_00', {
      env: {
        ADMIN_BOOTSTRAP_TOKEN: 'short_secret_24_chars_00',
        ADMIN_BOOTSTRAP_EMAILS: 'ops@prodrivers.ng',
      },
      email: 'ops@prodrivers.ng',
    }),
    false
  );

  // Rejects weak placeholder secrets even when >= 32 chars
  const placeholder = 'changeme_bootstrap_secret_with_36_chars';
  assert.equal(
    verifyAdminBootstrapToken(placeholder, {
      env: {
        ADMIN_BOOTSTRAP_TOKEN: placeholder,
        ADMIN_BOOTSTRAP_EMAILS: 'ops@prodrivers.ng',
      },
      email: 'ops@prodrivers.ng',
    }),
    false
  );

  // Rejects when ADMIN_BOOTSTRAP_ENABLED=false
  assert.equal(
    verifyAdminBootstrapToken(STRONG_BOOTSTRAP_SECRET, {
      env: {
        ADMIN_BOOTSTRAP_ENABLED: 'false',
        ADMIN_BOOTSTRAP_TOKEN: STRONG_BOOTSTRAP_SECRET,
        ADMIN_BOOTSTRAP_EMAILS: 'ops@prodrivers.ng',
      },
      email: 'ops@prodrivers.ng',
    }),
    false
  );

  // Rejects arbitrary non-approved email even with exact token
  assert.equal(
    verifyAdminBootstrapToken(STRONG_BOOTSTRAP_SECRET, {
      env: {
        ADMIN_BOOTSTRAP_TOKEN: STRONG_BOOTSTRAP_SECRET,
        ADMIN_BOOTSTRAP_EMAILS: 'ops@prodrivers.ng',
      },
      email: 'attacker@example.com',
    }),
    false
  );

  // Rejects when no approved identities are configured
  assert.equal(
    verifyAdminBootstrapToken(STRONG_BOOTSTRAP_SECRET, {
      env: {
        ADMIN_BOOTSTRAP_TOKEN: STRONG_BOOTSTRAP_SECRET,
      },
      email: 'ops@prodrivers.ng',
    }),
    false
  );

  // Rejects demo emails even if placed in ADMIN_BOOTSTRAP_EMAILS
  const demoEnv = {
    ADMIN_BOOTSTRAP_TOKEN: STRONG_BOOTSTRAP_SECRET,
    ADMIN_BOOTSTRAP_EMAILS: 'admin@demo.prodrivers.ng, founder@company.com',
  };
  assert.equal(parseApprovedBootstrapEmails(demoEnv).has('admin@demo.prodrivers.ng'), false);
  assert.equal(isApprovedBootstrapIdentity('admin@demo.prodrivers.ng', demoEnv), false);
  assert.equal(
    verifyAdminBootstrapToken(STRONG_BOOTSTRAP_SECRET, {
      env: demoEnv,
      email: 'admin@demo.prodrivers.ng',
    }),
    false
  );

  // Approves exact matching token + approved non-demo email + enabled bootstrap
  assert.equal(
    verifyAdminBootstrapToken(STRONG_BOOTSTRAP_SECRET, {
      env: demoEnv,
      email: 'FOUNDER@COMPANY.COM',
    }),
    true
  );

  // Falls back to ADMIN_EMAILS when ADMIN_BOOTSTRAP_EMAILS is unset
  assert.equal(
    verifyAdminBootstrapToken(STRONG_BOOTSTRAP_SECRET, {
      env: {
        ADMIN_BOOTSTRAP_TOKEN: STRONG_BOOTSTRAP_SECRET,
        ADMIN_EMAILS: 'security@prodrivers.ng',
      },
      email: 'security@prodrivers.ng',
    }),
    true
  );
});

test('2. Arbitrary authenticated user cannot escalate to ADMIN with global token; replay and existing-admin bypass are blocked', async () => {
  const repo = new InMemoryBootstrapRepo();
  const attacker = makeUser({ id: 10, email: 'attacker@example.com', role: 'CUSTOMER' });
  const demoUser = makeUser({
    id: 11,
    email: 'operator@demo.prodrivers.ng',
    role: 'CUSTOMER',
    isDemo: true,
  });
  const approved1 = makeUser({ id: 12, email: 'founder@prodrivers.ng', role: 'CUSTOMER' });
  const approved2 = makeUser({ id: 13, email: 'backup-ops@prodrivers.ng', role: 'CUSTOMER' });
  repo.seedUser(attacker);
  repo.seedUser(demoUser);
  repo.seedUser(approved1);
  repo.seedUser(approved2);

  const env: NodeJS.ProcessEnv = {
    ADMIN_BOOTSTRAP_TOKEN: STRONG_BOOTSTRAP_SECRET,
    ADMIN_BOOTSTRAP_EMAILS: 'founder@prodrivers.ng, backup-ops@prodrivers.ng',
  };

  const svc = new AdminBootstrapService({ repo });

  // 1) Self-role elevation via resolveRoleAssignment blocked
  assert.equal(
    resolveRoleAssignment({
      email: attacker.email,
      emailVerified: true,
      requestedRole: 'ADMIN',
      adminEmailsEnv: 'founder@prodrivers.ng',
    }),
    'CUSTOMER'
  );

  // 2) Arbitrary user with valid global token is denied + audit logged
  await assert.rejects(
    () =>
      svc.provisionAdmin({
        userId: attacker.id,
        providedToken: STRONG_BOOTSTRAP_SECRET,
        ipAddress: '198.51.100.10',
        userAgent: 'ExploitScript/1.0',
        env,
      }),
    (err: unknown) =>
      err instanceof AuthAppError && err.statusCode === 403 && err.code === 'FORBIDDEN'
  );
  assert.equal(repo.users.get(attacker.id)?.role, 'CUSTOMER');

  // 3) Demo user is denied
  await assert.rejects(
    () =>
      svc.provisionAdmin({
        userId: demoUser.id,
        providedToken: STRONG_BOOTSTRAP_SECRET,
        ipAddress: '198.51.100.11',
        env,
      }),
    AuthAppError
  );
  assert.equal(repo.users.get(demoUser.id)?.role, 'CUSTOMER');

  // 4) Empty allowlist denies even approved1
  await assert.rejects(
    () =>
      svc.provisionAdmin({
        userId: approved1.id,
        providedToken: STRONG_BOOTSTRAP_SECRET,
        ipAddress: '198.51.100.12',
        env: { ADMIN_BOOTSTRAP_TOKEN: STRONG_BOOTSTRAP_SECRET },
      }),
    AuthAppError
  );

  // 5) Approved user succeeds once; token hash consumed, plaintext never stored, bootstrap deactivated
  const provisioned = await svc.provisionAdmin({
    userId: approved1.id,
    providedToken: STRONG_BOOTSTRAP_SECRET,
    ipAddress: '203.0.113.5',
    userAgent: 'AdminBrowser/1.0',
    env,
  });
  assert.equal(provisioned.user.role, 'ADMIN');
  assert.equal(repo.settings.get(ADMIN_BOOTSTRAP_DISABLED_KEY), 'true');

  const consumedHash = hashBootstrapToken(STRONG_BOOTSTRAP_SECRET);
  const storedToken = repo.tokens.get(consumedHash);
  assert.ok(storedToken?.usedAt);
  assert.equal(storedToken?.usedByUserId, approved1.id);
  assert.equal(JSON.stringify(storedToken).includes(STRONG_BOOTSTRAP_SECRET), false);

  // 6) Replay by second approved user with SAME token fails (bootstrap deactivated)
  await assert.rejects(
    () =>
      svc.provisionAdmin({
        userId: approved2.id,
        providedToken: STRONG_BOOTSTRAP_SECRET,
        ipAddress: '203.0.113.6',
        env,
      }),
    AuthAppError
  );
  assert.equal(repo.users.get(approved2.id)?.role, 'CUSTOMER');

  // 7) Even with a rotated env token, deactivated bootstrap stays blocked
  await assert.rejects(
    () =>
      svc.provisionAdmin({
        userId: approved2.id,
        providedToken: STRONG_ROTATED_SECRET,
        ipAddress: '203.0.113.6',
        env: {
          ...env,
          ADMIN_BOOTSTRAP_TOKEN: STRONG_ROTATED_SECRET,
        },
      }),
    AuthAppError
  );

  // 8) Even if disabled flag were cleared manually, existing active admin OR consumed token hash still blocks replay
  repo.settings.delete(ADMIN_BOOTSTRAP_DISABLED_KEY);
  await assert.rejects(
    () =>
      svc.provisionAdmin({
        userId: approved2.id,
        providedToken: STRONG_BOOTSTRAP_SECRET,
        ipAddress: '203.0.113.6',
        env,
      }),
    AuthAppError
  );

  // Verify complete audit trail (denials, success, deactivation, zero raw secrets)
  const serializedLogs = JSON.stringify(repo.auditLogs);
  assert.equal(serializedLogs.includes(STRONG_BOOTSTRAP_SECRET), false);
  assert.equal(
    repo.auditLogs.some(
      (l) =>
        l.eventType === 'BOOTSTRAP_REJECTED' &&
        l.outcome === 'DENIED' &&
        l.actorEmail === attacker.email &&
        l.reason === 'IDENTITY_NOT_APPROVED'
    ),
    true
  );
  assert.equal(
    repo.auditLogs.some(
      (l) =>
        l.eventType === 'BOOTSTRAP_SUCCEEDED' &&
        l.outcome === 'ALLOWED' &&
        l.actorEmail === approved1.email
    ),
    true
  );
  assert.equal(
    repo.auditLogs.some((l) => l.eventType === 'BOOTSTRAP_DEACTIVATED'),
    true
  );
});

test('3. Concurrent bootstrap race allows at most one elevation and denies all racing requests', async () => {
  const repo = new InMemoryBootstrapRepo();
  const candidates = [1, 2, 3, 4, 5].map((id) =>
    makeUser({ id, email: `ops${id}@prodrivers.ng`, role: 'CUSTOMER' })
  );
  for (const c of candidates) repo.seedUser(c);

  const env: NodeJS.ProcessEnv = {
    ADMIN_BOOTSTRAP_TOKEN: STRONG_BOOTSTRAP_SECRET,
    ADMIN_BOOTSTRAP_EMAILS: candidates.map((c) => c.email).join(','),
  };

  const svc = new AdminBootstrapService({ repo });
  const results = await Promise.allSettled(
    candidates.map((c) =>
      svc.provisionAdmin({
        userId: c.id,
        providedToken: STRONG_BOOTSTRAP_SECRET,
        ipAddress: `192.0.2.${c.id}`,
        env,
      })
    )
  );

  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 4);

  let adminCount = 0;
  for (const u of repo.users.values()) {
    if (u.role === 'ADMIN') adminCount++;
  }
  assert.equal(adminCount, 1);
});

test('4. Email-bound single-use DB grant rejects wrong identity and revokes unused grants on completion or deactivation', async () => {
  const repo = new InMemoryBootstrapRepo();
  const wrongUser = makeUser({ id: 20, email: 'other@example.com', role: 'CUSTOMER' });
  const grantee = makeUser({ id: 21, email: 'lead.ops@prodrivers.ng', role: 'CUSTOMER' });
  const existingAdmin = makeUser({ id: 22, email: 'root@prodrivers.ng', role: 'ADMIN' });
  repo.seedUser(wrongUser);
  repo.seedUser(grantee);
  repo.seedUser(existingAdmin);

  const grantToken1 = 'grant_one_time_9182736455647382910abcdef12345';
  const grantToken2 = 'grant_unused_10293847566574839201fedcba654321';
  repo.seedGrant({
    rawToken: grantToken1,
    approvedEmail: grantee.email,
    expiresAt: new Date(Date.now() + 3600_000),
  });
  repo.seedGrant({
    rawToken: grantToken2,
    approvedEmail: wrongUser.email,
    expiresAt: new Date(Date.now() + 3600_000),
  });

  const svc = new AdminBootstrapService({ repo });

  // Wrong user cannot redeem grantee's token
  await assert.rejects(
    () =>
      svc.provisionAdmin({
        userId: wrongUser.id,
        providedToken: grantToken1,
        env: {},
      }),
    AuthAppError
  );

  // Explicit admin deactivation disables bootstrap and revokes unused grants
  const deactivated = await svc.deactivateBootstrap({
    actorUserId: existingAdmin.id,
    actorEmail: existingAdmin.email,
    reason: 'Locked before go-live',
    ipAddress: '10.0.0.5',
  });
  assert.equal(deactivated.deactivated, true);
  assert.equal(deactivated.revokedGrants, 2);

  // Grantee cannot use grantToken1 after deactivation
  await assert.rejects(
    () =>
      svc.provisionAdmin({
        userId: grantee.id,
        providedToken: grantToken1,
        env: {},
      }),
    AuthAppError
  );
  assert.equal(repo.users.get(grantee.id)?.role, 'CUSTOMER');
});

test('5. HTTP integration: /api/auth/admin-bootstrap rotates session cookie on escalation, blocks non-approved users, and exposes admin audit endpoints only to ADMIN', async () => {
  const repo = new InMemoryBootstrapRepo();
  const attacker = makeUser({ id: 30, email: 'customer.user@example.com', role: 'CUSTOMER' });
  const founder = makeUser({ id: 31, email: 'founder.ops@prodrivers.ng', role: 'CUSTOMER' });
  repo.seedUser(attacker);
  repo.seedUser(founder);

  const sessionRepo = new InMemorySessionRepo(repo.users);
  const sessionSvc = new ServerSessionService({
    repo: sessionRepo,
    getHmacSecret: () => TEST_SESSION_SECRET,
  });
  const bootstrapSvc = new AdminBootstrapService({ repo });
  const requireAuthMw = createRequireAuthMiddleware({ sessionSvc });

  const testEnv: NodeJS.ProcessEnv = {
    ADMIN_BOOTSTRAP_TOKEN: STRONG_BOOTSTRAP_SECRET,
    ADMIN_BOOTSTRAP_EMAILS: 'founder.ops@prodrivers.ng',
  };

  const app = express();
  app.use(express.json());

  app.post('/test/login', async (req, res) => {
    const userId = Number(req.body.userId);
    const { cookieToken } = await sessionSvc.createSession({ userId });
    setSessionCookieOnResponse(res, req, cookieToken);
    res.json({ ok: true });
  });

  app.post('/api/auth/admin-bootstrap', requireAuthMw, async (req: AuthRequest, res) => {
    try {
      const providedToken =
        req.body?.bootstrapToken ?? req.headers['x-admin-bootstrap-token'];
      const { user } = await bootstrapSvc.provisionAdmin({
        userId: req.authUser!.id,
        providedToken,
        ipAddress: '127.0.0.1',
        userAgent: 'TestSuite',
        env: testEnv,
      });
      if (req.authSession) {
        const rotated = await sessionSvc.rotateSession(req.authSession, {
          authMethod: 'BOOTSTRAP',
          reason: 'PRIVILEGE_ESCALATION',
          allowGraceWindow: false,
        });
        if (rotated.rotated) {
          setSessionCookieOnResponse(res, req, rotated.cookieToken);
        }
      }
      res.json({ user: { id: user.id, role: user.role }, bootstrapDeactivated: true });
    } catch (err) {
      if (err instanceof AuthAppError) {
        return sendAuthError(res, {
          code: err.code,
          message: err.message,
          statusCode: err.statusCode,
        });
      }
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.SERVER_ERROR,
        message: 'Unexpected error',
        statusCode: 500,
      });
    }
  });

  app.get('/api/admin/audit-logs', requireAuthMw, requireRole('ADMIN'), async (_req, res) => {
    const status = await bootstrapSvc.getStatus(testEnv);
    res.json({ logs: status.recentAuditLogs, active: status.active });
  });

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Unauthenticated attempt -> 401
    const unauthRes = await fetch(`${baseUrl}/api/auth/admin-bootstrap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bootstrapToken: STRONG_BOOTSTRAP_SECRET }),
    });
    assert.equal(unauthRes.status, 401);

    // Login as attacker and founder
    const loginAttacker = await fetch(`${baseUrl}/test/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: attacker.id }),
    });
    const attackerCookie = (loginAttacker.headers.get('set-cookie') || '').split(';')[0];

    const loginFounder = await fetch(`${baseUrl}/test/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: founder.id }),
    });
    const founderOldCookie = (loginFounder.headers.get('set-cookie') || '').split(';')[0];

    // Attacker tries to claim admin with valid global secret -> 403
    const attackerAttempt = await fetch(`${baseUrl}/api/auth/admin-bootstrap`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: attackerCookie,
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ bootstrapToken: STRONG_BOOTSTRAP_SECRET }),
    });
    assert.equal(attackerAttempt.status, 403);

    // Attacker cannot read admin audit logs -> 403
    const attackerAuditRes = await fetch(`${baseUrl}/api/admin/audit-logs`, {
      headers: { Cookie: attackerCookie },
    });
    assert.equal(attackerAuditRes.status, 403);

    // Founder succeeds once and receives rotated session cookie
    const founderRes = await fetch(`${baseUrl}/api/auth/admin-bootstrap`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: founderOldCookie,
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ bootstrapToken: STRONG_BOOTSTRAP_SECRET }),
    });
    assert.equal(founderRes.status, 200);
    const founderBody = (await founderRes.json()) as {
      user: { role: string };
      bootstrapDeactivated: boolean;
    };
    assert.equal(founderBody.user.role, 'ADMIN');
    assert.equal(founderBody.bootstrapDeactivated, true);

    const founderNewCookie = (founderRes.headers.get('set-cookie') || '').split(';')[0];
    assert.notEqual(founderNewCookie, founderOldCookie);

    // Pre-elevation cookie is immediately invalidated after rotation
    const oldCookieCheck = await fetch(`${baseUrl}/api/admin/audit-logs`, {
      headers: { Cookie: founderOldCookie },
    });
    assert.equal(oldCookieCheck.status, 401);

    // Rotated admin cookie accesses audit logs and sees bootstrap is now inactive
    const newCookieCheck = await fetch(`${baseUrl}/api/admin/audit-logs`, {
      headers: { Cookie: founderNewCookie },
    });
    assert.equal(newCookieCheck.status, 200);
    const auditBody = (await newCookieCheck.json()) as {
      active: boolean;
      logs: AdminAuditLogRecord[];
    };
    assert.equal(auditBody.active, false);
    assert.ok(auditBody.logs.length >= 3);

    // Replay by founder or attacker fails -> 403
    const replayRes = await fetch(`${baseUrl}/api/auth/admin-bootstrap`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: founderNewCookie,
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({ bootstrapToken: STRONG_BOOTSTRAP_SECRET }),
    });
    assert.equal(replayRes.status, 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('6. DrizzleAdminBootstrapRepository persists single-use token, deactivation flag, and audit logs in PostgreSQL', async () => {
  const prevDisabledRows = await db
    .select()
    .from(platformSettings)
    .where(
      inArray(platformSettings.key, [
        ADMIN_BOOTSTRAP_DISABLED_KEY,
        ADMIN_BOOTSTRAP_DISABLED_META_KEY,
      ])
    );

  const uniqueTag = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const [attackerUser] = await db
    .insert(users)
    .values({
      uid: `priv_attacker_${uniqueTag}`,
      email: `priv-attacker-${uniqueTag}@example.com`,
      fullName: 'Privilege Attacker',
      role: 'CUSTOMER',
      isActive: true,
      isDemo: false,
    })
    .returning();
  const [approvedUser] = await db
    .insert(users)
    .values({
      uid: `priv_approved_${uniqueTag}`,
      email: `priv-approved-${uniqueTag}@example.com`,
      fullName: 'Privilege Approved Ops',
      role: 'CUSTOMER',
      isActive: true,
      isDemo: false,
    })
    .returning();

  const liveToken = `pg_single_use_bootstrap_secret_${uniqueTag}_secure`;
  const liveTokenHash = hashBootstrapToken(liveToken);

  try {
    // Ensure clean starting bootstrap state for this controlled test
    await db
      .delete(platformSettings)
      .where(
        inArray(platformSettings.key, [
          ADMIN_BOOTSTRAP_DISABLED_KEY,
          ADMIN_BOOTSTRAP_DISABLED_META_KEY,
        ])
      );

    const env: NodeJS.ProcessEnv = {
      ADMIN_BOOTSTRAP_TOKEN: liveToken,
      ADMIN_BOOTSTRAP_EMAILS: approvedUser.email,
    };

    const repo = new DrizzleAdminBootstrapRepository(db);
    const svc = new AdminBootstrapService({ repo });

    // Arbitrary attacker fails and leaves DB role unchanged
    await assert.rejects(
      () =>
        svc.provisionAdmin({
          userId: attackerUser.id,
          providedToken: liveToken,
          ipAddress: '127.0.0.1',
          env,
        }),
      AuthAppError
    );

    // Approved user succeeds once
    const promoted = await svc.provisionAdmin({
      userId: approvedUser.id,
      providedToken: liveToken,
      ipAddress: '127.0.0.1',
      env,
    });
    assert.equal(promoted.user.role, 'ADMIN');

    // Verify PostgreSQL records
    const [tokenRow] = await db
      .select()
      .from(adminBootstrapTokens)
      .where(eq(adminBootstrapTokens.tokenHash, liveTokenHash))
      .limit(1);
    assert.ok(tokenRow?.usedAt);
    assert.equal(tokenRow?.usedByUserId, approvedUser.id);

    const [disabledRow] = await db
      .select()
      .from(platformSettings)
      .where(eq(platformSettings.key, ADMIN_BOOTSTRAP_DISABLED_KEY))
      .limit(1);
    assert.equal(disabledRow?.value, 'true');

    const logs = await db
      .select()
      .from(adminAuditLogs)
      .where(inArray(adminAuditLogs.actorUserId, [attackerUser.id, approvedUser.id]));
    assert.ok(logs.some((l) => l.eventType === 'BOOTSTRAP_REJECTED'));
    assert.ok(logs.some((l) => l.eventType === 'BOOTSTRAP_SUCCEEDED'));
    assert.ok(logs.some((l) => l.eventType === 'BOOTSTRAP_DEACTIVATED'));
  } finally {
    await db
      .delete(adminAuditLogs)
      .where(inArray(adminAuditLogs.actorUserId, [attackerUser.id, approvedUser.id]));
    await db
      .delete(adminBootstrapTokens)
      .where(eq(adminBootstrapTokens.tokenHash, liveTokenHash));
    await db
      .delete(users)
      .where(inArray(users.id, [attackerUser.id, approvedUser.id]));

    await db
      .delete(platformSettings)
      .where(
        inArray(platformSettings.key, [
          ADMIN_BOOTSTRAP_DISABLED_KEY,
          ADMIN_BOOTSTRAP_DISABLED_META_KEY,
        ])
      );
    for (const row of prevDisabledRows) {
      await db.insert(platformSettings).values({
        key: row.key,
        value: row.value,
        updatedAt: row.updatedAt,
      });
    }
  }
});
