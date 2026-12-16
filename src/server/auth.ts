import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { fromNodeHeaders } from 'better-auth/node';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { account, session, users } from '../db/schema.ts';
import { AUTH_ERROR_CODES, sendAuthError } from './auth-errors.ts';
import {
  auth,
  getBetterAuthCookieName,
  getBetterAuthSecret,
  isConfiguredAdminEmail,
  isDemoEmailAddress,
  isProductionRuntime,
  MIN_PRODUCTION_BETTER_AUTH_SECRET_LENGTH,
  parseAdminEmails,
  resolveRoleAssignment,
  validateProductionAuthConfig,
} from './better-auth.ts';

export {
  getBetterAuthCookieName,
  getBetterAuthSecret,
  isConfiguredAdminEmail,
  isDemoEmailAddress,
  isProductionRuntime,
  MIN_PRODUCTION_BETTER_AUTH_SECRET_LENGTH,
  parseAdminEmails,
  resolveRoleAssignment,
  validateProductionAuthConfig,
};

export const MIN_ADMIN_BOOTSTRAP_TOKEN_LENGTH = 32;

const WEAK_BOOTSTRAP_TOKEN_PATTERNS = [
  /^changeme/i,
  /^replace[_-]?me/i,
  /^placeholder/i,
  /^admin[_-]?bootstrap/i,
  /^your[_-]?token/i,
  /^test[_-]?token/i,
  /^(.)\1+$/,
];

export function parseApprovedBootstrapEmails(
  env: NodeJS.ProcessEnv = process.env
): Set<string> {
  const dedicated = env.ADMIN_BOOTSTRAP_EMAILS?.trim();
  const raw = dedicated ? dedicated : env.ADMIN_EMAILS;
  const parsed = parseAdminEmails(raw);
  const filtered = new Set<string>();
  for (const email of parsed) {
    if (!isDemoEmailAddress(email)) {
      filtered.add(email);
    }
  }
  return filtered;
}

export function isApprovedBootstrapIdentity(
  email: unknown,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (typeof email !== 'string') return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized || isDemoEmailAddress(normalized)) {
    return false;
  }
  return parseApprovedBootstrapEmails(env).has(normalized);
}

export interface VerifyAdminBootstrapTokenOptions {
  env?: NodeJS.ProcessEnv;
  email?: string;
  isDemo?: boolean;
  requireApprovedEmail?: boolean;
}

function isVerifyBootstrapOptions(
  arg: NodeJS.ProcessEnv | VerifyAdminBootstrapTokenOptions
): arg is VerifyAdminBootstrapTokenOptions {
  return (
    'env' in arg ||
    'email' in arg ||
    'isDemo' in arg ||
    'requireApprovedEmail' in arg
  );
}

export function isStrongAdminBootstrapSecret(secret: string): boolean {
  const trimmed = secret.trim();
  if (trimmed.length < MIN_ADMIN_BOOTSTRAP_TOKEN_LENGTH) {
    return false;
  }
  return !WEAK_BOOTSTRAP_TOKEN_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function verifyAdminBootstrapToken(
  providedToken: unknown,
  envOrOptions: NodeJS.ProcessEnv | VerifyAdminBootstrapTokenOptions = process.env
): boolean {
  const options: VerifyAdminBootstrapTokenOptions = isVerifyBootstrapOptions(envOrOptions)
    ? envOrOptions
    : { env: envOrOptions, requireApprovedEmail: false };

  const env = options.env ?? process.env;
  if (env.ADMIN_BOOTSTRAP_ENABLED?.trim().toLowerCase() === 'false') {
    return false;
  }

  if (options.isDemo) {
    return false;
  }

  const requireApproved = options.requireApprovedEmail ?? options.email !== undefined;
  if (requireApproved) {
    if (!isApprovedBootstrapIdentity(options.email, env)) {
      return false;
    }
  }

  const configured = env.ADMIN_BOOTSTRAP_TOKEN?.trim() || '';
  if (!isStrongAdminBootstrapSecret(configured) || typeof providedToken !== 'string') {
    return false;
  }
  const provided = providedToken.trim();
  if (!isStrongAdminBootstrapSecret(provided)) {
    return false;
  }

  const expectedDigest = crypto.createHash('sha256').update(configured).digest();
  const actualDigest = crypto.createHash('sha256').update(provided).digest();
  return crypto.timingSafeEqual(expectedDigest, actualDigest);
}

export interface NotificationPrefs {
  bookingAlerts: boolean;
  paymentAlerts: boolean;
  marketingEmails: boolean;
}

export interface AuthUser {
  id: number;
  email: string;
  emailVerified: boolean;
  fullName: string;
  phone: string | null;
  role: 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER' | 'ADMIN';
  avatarUrl: string | null;
  defaultPickupLocation: string | null;
  onboardingCompleted: boolean;
  notificationPrefs: NotificationPrefs;
  hasPassword: boolean;
  isActive: boolean;
}

export interface AuthSessionSummary {
  id: number;
  token: string;
  expiresAt: Date;
}

export interface AuthRequest extends Request {
  authUser?: AuthUser;
  authSession?: AuthSessionSummary;
  authMethod?: 'cookie';
}

export function isSafeImageInput(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 900_000) return false;
  if (trimmed.startsWith('/src/assets/')) return true;
  if (/^https:\/\/[^\s]+$/i.test(trimmed)) return true;
  if (/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return true;
  }
  return false;
}

export function toAuthUser(
  row: typeof users.$inferSelect,
  options?: { hasPassword?: boolean }
): AuthUser {
  const prefs = row.notificationPrefs || {
    bookingAlerts: true,
    paymentAlerts: true,
    marketingEmails: false,
  };
  return {
    id: row.id,
    email: row.email,
    emailVerified: Boolean(row.emailVerified),
    fullName: row.fullName,
    phone: row.phone,
    role: row.role as AuthUser['role'],
    avatarUrl: row.avatarUrl,
    defaultPickupLocation: row.defaultPickupLocation ?? null,
    onboardingCompleted: Boolean(row.onboardingCompleted),
    notificationPrefs: {
      bookingAlerts: prefs.bookingAlerts !== false,
      paymentAlerts: prefs.paymentAlerts !== false,
      marketingEmails: Boolean(prefs.marketingEmails),
    },
    hasPassword: Boolean(options?.hasPassword),
    isActive: row.isActive,
  };
}

export function clearBetterAuthSessionCookies(
  res: Response,
  req?: Request
): void {
  const isProd = isProductionRuntime();
  const forwardedProto = req?.headers['x-forwarded-proto'];
  const isHttps =
    Boolean(req?.secure) ||
    (typeof forwardedProto === 'string' &&
      forwardedProto.toLowerCase().includes('https'));
  const secure = isProd || isHttps;
  const sameSite: 'none' | 'lax' = secure && isProd ? 'none' : 'lax';
  const cookieNames = new Set([
    getBetterAuthCookieName(),
    'better-auth.session_token',
    '__Secure-better-auth.session_token',
  ]);

  for (const name of cookieNames) {
    res.clearCookie(name, {
      httpOnly: true,
      sameSite,
      secure: name.startsWith('__Secure-') ? true : secure,
      path: '/',
    });
  }
}

export const sessionService = {
  async revokeAllUserSessions(
    userId: number,
    _reason?: string
  ): Promise<number> {
    const deleted = await db
      .delete(session)
      .where(eq(session.userId, userId))
      .returning({ id: session.id });
    return deleted.length;
  },
};

export type RequestAuthResult =
  | {
      status: 'OK';
      user: AuthUser;
      session: AuthSessionSummary;
      authMethod: 'cookie';
    }
  | { status: 'INACTIVE' | 'UNAUTHORIZED' };

export async function resolveRequestAuth(req: Request): Promise<RequestAuthResult> {
  const sessionResult = await auth.api.getSession({
    headers: fromNodeHeaders(req.headers),
  });

  if (!sessionResult?.user || !sessionResult.session) {
    return { status: 'UNAUTHORIZED' };
  }

  const userId = Number(sessionResult.user.id);
  if (!Number.isInteger(userId) || userId <= 0) {
    return { status: 'UNAUTHORIZED' };
  }

  const [userRow] = await db
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!userRow) {
    return { status: 'UNAUTHORIZED' };
  }

  if (!userRow.isActive) {
    return { status: 'INACTIVE' };
  }

  if (
    isProductionRuntime() &&
    (userRow.isDemo || isDemoEmailAddress(userRow.email)) &&
    userRow.role === 'ADMIN'
  ) {
    return { status: 'INACTIVE' };
  }

  const [credentialAccount] = await db
    .select({ id: account.id, password: account.password })
    .from(account)
    .where(
      and(eq(account.userId, userRow.id), eq(account.providerId, 'credential'))
    )
    .limit(1);

  return {
    status: 'OK',
    user: toAuthUser(userRow, {
      hasPassword: Boolean(credentialAccount?.password),
    }),
    session: {
      id: Number(sessionResult.session.id),
      token: sessionResult.session.token,
      expiresAt: new Date(sessionResult.session.expiresAt),
    },
    authMethod: 'cookie',
  };
}

export async function requireAuth(
  req: AuthRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const result = await resolveRequestAuth(req);

    if (result.status === 'INACTIVE') {
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message: 'This account has been deactivated.',
        statusCode: 403,
      });
    }

    if (result.status !== 'OK') {
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.UNAUTHORIZED,
        message: 'Authentication required. Please sign in.',
        statusCode: 401,
      });
    }

    req.authUser = result.user;
    req.authSession = result.session;
    req.authMethod = result.authMethod;
    next();
  } catch (err) {
    console.error('Auth verification failed:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.UNAUTHORIZED,
      message: 'Authentication could not be verified. Please sign in again.',
      statusCode: 401,
    });
  }
}

export function requireRole(...roles: AuthUser['role'][]) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.authUser) {
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.UNAUTHORIZED,
        message: 'Authentication required. Please sign in.',
        statusCode: 401,
      });
    }
    if (!roles.includes(req.authUser.role)) {
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message: 'You do not have permission for this action.',
        statusCode: 403,
      });
    }
    next();
  };
}
