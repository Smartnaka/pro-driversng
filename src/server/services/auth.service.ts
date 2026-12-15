import { db } from '../../db/index.ts';
import {
  AdminBootstrapService,
  DrizzleAdminBootstrapRepository,
} from '../admin-bootstrap.ts';
import {
  hashPassword,
  isDemoEmailAddress,
  isProductionRuntime,
  sessionService,
  toAuthUser,
  verifyPassword,
  type AuthUser,
} from '../auth.ts';
import { AUTH_ERROR_CODES, AuthAppError } from '../auth-errors.ts';
import { LoginAttemptService } from '../login.ts';
import { EnvMailTransport } from '../mailer.ts';
import {
  accountActionRateLimiter,
  adminBootstrapRateLimiter,
  firebaseSyncRateLimiter,
  loginRateLimiter,
  passwordResetRateLimiter,
  registerRateLimiter,
} from '../middleware/rate-limit.middleware.ts';
import {
  DrizzlePasswordResetRepository,
  PasswordResetService,
} from '../password-reset.ts';
import { RateLimitError } from '../rate-limit.ts';
import {
  authRepository,
  type AuthRepository,
} from '../repositories/auth.repository.ts';
import type { UserSessionRecord } from '../sessions.ts';
import {
  validateChangePasswordBody,
  validateProfileUpdateBody,
  validateRegisterBody,
} from '../validators/auth.validator.ts';

export const loginAttemptService = new LoginAttemptService(loginRateLimiter);

export const adminBootstrapService = new AdminBootstrapService({
  repo: new DrizzleAdminBootstrapRepository(db),
});

export const passwordResetService = new PasswordResetService({
  limiter: passwordResetRateLimiter,
  repo: new DrizzlePasswordResetRepository(db),
  mailer: new EnvMailTransport(),
  hashPasswordFn: hashPassword,
  minResponseMs: 60,
});

export interface RequestClientContext {
  clientIp: string;
  userAgent: string | null;
}

export class AuthService {
  constructor(private readonly repo: AuthRepository = authRepository) {}

  async register(body: unknown, ctx: RequestClientContext) {
    await registerRateLimiter.checkAndRecord({
      key: `register:ip:${ctx.clientIp}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 12,
      message: 'Too many attempts. Please try again later.',
    });

    const input = validateRegisterBody(body);

    const existingId = await this.repo.findUserIdByEmail(input.email);
    if (existingId !== null) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.EMAIL_ALREADY_EXISTS,
        message: 'An account with this email address already exists.',
        statusCode: 409,
        fieldErrors: {
          email:
            'An account with this email already exists. Try signing in instead.',
        },
      });
    }

    const createdUser = await this.repo.createRegisteredUser({
      email: input.email,
      fullName: input.fullName,
      phone: input.phone,
      passwordHash: hashPassword(input.password),
      role: input.role,
      location: input.location,
      companyName: input.companyName,
      yearsExperience: input.yearsExperience,
    });

    const { cookieToken } = await sessionService.createSession({
      userId: createdUser.id,
      authMethod: 'PASSWORD',
      userAgent: ctx.userAgent,
      ipAddress: ctx.clientIp,
    });

    return {
      user: toAuthUser(createdUser),
      cookieToken,
    };
  }

  async login(
    params: {
      email: unknown;
      password: unknown;
      existingCookie: string | null;
    },
    ctx: RequestClientContext
  ) {
    const authenticated = await loginAttemptService.authenticate({
      email: params.email,
      password: params.password,
      clientIp: ctx.clientIp,
      verifyPasswordFn: verifyPassword,
      findUserByEmail: (normalizedEmail) =>
        this.repo.findLoginUserByEmail(normalizedEmail),
    });

    const fullUser = await this.repo.findUserById(authenticated.id);
    if (!fullUser) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.INVALID_CREDENTIALS,
        message: 'The email or password you entered is incorrect.',
        statusCode: 401,
      });
    }

    if (
      isProductionRuntime() &&
      (fullUser.isDemo || isDemoEmailAddress(fullUser.email)) &&
      fullUser.role === 'ADMIN'
    ) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message: 'Demo administrator accounts cannot be used in production.',
        statusCode: 403,
      });
    }

    if (params.existingCookie) {
      await sessionService
        .revokeSessionByCookie(params.existingCookie, 'REPLACED_BY_LOGIN')
        .catch(() => false);
    }

    const { cookieToken } = await sessionService.createSession({
      userId: fullUser.id,
      authMethod: 'PASSWORD',
      userAgent: ctx.userAgent,
      ipAddress: ctx.clientIp,
    });

    return {
      user: toAuthUser(fullUser),
      cookieToken,
    };
  }

  async firebaseSync(
    params: {
      authUser: AuthUser;
      authSession?: UserSessionRecord;
      requestedRole: unknown;
    },
    ctx: RequestClientContext
  ) {
    await firebaseSyncRateLimiter.checkAndRecord({
      key: `firebase-sync:ip:${ctx.clientIp}:user:${params.authUser.id}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 20,
      message: 'Too many attempts. Please try again later.',
    });

    const { authUser, requestedRole } = params;
    const initialRole = authUser.role;

    if (
      typeof requestedRole === 'string' &&
      requestedRole.trim().toUpperCase() === 'ADMIN'
    ) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message:
          'Administrator privileges cannot be assigned via profile sync.',
        statusCode: 403,
      });
    }

    if (requestedRole === 'DRIVER' && authUser.role === 'CUSTOMER') {
      const promoted = await this.repo.promoteCustomerToDriver(authUser);
      if (promoted) {
        authUser.role = 'DRIVER';
      }
    } else if (
      requestedRole === 'VEHICLE_OWNER' &&
      authUser.role === 'CUSTOMER'
    ) {
      const promoted = await this.repo.promoteCustomerToVehicleOwner(authUser);
      if (promoted) {
        authUser.role = 'VEHICLE_OWNER';
      }
    }

    const roleChanged = initialRole !== authUser.role;
    let cookieTokenToSet: string | null = null;

    if (params.authSession && roleChanged) {
      const rotated = await sessionService.rotateSession(params.authSession, {
        authMethod: 'GOOGLE',
        userAgent: ctx.userAgent,
        ipAddress: ctx.clientIp,
        reason: 'ROLE_UPDATED',
        allowGraceWindow: false,
      });
      if (rotated.rotated && rotated.cookieToken) {
        cookieTokenToSet = rotated.cookieToken;
      }
    } else if (!params.authSession) {
      const { cookieToken } = await sessionService.createSession({
        userId: authUser.id,
        authMethod: 'GOOGLE',
        userAgent: ctx.userAgent,
        ipAddress: ctx.clientIp,
      });
      cookieTokenToSet = cookieToken;
    }

    return {
      user: authUser,
      cookieTokenToSet,
    };
  }

  async adminBootstrap(
    params: {
      authUser: AuthUser;
      authSession?: UserSessionRecord;
      providedToken: unknown;
    },
    ctx: RequestClientContext
  ) {
    try {
      await adminBootstrapRateLimiter.checkAndRecord({
        key: `admin-bootstrap:ip:${ctx.clientIp}`,
        windowMs: 15 * 60 * 1000,
        maxHits: 10,
        message: 'Too many attempts. Please try again later.',
      });
      await adminBootstrapRateLimiter.checkAndRecord({
        key: `admin-bootstrap:ip:${ctx.clientIp}:user:${params.authUser.id}`,
        windowMs: 15 * 60 * 1000,
        maxHits: 5,
        message: 'Too many attempts. Please try again later.',
      });
    } catch (err) {
      if (err instanceof RateLimitError) {
        await adminBootstrapService.recordRejectedAttempt({
          actorUserId: params.authUser.id,
          actorEmail: params.authUser.email,
          providedToken: params.providedToken,
          reason: 'RATE_LIMITED',
          ipAddress: ctx.clientIp,
          userAgent: ctx.userAgent,
        });
      }
      throw err;
    }

    const { user: updated } = await adminBootstrapService.provisionAdmin({
      userId: params.authUser.id,
      providedToken: params.providedToken,
      ipAddress: ctx.clientIp,
      userAgent: ctx.userAgent,
    });

    const authUser = toAuthUser(updated);
    let cookieTokenToSet: string | null = null;

    if (params.authSession) {
      const rotated = await sessionService.rotateSession(params.authSession, {
        authMethod: 'BOOTSTRAP',
        userAgent: ctx.userAgent,
        ipAddress: ctx.clientIp,
        reason: 'PRIVILEGE_ESCALATION',
        allowGraceWindow: false,
      });
      if (rotated.rotated && rotated.cookieToken) {
        cookieTokenToSet = rotated.cookieToken;
      }
    } else {
      const { cookieToken } = await sessionService.createSession({
        userId: authUser.id,
        authMethod: 'BOOTSTRAP',
        userAgent: ctx.userAgent,
        ipAddress: ctx.clientIp,
      });
      cookieTokenToSet = cookieToken;
    }

    return {
      user: authUser,
      bootstrapDeactivated: true,
      cookieTokenToSet,
    };
  }

  requestPasswordReset(params: { email: unknown; clientIp: string }) {
    return passwordResetService.requestReset({
      email: typeof params.email === 'string' ? params.email : '',
      clientIp: params.clientIp,
    });
  }

  confirmPasswordReset(params: {
    email: unknown;
    code: unknown;
    newPassword: unknown;
    confirmPassword: unknown;
    clientIp: string;
  }) {
    return passwordResetService.confirmReset({
      email: typeof params.email === 'string' ? params.email : '',
      code: typeof params.code === 'string' ? params.code : '',
      newPassword:
        typeof params.newPassword === 'string' ? params.newPassword : '',
      confirmPassword:
        typeof params.confirmPassword === 'string'
          ? params.confirmPassword
          : undefined,
      clientIp: params.clientIp,
    });
  }

  async getMe(authUser: AuthUser, authSession?: UserSessionRecord) {
    const summary = await this.repo.loadProfileSummary(authUser.id);
    return {
      user: authUser,
      ...summary,
      session: authSession
        ? {
            expiresAt: authSession.expiresAt.toISOString(),
            idleExpiresAt: authSession.idleExpiresAt.toISOString(),
            authMethod: authSession.authMethod,
          }
        : null,
    };
  }

  async logout(params: {
    rawCookie: string | null;
    hasBearer: boolean;
    csrfValid: boolean;
  }) {
    if (params.rawCookie && !params.hasBearer && !params.csrfValid) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message:
          'Cross-site request rejected. Refresh the page and try again.',
        statusCode: 403,
      });
    }

    if (params.rawCookie) {
      await sessionService.revokeSessionByCookie(
        params.rawCookie,
        'USER_LOGOUT'
      );
    }

    return { success: true, message: 'Signed out successfully.' };
  }

  async logoutAll(userId: number) {
    const revokedCount = await sessionService.revokeAllUserSessions(
      userId,
      'USER_LOGOUT_ALL'
    );
    return {
      success: true,
      revokedCount,
      message: 'Signed out from all active sessions.',
    };
  }

  async rotateSession(
    params: {
      authUser: AuthUser;
      authSession?: UserSessionRecord;
    },
    ctx: RequestClientContext
  ) {
    await accountActionRateLimiter.checkAndRecord({
      key: `session-rotate:user:${params.authUser.id}:ip:${ctx.clientIp}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 30,
      message: 'Too many attempts. Please try again later.',
    });

    let activeSession = params.authSession;
    let cookieToken: string;

    if (params.authSession) {
      const rotated = await sessionService.rotateSession(params.authSession, {
        userAgent: ctx.userAgent,
        ipAddress: ctx.clientIp,
        reason: 'EXPLICIT_ROTATE',
        allowGraceWindow: false,
        preserveAbsoluteExpiry: true,
      });
      if (!rotated.rotated) {
        throw new AuthAppError({
          code: AUTH_ERROR_CODES.UNAUTHORIZED,
          message: 'Your session is no longer valid. Please sign in again.',
          statusCode: 401,
        });
      }
      activeSession = rotated.session;
      cookieToken = rotated.cookieToken;
    } else {
      const created = await sessionService.createSession({
        userId: params.authUser.id,
        authMethod: 'GOOGLE',
        userAgent: ctx.userAgent,
        ipAddress: ctx.clientIp,
      });
      activeSession = created.session;
      cookieToken = created.cookieToken;
    }

    return {
      user: params.authUser,
      session: {
        expiresAt: activeSession.expiresAt.toISOString(),
        idleExpiresAt: activeSession.idleExpiresAt.toISOString(),
        authMethod: activeSession.authMethod,
      },
      cookieToken,
    };
  }

  async updateMe(authUser: AuthUser, body: unknown) {
    const validated = validateProfileUpdateBody(body, authUser);

    if (validated.email !== authUser.email) {
      const existingId = await this.repo.findUserIdByEmail(validated.email);
      if (existingId !== null && existingId !== authUser.id) {
        throw new AuthAppError({
          code: AUTH_ERROR_CODES.EMAIL_ALREADY_EXISTS,
          message: 'That email address is already in use.',
          statusCode: 409,
          fieldErrors: { email: 'That email address is already in use.' },
        });
      }
    }

    const updated = await this.repo.updateUserProfile({
      userId: authUser.id,
      role: authUser.role,
      previousFullName: authUser.fullName,
      fullName: validated.fullName,
      email: validated.email,
      phone: validated.phone,
      avatarUrl: validated.avatarUrl,
      defaultPickupLocation: validated.defaultPickupLocation,
      onboardingCompleted: validated.onboardingCompleted,
      notificationPrefs: validated.notificationPrefs,
    });

    return { user: toAuthUser(updated) };
  }

  async changePassword(
    params: {
      authUser: AuthUser;
      authSession?: UserSessionRecord;
      body: unknown;
    },
    ctx: RequestClientContext
  ) {
    await accountActionRateLimiter.checkAndRecord({
      key: `password-change:user:${params.authUser.id}:ip:${ctx.clientIp}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 10,
      message: 'Too many attempts. Please try again later.',
    });

    const { currentPassword, newPassword } = validateChangePasswordBody(
      params.body
    );

    const userRow = await this.repo.findUserById(params.authUser.id);
    if (!userRow) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.UNAUTHORIZED,
        message: 'User account not found.',
        statusCode: 404,
      });
    }

    if (userRow.passwordHash) {
      if (
        typeof currentPassword !== 'string' ||
        !verifyPassword(currentPassword, userRow.passwordHash)
      ) {
        throw new AuthAppError({
          code: AUTH_ERROR_CODES.INVALID_CREDENTIALS,
          message: 'Current password is incorrect.',
          statusCode: 401,
          fieldErrors: { currentPassword: 'Current password is incorrect.' },
        });
      }
    }

    await this.repo.updatePasswordHash(userRow.id, hashPassword(newPassword));

    await sessionService.revokeAllUserSessions(
      userRow.id,
      'PASSWORD_CHANGE',
      params.authSession?.sessionId
    );

    let cookieTokenToSet: string | null = null;
    if (params.authSession) {
      const rotated = await sessionService.rotateSession(params.authSession, {
        userAgent: ctx.userAgent,
        ipAddress: ctx.clientIp,
        reason: 'PASSWORD_CHANGE',
        allowGraceWindow: false,
      });
      if (rotated.rotated && rotated.cookieToken) {
        cookieTokenToSet = rotated.cookieToken;
      }
    }

    return {
      message: 'Password updated successfully.',
      cookieTokenToSet,
    };
  }

  async deactivateAccount(params: {
    authUser: AuthUser;
    password: unknown;
    clientIp: string;
  }) {
    await accountActionRateLimiter.checkAndRecord({
      key: `deactivate:user:${params.authUser.id}:ip:${params.clientIp}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 5,
      message: 'Too many attempts. Please try again later.',
    });

    if (params.authUser.role === 'ADMIN') {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message: 'Admin accounts cannot be self-deactivated.',
        statusCode: 403,
      });
    }

    const userRow = await this.repo.findUserById(params.authUser.id);
    if (!userRow) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.UNAUTHORIZED,
        message: 'Account not found.',
        statusCode: 404,
      });
    }

    if (userRow.passwordHash) {
      if (
        typeof params.password !== 'string' ||
        !verifyPassword(params.password, userRow.passwordHash)
      ) {
        throw new AuthAppError({
          code: AUTH_ERROR_CODES.INVALID_CREDENTIALS,
          message: 'Enter your current password to confirm deactivation.',
          statusCode: 401,
          fieldErrors: { password: 'The password you entered is incorrect.' },
        });
      }
    }

    await this.repo.deactivateUser(userRow.id);
    await sessionService.revokeAllUserSessions(
      userRow.id,
      'ACCOUNT_DEACTIVATED'
    );

    return { message: 'Account deactivated.' };
  }
}

export const authService = new AuthService();
