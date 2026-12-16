import crypto from 'node:crypto';
import { and, count, desc, eq, ne, sql } from 'drizzle-orm';
import { db as defaultDb } from '../db/index.ts';
import {
  adminAuditLogs,
  adminBootstrapTokens,
  platformSettings,
  users,
} from '../db/schema.ts';
import {
  isApprovedBootstrapIdentity,
  isDemoEmailAddress,
  isStrongAdminBootstrapSecret,
  parseApprovedBootstrapEmails,
  verifyAdminBootstrapToken,
} from './auth.ts';
import { AUTH_ERROR_CODES, AuthAppError } from './auth-errors.ts';

export type SessionUserRow = typeof users.$inferSelect;

export const ADMIN_BOOTSTRAP_DISABLED_KEY = 'admin_bootstrap_disabled';
export const ADMIN_BOOTSTRAP_DISABLED_META_KEY = 'admin_bootstrap_disabled_meta';

// Constant 64-bit PostgreSQL advisory lock key scoped to admin bootstrap serialization
const ADMIN_BOOTSTRAP_LOCK_KEY_HIGH = 718293;
const ADMIN_BOOTSTRAP_LOCK_KEY_LOW = 409127;

export interface AdminBootstrapTokenRecord {
  id: number;
  tokenHash: string;
  tokenPrefix: string;
  approvedEmail: string | null;
  source: string;
  createdByUserId: number | null;
  usedByUserId: number | null;
  usedAt: Date | null;
  revokedAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
}

export interface AdminAuditLogRecord {
  id: number;
  eventType: string;
  outcome: string;
  actorUserId: number | null;
  actorEmail: string | null;
  targetUserId: number | null;
  targetEmail: string | null;
  tokenFingerprint: string | null;
  reason: string;
  ipAddress: string | null;
  userAgent: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
}

export interface AdminBootstrapTransaction {
  isBootstrapDisabled(): Promise<boolean>;
  setBootstrapDisabled(params: {
    disabledAt: Date;
    disabledByUserId: number | null;
    reason: string;
  }): Promise<void>;
  findUserById(userId: number): Promise<SessionUserRow | null>;
  countActiveNonDemoAdmins(): Promise<number>;
  findBootstrapTokenByHash(tokenHash: string): Promise<AdminBootstrapTokenRecord | null>;
  recordConsumedEnvToken(params: {
    tokenHash: string;
    tokenPrefix: string;
    approvedEmail: string;
    usedByUserId: number;
    usedAt: Date;
  }): Promise<AdminBootstrapTokenRecord>;
  consumeGrantedToken(params: {
    tokenId: number;
    usedByUserId: number;
    usedAt: Date;
  }): Promise<boolean>;
  revokeUnusedGrants(revokedAt: Date): Promise<number>;
  promoteUserToAdmin(userId: number): Promise<SessionUserRow>;
  insertAuditLog(entry: {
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
    createdAt: Date;
  }): Promise<AdminAuditLogRecord>;
}

export interface AdminBootstrapRepository {
  withBootstrapLock<T>(fn: (tx: AdminBootstrapTransaction) => Promise<T>): Promise<T>;
  isBootstrapDisabled(): Promise<boolean>;
  countActiveNonDemoAdmins(): Promise<number>;
  insertAuditLogOutsideTx(entry: {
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
  }): Promise<AdminAuditLogRecord>;
  listRecentAuditLogs(limit?: number): Promise<AdminAuditLogRecord[]>;
}

function buildDrizzleTxAdapter(
  tx: typeof defaultDb
): AdminBootstrapTransaction {
  return {
    async isBootstrapDisabled() {
      const [row] = await tx
        .select({ value: platformSettings.value })
        .from(platformSettings)
        .where(eq(platformSettings.key, ADMIN_BOOTSTRAP_DISABLED_KEY))
        .limit(1);
      return row?.value === 'true';
    },

    async setBootstrapDisabled({ disabledAt, disabledByUserId, reason }) {
      await tx
        .insert(platformSettings)
        .values({
          key: ADMIN_BOOTSTRAP_DISABLED_KEY,
          value: 'true',
          updatedAt: disabledAt,
        })
        .onConflictDoUpdate({
          target: platformSettings.key,
          set: { value: 'true', updatedAt: disabledAt },
        });

      await tx
        .insert(platformSettings)
        .values({
          key: ADMIN_BOOTSTRAP_DISABLED_META_KEY,
          value: JSON.stringify({
            disabled: true,
            disabledAt: disabledAt.toISOString(),
            disabledByUserId,
            reason,
          }),
          updatedAt: disabledAt,
        })
        .onConflictDoUpdate({
          target: platformSettings.key,
          set: {
            value: JSON.stringify({
              disabled: true,
              disabledAt: disabledAt.toISOString(),
              disabledByUserId,
              reason,
            }),
            updatedAt: disabledAt,
          },
        });
    },

    async findUserById(userId: number) {
      const [row] = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return row ?? null;
    },

    async countActiveNonDemoAdmins() {
      const [agg] = await tx
        .select({ total: count() })
        .from(users)
        .where(
          and(
            eq(users.role, 'ADMIN'),
            eq(users.isActive, true),
            eq(users.isDemo, false),
            ne(sql`LOWER(${users.email})`, '')
          )
        );
      return Number(agg?.total ?? 0);
    },

    async findBootstrapTokenByHash(tokenHash: string) {
      const [row] = await tx
        .select()
        .from(adminBootstrapTokens)
        .where(eq(adminBootstrapTokens.tokenHash, tokenHash))
        .limit(1);
      return row ?? null;
    },

    async recordConsumedEnvToken(params) {
      const [inserted] = await tx
        .insert(adminBootstrapTokens)
        .values({
          tokenHash: params.tokenHash,
          tokenPrefix: params.tokenPrefix,
          approvedEmail: params.approvedEmail,
          source: 'ENV_BOOTSTRAP',
          createdByUserId: null,
          usedByUserId: params.usedByUserId,
          usedAt: params.usedAt,
          expiresAt: params.usedAt,
          createdAt: params.usedAt,
        })
        .returning();
      return inserted;
    },

    async consumeGrantedToken(params) {
      const updated = await tx
        .update(adminBootstrapTokens)
        .set({
          usedByUserId: params.usedByUserId,
          usedAt: params.usedAt,
        })
        .where(
          and(
            eq(adminBootstrapTokens.id, params.tokenId),
            sql`${adminBootstrapTokens.usedAt} IS NULL`,
            sql`${adminBootstrapTokens.revokedAt} IS NULL`
          )
        )
        .returning({ id: adminBootstrapTokens.id });
      return updated.length > 0;
    },

    async revokeUnusedGrants(revokedAt: Date) {
      const updated = await tx
        .update(adminBootstrapTokens)
        .set({ revokedAt })
        .where(
          and(
            sql`${adminBootstrapTokens.usedAt} IS NULL`,
            sql`${adminBootstrapTokens.revokedAt} IS NULL`
          )
        )
        .returning({ id: adminBootstrapTokens.id });
      return updated.length;
    },

    async promoteUserToAdmin(userId: number) {
      const [updated] = await tx
        .update(users)
        .set({ role: 'ADMIN' })
        .where(eq(users.id, userId))
        .returning();
      return updated;
    },

    async insertAuditLog(entry) {
      const [inserted] = await tx
        .insert(adminAuditLogs)
        .values({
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
        })
        .returning();
      return inserted;
    },
  };
}

export class DrizzleAdminBootstrapRepository implements AdminBootstrapRepository {
  private readonly db: typeof defaultDb;

  constructor(database: typeof defaultDb = defaultDb) {
    this.db = database;
  }

  async withBootstrapLock<T>(
    fn: (tx: AdminBootstrapTransaction) => Promise<T>
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${ADMIN_BOOTSTRAP_LOCK_KEY_HIGH}, ${ADMIN_BOOTSTRAP_LOCK_KEY_LOW})`
      );
      return fn(buildDrizzleTxAdapter(tx as unknown as typeof defaultDb));
    });
  }

  async isBootstrapDisabled(): Promise<boolean> {
    const [row] = await this.db
      .select({ value: platformSettings.value })
      .from(platformSettings)
      .where(eq(platformSettings.key, ADMIN_BOOTSTRAP_DISABLED_KEY))
      .limit(1);
    return row?.value === 'true';
  }

  async countActiveNonDemoAdmins(): Promise<number> {
    const [agg] = await this.db
      .select({ total: count() })
      .from(users)
      .where(
        and(
          eq(users.role, 'ADMIN'),
          eq(users.isActive, true),
          eq(users.isDemo, false)
        )
      );
    return Number(agg?.total ?? 0);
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
    const [inserted] = await this.db
      .insert(adminAuditLogs)
      .values({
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
      })
      .returning();
    return inserted;
  }

  async listRecentAuditLogs(limit = 50): Promise<AdminAuditLogRecord[]> {
    return this.db
      .select()
      .from(adminAuditLogs)
      .orderBy(desc(adminAuditLogs.createdAt))
      .limit(Math.min(Math.max(1, limit), 200));
  }
}

export function hashBootstrapToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken.trim()).digest('hex');
}

export function getBootstrapTokenFingerprint(providedToken: unknown): string | null {
  if (typeof providedToken !== 'string') return null;
  const trimmed = providedToken.trim();
  if (!trimmed) return null;
  return hashBootstrapToken(trimmed).slice(0, 12);
}

export class AdminBootstrapService {
  private readonly repo: AdminBootstrapRepository;
  private readonly nowFn: () => number;

  constructor(options?: {
    repo?: AdminBootstrapRepository;
    nowFn?: () => number;
  }) {
    this.repo = options?.repo ?? new DrizzleAdminBootstrapRepository();
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  async recordRejectedAttempt(params: {
    actorUserId?: number | null;
    actorEmail?: string | null;
    providedToken?: unknown;
    reason: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    await this.repo
      .insertAuditLogOutsideTx({
        eventType: 'BOOTSTRAP_REJECTED',
        outcome: 'DENIED',
        actorUserId: params.actorUserId ?? null,
        actorEmail: params.actorEmail ?? null,
        targetUserId: params.actorUserId ?? null,
        targetEmail: params.actorEmail ?? null,
        tokenFingerprint: getBootstrapTokenFingerprint(params.providedToken),
        reason: params.reason,
        ipAddress: params.ipAddress ?? null,
        userAgent: params.userAgent ?? null,
        metadata: params.metadata ?? null,
        createdAt: new Date(this.nowFn()),
      })
      .catch((err) => {
        console.error('Failed to persist rejected bootstrap audit log:', err);
      });
  }

  async recordAdminRoleChange(params: {
    actorUserId: number;
    actorEmail: string;
    targetUserId: number;
    targetEmail: string;
    fromRole: string;
    toRole: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<void> {
    await this.repo
      .insertAuditLogOutsideTx({
        eventType: 'ADMIN_ROLE_CHANGED',
        outcome: 'ALLOWED',
        actorUserId: params.actorUserId,
        actorEmail: params.actorEmail,
        targetUserId: params.targetUserId,
        targetEmail: params.targetEmail,
        reason: `Role updated from ${params.fromRole} to ${params.toRole}.`,
        ipAddress: params.ipAddress ?? null,
        userAgent: params.userAgent ?? null,
        metadata: { fromRole: params.fromRole, toRole: params.toRole },
        createdAt: new Date(this.nowFn()),
      })
      .catch((err) => {
        console.error('Failed to persist admin role change audit log:', err);
      });
  }

  async provisionAdmin(params: {
    userId: number;
    providedToken: unknown;
    ipAddress?: string | null;
    userAgent?: string | null;
    env?: NodeJS.ProcessEnv;
  }): Promise<{ user: SessionUserRow; tokenFingerprint: string }> {
    const env = params.env ?? process.env;
    const tokenFingerprint = getBootstrapTokenFingerprint(params.providedToken);

    const outcome = await this.repo.withBootstrapLock(async (tx) => {
      const now = new Date(this.nowFn());
      const user = await tx.findUserById(params.userId);

      const deny = (
        reasonCode: string,
        publicMessage: string,
        statusCode = 403
      ) => ({
        ok: false as const,
        reasonCode,
        publicMessage,
        statusCode,
        user,
      });

      if (env.ADMIN_BOOTSTRAP_ENABLED?.trim().toLowerCase() === 'false') {
        return deny(
          'BOOTSTRAP_DISABLED_BY_ENV',
          'Administrator bootstrap provisioning is disabled.'
        );
      }

      if (await tx.isBootstrapDisabled()) {
        return deny(
          'BOOTSTRAP_DEACTIVATED',
          'Administrator bootstrap provisioning has been permanently deactivated.'
        );
      }

      if (
        !user ||
        !user.isActive ||
        user.isDemo ||
        isDemoEmailAddress(user.email)
      ) {
        return deny(
          'ACCOUNT_NOT_ELIGIBLE',
          'This account is not eligible for administrator provisioning.'
        );
      }

      if (user.role === 'ADMIN') {
        return deny(
          'ALREADY_ADMIN',
          'Account already holds administrator privileges.'
        );
      }

      if (
        typeof params.providedToken !== 'string' ||
        !isStrongAdminBootstrapSecret(params.providedToken)
      ) {
        return deny(
          'INVALID_OR_WEAK_TOKEN',
          'Valid administrator bootstrap token is required.'
        );
      }

      const trimmedToken = params.providedToken.trim();
      const tokenHash = hashBootstrapToken(trimmedToken);
      const normalizedEmail = user.email.trim().toLowerCase();

      // Check existing DB single-use grant or previously consumed token record
      const existingTokenRecord = await tx.findBootstrapTokenByHash(tokenHash);
      if (existingTokenRecord) {
        if (existingTokenRecord.usedAt !== null) {
          return deny(
            'TOKEN_ALREADY_CONSUMED',
            'This administrator bootstrap token has already been used.'
          );
        }
        if (existingTokenRecord.revokedAt !== null) {
          return deny(
            'TOKEN_REVOKED',
            'This administrator bootstrap token has been revoked.'
          );
        }
        if (now.getTime() > existingTokenRecord.expiresAt.getTime()) {
          return deny(
            'TOKEN_EXPIRED',
            'This administrator bootstrap token has expired.'
          );
        }
        if (
          !existingTokenRecord.approvedEmail ||
          existingTokenRecord.approvedEmail.trim().toLowerCase() !== normalizedEmail
        ) {
          return deny(
            'IDENTITY_NOT_APPROVED_FOR_GRANT',
            'Your account is not authorized to redeem this administrator provisioning token.'
          );
        }

        const consumed = await tx.consumeGrantedToken({
          tokenId: existingTokenRecord.id,
          usedByUserId: user.id,
          usedAt: now,
        });
        if (!consumed) {
          return deny(
            'TOKEN_ALREADY_CONSUMED',
            'This administrator bootstrap token has already been used.'
          );
        }

        const updatedUser = await tx.promoteUserToAdmin(user.id);
        await tx.setBootstrapDisabled({
          disabledAt: now,
          disabledByUserId: user.id,
          reason: 'SINGLE_USE_GRANT_CONSUMED',
        });
        await tx.revokeUnusedGrants(now);
        await tx.insertAuditLog({
          eventType: 'BOOTSTRAP_SUCCEEDED',
          outcome: 'ALLOWED',
          actorUserId: user.id,
          actorEmail: normalizedEmail,
          targetUserId: user.id,
          targetEmail: normalizedEmail,
          tokenFingerprint,
          reason: 'Single-use DB bootstrap grant redeemed; bootstrap deactivated.',
          ipAddress: params.ipAddress ?? null,
          userAgent: params.userAgent ?? null,
          metadata: { source: existingTokenRecord.source, grantId: existingTokenRecord.id },
          createdAt: now,
        });
        await tx.insertAuditLog({
          eventType: 'BOOTSTRAP_DEACTIVATED',
          outcome: 'ALLOWED',
          actorUserId: user.id,
          actorEmail: normalizedEmail,
          reason: 'Bootstrap automatically deactivated after single-use provisioning.',
          ipAddress: params.ipAddress ?? null,
          userAgent: params.userAgent ?? null,
          createdAt: now,
        });

        return { ok: true as const, user: updatedUser };
      }

      // Otherwise check restricted ENV_BOOTSTRAP flow:
      // 1. Approved identity allowlist MUST be configured and contain caller email
      const approvedEmails = parseApprovedBootstrapEmails(env);
      if (approvedEmails.size === 0) {
        return deny(
          'NO_APPROVED_IDENTITIES',
          'No approved administrator identities are configured for bootstrap provisioning.'
        );
      }

      if (!isApprovedBootstrapIdentity(normalizedEmail, env)) {
        return deny(
          'IDENTITY_NOT_APPROVED',
          'Your email identity is not authorized for administrator provisioning.'
        );
      }

      // 2. Global ENV bootstrap is strictly initial-only (refuse if an active non-demo admin exists)
      const activeAdminCount = await tx.countActiveNonDemoAdmins();
      if (activeAdminCount > 0) {
        return deny(
          'ADMIN_ALREADY_EXISTS',
          'Administrator bootstrap is closed because an active administrator account already exists.'
        );
      }

      // 3. Verify token against ENV secret AND approved identity
      const tokenValid = verifyAdminBootstrapToken(trimmedToken, {
        env,
        email: normalizedEmail,
        isDemo: user.isDemo,
        requireApprovedEmail: true,
      });
      if (!tokenValid) {
        return deny(
          'INVALID_BOOTSTRAP_TOKEN',
          'Valid administrator bootstrap token is required.'
        );
      }

      // 4. Consume token single-use, promote user, deactivate bootstrap, and log audit trail atomically
      await tx.recordConsumedEnvToken({
        tokenHash,
        tokenPrefix: tokenHash.slice(0, 8),
        approvedEmail: normalizedEmail,
        usedByUserId: user.id,
        usedAt: now,
      });
      const updatedUser = await tx.promoteUserToAdmin(user.id);
      await tx.setBootstrapDisabled({
        disabledAt: now,
        disabledByUserId: user.id,
        reason: 'SINGLE_USE_ENV_BOOTSTRAP_COMPLETED',
      });
      await tx.insertAuditLog({
        eventType: 'BOOTSTRAP_SUCCEEDED',
        outcome: 'ALLOWED',
        actorUserId: user.id,
        actorEmail: normalizedEmail,
        targetUserId: user.id,
        targetEmail: normalizedEmail,
        tokenFingerprint,
        reason: 'Restricted single-use admin bootstrap succeeded; bootstrap deactivated.',
        ipAddress: params.ipAddress ?? null,
        userAgent: params.userAgent ?? null,
        metadata: { source: 'ENV_BOOTSTRAP' },
        createdAt: now,
      });
      await tx.insertAuditLog({
        eventType: 'BOOTSTRAP_DEACTIVATED',
        outcome: 'ALLOWED',
        actorUserId: user.id,
        actorEmail: normalizedEmail,
        reason: 'Bootstrap automatically deactivated after initial administrator provisioning.',
        ipAddress: params.ipAddress ?? null,
        userAgent: params.userAgent ?? null,
        createdAt: now,
      });

      return { ok: true as const, user: updatedUser };
    });

    if (!outcome.ok) {
      await this.recordRejectedAttempt({
        actorUserId: outcome.user?.id ?? params.userId,
        actorEmail: outcome.user?.email ?? null,
        providedToken: params.providedToken,
        reason: outcome.reasonCode,
        ipAddress: params.ipAddress ?? null,
        userAgent: params.userAgent ?? null,
      });

      throw new AuthAppError({
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message: outcome.publicMessage,
        statusCode: outcome.statusCode,
      });
    }

    return {
      user: outcome.user,
      tokenFingerprint: tokenFingerprint ?? '',
    };
  }

  async deactivateBootstrap(params: {
    actorUserId: number;
    actorEmail: string;
    reason?: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{ deactivated: true; revokedGrants: number }> {
    return this.repo.withBootstrapLock(async (tx) => {
      const now = new Date(this.nowFn());
      const cleanReason =
        params.reason?.trim() || 'Deactivated by administrator.';
      await tx.setBootstrapDisabled({
        disabledAt: now,
        disabledByUserId: params.actorUserId,
        reason: cleanReason,
      });
      const revokedGrants = await tx.revokeUnusedGrants(now);
      await tx.insertAuditLog({
        eventType: 'BOOTSTRAP_DEACTIVATED',
        outcome: 'ALLOWED',
        actorUserId: params.actorUserId,
        actorEmail: params.actorEmail,
        reason: cleanReason,
        ipAddress: params.ipAddress ?? null,
        userAgent: params.userAgent ?? null,
        metadata: { revokedGrants },
        createdAt: now,
      });
      return { deactivated: true as const, revokedGrants };
    });
  }

  async getStatus(env: NodeJS.ProcessEnv = process.env): Promise<{
    enabledByEnv: boolean;
    deactivatedInDb: boolean;
    active: boolean;
    approvedIdentitiesConfigured: boolean;
    approvedIdentityCount: number;
    activeAdminCount: number;
    recentAuditLogs: AdminAuditLogRecord[];
  }> {
    const enabledByEnv =
      env.ADMIN_BOOTSTRAP_ENABLED?.trim().toLowerCase() !== 'false';
    const [deactivatedInDb, activeAdminCount, recentAuditLogs] = await Promise.all([
      this.repo.isBootstrapDisabled(),
      this.repo.countActiveNonDemoAdmins(),
      this.repo.listRecentAuditLogs(25),
    ]);
    const approved = parseApprovedBootstrapEmails(env);
    return {
      enabledByEnv,
      deactivatedInDb,
      active:
        enabledByEnv &&
        !deactivatedInDb &&
        approved.size > 0 &&
        activeAdminCount === 0,
      approvedIdentitiesConfigured: approved.size > 0,
      approvedIdentityCount: approved.size,
      activeAdminCount,
      recentAuditLogs,
    };
  }
}
