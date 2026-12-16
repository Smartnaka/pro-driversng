import crypto from 'node:crypto';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import * as schema from '../db/schema.ts';
import {
  driverProfiles,
  users,
  vehicleOwners,
} from '../db/schema.ts';
import { createNotification } from './bookings.ts';
import {
  getAllowedCorsOrigins,
  getAppUrl,
  getBackendUrl,
  getFrontendUrl,
  normalizeOrigin,
} from './config/env.ts';
import { EnvMailTransport } from './mailer.ts';

const EPHEMERAL_DEV_SECRET = crypto.randomBytes(32).toString('hex');

export const MIN_PRODUCTION_BETTER_AUTH_SECRET_LENGTH = 32;
export const PRODUCTION_FRONTEND_ORIGIN = 'https://pro-driversng.vercel.app';
export const PRODUCTION_BACKEND_ORIGIN = 'https://prodriversng-api.onrender.com';

export function isProductionRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'production' || env.VERCEL_ENV === 'production';
}

export function isDemoEmailAddress(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  return normalized.endsWith('@demo.prodrivers.ng') || normalized.endsWith('.demo.ng');
}

export function getBetterAuthSecret(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.BETTER_AUTH_SECRET?.trim() || '';
  if (isProductionRuntime(env)) {
    if (configured.length < MIN_PRODUCTION_BETTER_AUTH_SECRET_LENGTH) {
      throw new Error(
        `BETTER_AUTH_SECRET must be set to at least ${MIN_PRODUCTION_BETTER_AUTH_SECRET_LENGTH} characters in production.`
      );
    }
    return configured;
  }
  return configured || EPHEMERAL_DEV_SECRET;
}

export function validateProductionAuthConfig(
  env: NodeJS.ProcessEnv = process.env
): void {
  getBetterAuthSecret(env);
}

export function getBetterAuthCookieName(
  env: NodeJS.ProcessEnv = process.env
): string {
  return isProductionRuntime(env)
    ? '__Secure-better-auth.session_token'
    : 'better-auth.session_token';
}

export function parseAdminEmails(
  rawValue: string | undefined = process.env.ADMIN_EMAILS
): Set<string> {
  if (!rawValue || typeof rawValue !== 'string') {
    return new Set();
  }
  return new Set(
    rawValue
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.length > 3 && entry.includes('@'))
  );
}

export function isConfiguredAdminEmail(
  email: string,
  rawAdminEmails: string | undefined = process.env.ADMIN_EMAILS
): boolean {
  const normalized = email.trim().toLowerCase();
  return parseAdminEmails(rawAdminEmails).has(normalized);
}

export function resolveRoleAssignment(params: {
  email: string;
  emailVerified: boolean;
  existingRole?: string | null;
  requestedRole?: string;
  adminEmailsEnv?: string;
  isDemo?: boolean;
  env?: NodeJS.ProcessEnv;
}): 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER' | 'ADMIN' {
  const runtimeEnv = params.env ?? process.env;
  const demoAccount = Boolean(params.isDemo) || isDemoEmailAddress(params.email);

  if (demoAccount && isProductionRuntime(runtimeEnv)) {
    return params.existingRole && params.existingRole !== 'ADMIN'
      ? (params.existingRole as 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER')
      : 'CUSTOMER';
  }

  const allowlistedAdmin =
    !demoAccount &&
    params.emailVerified &&
    isConfiguredAdminEmail(params.email, params.adminEmailsEnv);

  if (allowlistedAdmin) {
    return 'ADMIN';
  }

  if (params.existingRole) {
    return params.existingRole as 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER' | 'ADMIN';
  }

  const allowedSelfRoles = ['CUSTOMER', 'DRIVER', 'VEHICLE_OWNER'];
  if (params.requestedRole && allowedSelfRoles.includes(params.requestedRole)) {
    return params.requestedRole as 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER';
  }

  return 'CUSTOMER';
}

export function getTrustedAuthOrigins(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const origins = new Set<string>();
  const add = (candidate?: string) => {
    const normalized = normalizeOrigin(candidate);
    if (normalized) {
      origins.add(normalized);
    }
  };

  for (const origin of getAllowedCorsOrigins(env)) {
    origins.add(origin);
  }
  add(env.BETTER_AUTH_URL);
  add(getFrontendUrl(env));
  add(getBackendUrl(env));
  add(getAppUrl(env));

  if (isProductionRuntime(env)) {
    add(PRODUCTION_FRONTEND_ORIGIN);
    add(PRODUCTION_BACKEND_ORIGIN);
  } else {
    add('http://localhost:3000');
    add('http://127.0.0.1:3000');
    add(PRODUCTION_FRONTEND_ORIGIN);
  }

  return [...origins];
}

export function resolveBetterAuthBaseUrl(
  env: NodeJS.ProcessEnv = process.env
): string {
  return (
    env.BETTER_AUTH_URL?.trim().replace(/\/+$/, '') ||
    getBackendUrl(env) ||
    getAppUrl(env) ||
    (isProductionRuntime(env) ? PRODUCTION_BACKEND_ORIGIN : 'http://localhost:3000')
  );
}

const mailTransport = new EnvMailTransport();

export const auth = betterAuth({
  appName: 'ProDriversNG',
  baseURL: resolveBetterAuthBaseUrl(),
  basePath: '/api/auth',
  secret: getBetterAuthSecret(),
  database: drizzleAdapter(db, {
    provider: 'pg',
    schema,
  }),
  trustedOrigins: () => getTrustedAuthOrigins(),
  user: {
    modelName: 'users',
    fields: {
      name: 'fullName',
      image: 'avatarUrl',
    },
    additionalFields: {
      role: {
        type: 'string',
        defaultValue: 'CUSTOMER',
        input: true,
      },
      phone: {
        type: 'string',
        required: false,
        input: true,
      },
      defaultPickupLocation: {
        type: 'string',
        required: false,
        input: true,
      },
      onboardingCompleted: {
        type: 'boolean',
        defaultValue: false,
        input: true,
      },
      isActive: {
        type: 'boolean',
        defaultValue: true,
        input: false,
      },
      isDemo: {
        type: 'boolean',
        defaultValue: false,
        input: false,
      },
    },
  },
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    maxPasswordLength: 128,
    autoSignIn: true,
    revokeSessionsOnPasswordReset: true,
    resetPasswordTokenExpiresIn: 15 * 60,
    sendResetPassword: async ({ user, url, token }) => {
      await mailTransport.sendPasswordReset({
        to: user.email,
        fullName: user.name || user.email.split('@')[0],
        resetUrl: url,
        resetToken: token,
        expiresInMinutes: 15,
      });
    },
  },
  socialProviders: {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID?.trim() || '',
      clientSecret: process.env.GOOGLE_CLIENT_SECRET?.trim() || '',
      prompt: 'select_account',
    },
  },
  account: {
    accountLinking: {
      enabled: true,
      requireLocalEmailVerified: true,
      trustedProviders: ['google'],
    },
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7, // 7 days
    updateAge: 60 * 60 * 24, // refresh daily
    cookieCache: {
      enabled: false,
    },
  },
  advanced: {
    database: {
      generateId: 'serial',
    },
    useSecureCookies: isProductionRuntime(),
    defaultCookieAttributes: {
      httpOnly: true,
      secure: isProductionRuntime(),
      sameSite: isProductionRuntime() ? 'none' : 'lax',
      path: '/',
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      const body =
        ctx.body && typeof ctx.body === 'object'
          ? (ctx.body as Record<string, unknown>)
          : null;

      if (ctx.path === '/sign-up/email' && body) {
        const requestedRole =
          typeof body.role === 'string' ? body.role.trim().toUpperCase() : '';
        if (requestedRole === 'ADMIN') {
          throw new APIError('FORBIDDEN', {
            code: 'FORBIDDEN',
            message:
              'Administrator accounts cannot be created via public registration.',
          });
        }
      }

      if (ctx.path === '/update-user' && body && 'role' in body) {
        throw new APIError('FORBIDDEN', {
          code: 'FORBIDDEN',
          message: 'Account role cannot be updated through this endpoint.',
        });
      }
    }),
  },
  databaseHooks: {
    user: {
      update: {
        before: async (userData) => {
          if ('role' in userData) {
            throw new APIError('FORBIDDEN', {
              code: 'FORBIDDEN',
              message: 'Account role cannot be changed via Better Auth profile updates.',
            });
          }
          return { data: userData };
        },
      },
      create: {
        before: async (userData) => {
          console.info(JSON.stringify({
            event: 'auth.registration.user_create_hook_started',
            requestedRole:
              typeof userData.role === 'string' ? userData.role.trim().toUpperCase() : 'CUSTOMER',
            timestamp: new Date().toISOString(),
          }));
          const email = String(userData.email || '')
            .trim()
            .toLowerCase();
          if (!email) {
            throw new APIError('BAD_REQUEST', {
              code: 'BAD_REQUEST',
              message: 'Enter a valid email address.',
            });
          }

          const rawRole =
            typeof userData.role === 'string'
              ? userData.role.trim().toUpperCase()
              : 'CUSTOMER';

          if (rawRole === 'ADMIN') {
            throw new APIError('FORBIDDEN', {
              code: 'FORBIDDEN',
              message:
                'Administrator accounts cannot be created via public registration.',
            });
          }

          const allowedSelfRoles = ['CUSTOMER', 'DRIVER', 'VEHICLE_OWNER'];
          const safeRequestedRole = allowedSelfRoles.includes(rawRole)
            ? rawRole
            : 'CUSTOMER';

          const resolvedRole = resolveRoleAssignment({
            email,
            emailVerified: Boolean(userData.emailVerified),
            requestedRole: safeRequestedRole,
            isDemo: false,
          });

          const rawName = typeof userData.name === 'string' ? userData.name.trim() : '';
          const fallbackName = email.split('@')[0] || 'ProDrivers User';
          const cleanName = rawName.length >= 2 ? rawName : fallbackName;

          const rawPhone =
            typeof userData.phone === 'string' && userData.phone.trim()
              ? userData.phone.trim()
              : null;

          return {
            data: {
              ...userData,
              email,
              name: cleanName,
              phone: rawPhone,
              role: resolvedRole,
              isActive: true,
              isDemo: false,
              onboardingCompleted: Boolean(userData.onboardingCompleted),
            },
          };
        },
        after: async (createdUser) => {
          const userId = Number(createdUser.id);
          console.info(JSON.stringify({
            event: 'auth.registration.user_created',
            userId: Number.isInteger(userId) ? userId : null,
            role: typeof createdUser.role === 'string' ? createdUser.role : 'CUSTOMER',
            timestamp: new Date().toISOString(),
          }));
          if (!Number.isInteger(userId) || userId <= 0) return;

          const role =
            typeof createdUser.role === 'string'
              ? createdUser.role
              : 'CUSTOMER';
          const fullName =
            typeof createdUser.name === 'string' && createdUser.name.trim()
              ? createdUser.name.trim()
              : createdUser.email.split('@')[0];

          if (role === 'DRIVER') {
            const [existingDriver] = await db
              .select({ id: driverProfiles.id })
              .from(driverProfiles)
              .where(eq(driverProfiles.userId, userId))
              .limit(1);

            if (!existingDriver) {
              await db.insert(driverProfiles).values({
                userId,
                fullName,
                photoUrl:
                  typeof createdUser.image === 'string' && createdUser.image.trim()
                    ? createdUser.image.trim()
                    : '/src/assets/images/driver_chinedu_okafor_1795309128141.jpg',
                location: 'Victoria Island, Lagos',
                serviceAreas: ['Victoria Island', 'Ikoyi', 'Lekki Phase 1'],
                yearsExperience: 3,
                bio: 'Newly registered professional driver on ProDrivers. Update your biography and upload verification documents to start receiving confirmed bookings.',
                categories: ['Executive Chauffeur', 'Corporate Fleet'],
                languages: ['English'],
                hourlyRateNgn: 3500,
                dailyRateNgn: 22000,
                weeklyRateNgn: 130000,
                monthlyRateNgn: 450000,
                verificationStatus: 'PENDING',
                availabilityStatus: 'AVAILABLE',
              });
            }
          }

          if (role === 'VEHICLE_OWNER') {
            const [existingOwner] = await db
              .select({ id: vehicleOwners.id })
              .from(vehicleOwners)
              .where(eq(vehicleOwners.userId, userId))
              .limit(1);

            if (!existingOwner) {
              await db.insert(vehicleOwners).values({
                userId,
                companyName: `${fullName} Fleet`,
                location: 'Lagos',
                contactPhone:
                  typeof createdUser.phone === 'string' && createdUser.phone.trim()
                    ? createdUser.phone.trim()
                    : '+234 800 000 0000',
                verificationStatus: 'PENDING',
              });
            }
          }

          await createNotification({
            userId,
            type: 'GENERAL',
            title: 'Welcome to ProDrivers',
            message:
              role === 'DRIVER'
                ? 'Complete your driver profile and submit verification credentials to start receiving bookings.'
                : role === 'VEHICLE_OWNER'
                  ? 'Complete your fleet verification and submit vehicles for admin approval.'
                  : 'Complete your rider preferences to streamline future bookings.',
            linkUrl: '/onboarding',
          }).catch((error: unknown) => {
            console.error(JSON.stringify({
              event: 'auth.registration.welcome_notification_failed',
              userId,
              errorName: error instanceof Error ? error.name : 'UnknownError',
              timestamp: new Date().toISOString(),
            }));
          });

          console.info(JSON.stringify({
            event: 'auth.registration.post_create_completed',
            userId,
            role,
            timestamp: new Date().toISOString(),
          }));
        },
      },
    },
    session: {
      create: {
        before: async (sessionData) => {
          const userId = Number(sessionData.userId);
          if (!Number.isInteger(userId) || userId <= 0) {
            return false;
          }

          const [userRow] = await db
            .select({
              id: users.id,
              email: users.email,
              role: users.role,
              isActive: users.isActive,
              isDemo: users.isDemo,
            })
            .from(users)
            .where(eq(users.id, userId))
            .limit(1);

          if (!userRow || !userRow.isActive) {
            throw new APIError('FORBIDDEN', {
              code: 'FORBIDDEN',
              message: 'This account has been deactivated.',
            });
          }

          if (
            isProductionRuntime() &&
            (userRow.isDemo || isDemoEmailAddress(userRow.email)) &&
            userRow.role === 'ADMIN'
          ) {
            throw new APIError('FORBIDDEN', {
              code: 'FORBIDDEN',
              message: 'Demo administrator accounts cannot be used in production.',
            });
          }
        },
      },
    },
  },
});

export type BetterAuthInstance = typeof auth;
