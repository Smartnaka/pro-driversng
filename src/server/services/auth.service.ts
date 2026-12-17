import type { IncomingHttpHeaders } from 'node:http';
import { verifyPassword } from 'better-auth/crypto';
import { fromNodeHeaders } from 'better-auth/node';
import { db } from '../../db/index.ts';
import {
  AdminBootstrapService,
  DrizzleAdminBootstrapRepository,
} from '../admin-bootstrap.ts';
import {
  toAuthUser,
  type AuthSessionSummary,
  type AuthUser,
} from '../auth.ts';
import { AUTH_ERROR_CODES, AuthAppError } from '../auth-errors.ts';
import { auth } from '../better-auth.ts';
import {
  accountActionRateLimiter,
  adminBootstrapRateLimiter,
  partnerRoleRateLimiter,
} from '../middleware/rate-limit.middleware.ts';
import { RateLimitError } from '../rate-limit.ts';
import {
  authRepository,
  type AuthRepository,
} from '../repositories/auth.repository.ts';
import {
  validateOnboardingRequirements,
  validatePartnerRoleBody,
  validateProfileUpdateBody,
  validateSetPasswordBody,
} from '../validators/auth.validator.ts';

export const adminBootstrapService = new AdminBootstrapService({
  repo: new DrizzleAdminBootstrapRepository(db),
});

export interface RequestClientContext {
  clientIp: string;
  userAgent: string | null;
}

export class AuthService {
  constructor(private readonly repo: AuthRepository = authRepository) {}

  async getMe(authUser: AuthUser, authSession?: AuthSessionSummary) {
    const summary = await this.repo.loadProfileSummary(authUser.id);
    return {
      user: authUser,
      ...summary,
      session: authSession
        ? {
            expiresAt: authSession.expiresAt.toISOString(),
          }
        : null,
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
      notificationPrefs: validated.notificationPrefs,
    });

    return {
      user: toAuthUser(updated, { hasPassword: authUser.hasPassword }),
    };
  }

  async completeOnboarding(authUser: AuthUser, ctx: RequestClientContext) {
    await accountActionRateLimiter.checkAndRecord({
      key: `onboarding-complete:user:${authUser.id}:ip:${ctx.clientIp}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 20,
      message: 'Too many attempts. Please try again later.',
    });

    if (authUser.onboardingCompleted) {
      return { user: authUser };
    }

    const userRow = await this.repo.findUserById(authUser.id);
    if (!userRow) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.UNAUTHORIZED,
        message: 'Account not found.',
        statusCode: 404,
      });
    }

    if (!userRow.isActive) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message: 'This account has been deactivated.',
        statusCode: 403,
      });
    }

    if (userRow.onboardingCompleted) {
      return {
        user: toAuthUser(userRow, { hasPassword: authUser.hasPassword }),
      };
    }

    const summary = await this.repo.loadProfileSummary(userRow.id);
    validateOnboardingRequirements({
      user: {
        role: userRow.role as AuthUser['role'],
        fullName: userRow.fullName,
        phone: userRow.phone,
        defaultPickupLocation: userRow.defaultPickupLocation,
      },
      driverProfile: summary.driverProfile,
      vehicleOwner: summary.vehicleOwner,
      driverDocsCount: summary.driverDocsCount,
      ownerVehiclesCount: summary.ownerVehiclesCount,
    });

    const updated = await this.repo.markOnboardingCompleted(userRow.id);
    if (!updated) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.UNAUTHORIZED,
        message: 'Account not found.',
        statusCode: 404,
      });
    }

    return {
      user: toAuthUser(updated, { hasPassword: authUser.hasPassword }),
    };
  }

  async setPartnerRole(
    params: {
      authUser: AuthUser;
      body: unknown;
    },
    ctx: RequestClientContext
  ) {
    await partnerRoleRateLimiter.checkAndRecord({
      key: `partner-role:ip:${ctx.clientIp}:user:${params.authUser.id}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 20,
      message: 'Too many attempts. Please try again later.',
    });

    const targetRole = validatePartnerRoleBody(params.body);

    if (params.authUser.role === targetRole) {
      return { user: params.authUser };
    }

    if (params.authUser.role !== 'CUSTOMER') {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message: 'Only customer accounts can switch to a partner role.',
        statusCode: 403,
      });
    }

    if (targetRole === 'DRIVER') {
      await this.repo.promoteCustomerToDriver(params.authUser);
    } else {
      await this.repo.promoteCustomerToVehicleOwner(params.authUser);
    }

    const updatedRow = await this.repo.findUserById(params.authUser.id);
    if (!updatedRow) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.UNAUTHORIZED,
        message: 'Account not found.',
        statusCode: 404,
      });
    }

    return {
      user: toAuthUser(updatedRow, { hasPassword: params.authUser.hasPassword }),
    };
  }

  async setPassword(
    params: {
      authUser: AuthUser;
      reqHeaders: IncomingHttpHeaders;
      body: unknown;
    },
    ctx: RequestClientContext
  ) {
    await accountActionRateLimiter.checkAndRecord({
      key: `password-set:user:${params.authUser.id}:ip:${ctx.clientIp}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 10,
      message: 'Too many attempts. Please try again later.',
    });

    const { newPassword } = validateSetPasswordBody(params.body);

    const existingHash = await this.repo.findCredentialPasswordHash(
      params.authUser.id
    );
    if (existingHash) {
      throw new AuthAppError({
        code: AUTH_ERROR_CODES.VALIDATION_ERROR,
        message:
          'Your account already has a password configured. Use Change Password instead.',
        statusCode: 400,
      });
    }

    await auth.api.setPassword({
      headers: fromNodeHeaders(params.reqHeaders),
      body: { newPassword },
    });

    return { message: 'Password created successfully.' };
  }

  async adminBootstrap(
    params: {
      authUser: AuthUser;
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

    return {
      user: toAuthUser(updated, { hasPassword: params.authUser.hasPassword }),
      bootstrapDeactivated: true,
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

    const credentialHash = await this.repo.findCredentialPasswordHash(
      userRow.id
    );
    if (credentialHash) {
      const validPassword =
        typeof params.password === 'string' &&
        (await verifyPassword({
          hash: credentialHash,
          password: params.password,
        }));
      if (!validPassword) {
        throw new AuthAppError({
          code: AUTH_ERROR_CODES.INVALID_CREDENTIALS,
          message: 'Enter your current password to confirm deactivation.',
          statusCode: 401,
          fieldErrors: { password: 'The password you entered is incorrect.' },
        });
      }
    }

    await this.repo.deactivateUser(userRow.id);

    return { message: 'Account deactivated.' };
  }
}

export const authService = new AuthService();
