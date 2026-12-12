import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { users } from '../db/schema.ts';
import { adminAuth } from '../lib/firebase-admin.ts';
import { AUTH_ERROR_CODES, sendAuthError } from './auth-errors.ts';
import {
  clearSessionCookieOnResponse,
  getSessionCookieFromRequest,
  ServerSessionService,
  SESSION_COOKIE_NAME,
  setSessionCookieOnResponse,
  verifyCookieCsrfProtection,
  type SessionAuthMethod,
  type SessionRepository,
  type UserSessionRecord,
} from './sessions.ts';

export {
  clearSessionCookieOnResponse,
  getSessionCookieFromRequest,
  ServerSessionService,
  SESSION_COOKIE_NAME,
  setSessionCookieOnResponse,
  verifyCookieCsrfProtection,
  type SessionAuthMethod,
  type SessionRepository,
  type UserSessionRecord,
};

const EPHEMERAL_DEV_SECRET = crypto.randomBytes(32).toString('hex');

export const MIN_PRODUCTION_SESSION_SECRET_LENGTH = 32;

export function isProductionRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'production' || env.VERCEL_ENV === 'production';
}

export function isDemoEmailAddress(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  return normalized.endsWith('@demo.prodrivers.ng') || normalized.endsWith('.demo.ng');
}

export function getSessionSecret(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.AUTH_SESSION_SECRET?.trim() || '';
  if (isProductionRuntime(env)) {
    if (configured.length < MIN_PRODUCTION_SESSION_SECRET_LENGTH) {
      throw new Error(
        `AUTH_SESSION_SECRET must be set to at least ${MIN_PRODUCTION_SESSION_SECRET_LENGTH} characters in production.`
      );
    }
    return configured;
  }
  return configured || EPHEMERAL_DEV_SECRET;
}

export function validateProductionAuthConfig(
  env: NodeJS.ProcessEnv = process.env
): void {
  getSessionSecret(env);
}

export const sessionService = new ServerSessionService({
  getHmacSecret: () => getSessionSecret(),
});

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

export class EmailVerificationRequiredError extends Error {
  readonly statusCode = 403;
  constructor(message = 'A verified email address is required for this sign-in method.') {
    super(message);
    this.name = 'EmailVerificationRequiredError';
  }
}

export interface NotificationPrefs {
  bookingAlerts: boolean;
  paymentAlerts: boolean;
  marketingEmails: boolean;
}

export interface AuthUser {
  id: number;
  uid: string;
  email: string;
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

export interface AuthRequest extends Request {
  authUser?: AuthUser;
  authSession?: UserSessionRecord;
  authMethod?: 'cookie' | 'bearer';
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const actualBuf = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function signSessionToken(
  user: {
    id: number;
    uid: string;
    email: string;
    role: string;
  },
  secret: string = getSessionSecret(),
  ttlMs: number = 1000 * 60 * 60 * 24 * 7
): string {
  const payload = {
    sub: user.id,
    uid: user.uid,
    email: user.email,
    role: user.role,
    exp: Date.now() + ttlMs,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64url');
  return `pd.${encoded}.${signature}`;
}

export interface SessionTokenPayload {
  sub: number;
  uid: string;
  email: string;
  role: string;
}

export type SessionTokenVerification =
  | { status: 'VALID'; payload: SessionTokenPayload }
  | { status: 'EXPIRED' }
  | { status: 'INVALID' };

export function verifySessionTokenWithStatus(
  token: string,
  secret: string = getSessionSecret()
): SessionTokenVerification {
  if (!token.startsWith('pd.')) return { status: 'INVALID' };
  const parts = token.split('.');
  if (parts.length !== 3) return { status: 'INVALID' };
  const [, encoded, signature] = parts;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64url');
  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length) return { status: 'INVALID' };
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return { status: 'INVALID' };

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    );
    if (!parsed.exp || typeof parsed.sub !== 'number') {
      return { status: 'INVALID' };
    }
    if (Date.now() > parsed.exp) {
      return { status: 'EXPIRED' };
    }
    return { status: 'VALID', payload: parsed as SessionTokenPayload };
  } catch {
    return { status: 'INVALID' };
  }
}

export function verifySessionToken(
  token: string,
  secret: string = getSessionSecret()
): SessionTokenPayload | null {
  const result = verifySessionTokenWithStatus(token, secret);
  return result.status === 'VALID' ? result.payload : null;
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

export async function getOrCreateFirebaseUser(params: {
  uid: string;
  email: string;
  emailVerified?: boolean;
  fullName?: string;
  avatarUrl?: string;
  requestedRole?: string;
}): Promise<AuthUser> {
  const normalizedEmail = params.email.trim().toLowerCase();
  const emailVerified = Boolean(params.emailVerified);

  const existingByUid = await db
    .select()
    .from(users)
    .where(eq(users.uid, params.uid))
    .limit(1);

  if (existingByUid.length > 0) {
    const existing = existingByUid[0];
    if (
      isProductionRuntime() &&
      (existing.isDemo || isDemoEmailAddress(existing.email)) &&
      existing.role === 'ADMIN'
    ) {
      throw new EmailVerificationRequiredError(
        'Demo administrator accounts cannot be used in production.'
      );
    }
    const nextRole = resolveRoleAssignment({
      email: normalizedEmail,
      emailVerified,
      existingRole: existing.role,
      isDemo: existing.isDemo,
    });
    const [updated] = await db
      .update(users)
      .set({
        avatarUrl: params.avatarUrl ?? existing.avatarUrl,
        role: nextRole,
      })
      .where(eq(users.id, existing.id))
      .returning();

    return toAuthUser(updated);
  }

  const existingByEmail = await db
    .select()
    .from(users)
    .where(eq(users.email, normalizedEmail))
    .limit(1);

  if (existingByEmail.length > 0) {
    if (!emailVerified) {
      throw new EmailVerificationRequiredError(
        'Verify your email address before linking your Google account.'
      );
    }

    const existing = existingByEmail[0];
    if (
      isProductionRuntime() &&
      (existing.isDemo || isDemoEmailAddress(existing.email)) &&
      existing.role === 'ADMIN'
    ) {
      throw new EmailVerificationRequiredError(
        'Demo administrator accounts cannot be used in production.'
      );
    }
    const nextRole = resolveRoleAssignment({
      email: normalizedEmail,
      emailVerified,
      existingRole: existing.role,
      isDemo: existing.isDemo,
    });
    const [updated] = await db
      .update(users)
      .set({
        uid: params.uid,
        avatarUrl: params.avatarUrl ?? existing.avatarUrl,
        role: nextRole,
      })
      .where(eq(users.id, existing.id))
      .returning();

    return toAuthUser(updated);
  }

  const assignedRole = resolveRoleAssignment({
    email: normalizedEmail,
    emailVerified,
    requestedRole: params.requestedRole,
    isDemo: false,
  });

  const [created] = await db
    .insert(users)
    .values({
      uid: params.uid,
      email: normalizedEmail,
      fullName: params.fullName || normalizedEmail.split('@')[0],
      avatarUrl: params.avatarUrl || null,
      role: assignedRole,
      isDemo: false,
    })
    .onConflictDoUpdate({
      target: users.uid,
      set: {
        email: normalizedEmail,
      },
    })
    .returning();

  return toAuthUser(created);
}

export function toAuthUser(row: typeof users.$inferSelect): AuthUser {
  const prefs = row.notificationPrefs || {
    bookingAlerts: true,
    paymentAlerts: true,
    marketingEmails: false,
  };
  return {
    id: row.id,
    uid: row.uid,
    email: row.email,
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
    hasPassword: Boolean(row.passwordHash),
    isActive: row.isActive,
  };
}

export type AuthResolutionResult =
  | { status: 'OK'; user: AuthUser }
  | { status: 'SESSION_EXPIRED' }
  | { status: 'INACTIVE' }
  | { status: 'UNVERIFIED_EMAIL'; message: string }
  | { status: 'UNAUTHORIZED' };

export async function resolveAuthUserWithStatus(
  authHeader?: string
): Promise<AuthResolutionResult> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { status: 'UNAUTHORIZED' };
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    return { status: 'UNAUTHORIZED' };
  }

  // 1. Check ProDrivers signed session token
  if (token.startsWith('pd.')) {
    const verified = verifySessionTokenWithStatus(token);
    if (verified.status === 'EXPIRED') {
      return { status: 'SESSION_EXPIRED' };
    }
    if (verified.status === 'INVALID') {
      return { status: 'UNAUTHORIZED' };
    }
    const rows = await db
      .select()
      .from(users)
      .where(eq(users.id, verified.payload.sub))
      .limit(1);
    if (rows.length === 0) {
      return { status: 'UNAUTHORIZED' };
    }
    if (!rows[0].isActive) {
      return { status: 'INACTIVE' };
    }
    if (
      isProductionRuntime() &&
      (rows[0].isDemo || isDemoEmailAddress(rows[0].email)) &&
      rows[0].role === 'ADMIN'
    ) {
      return { status: 'INACTIVE' };
    }
    return { status: 'OK', user: toAuthUser(rows[0]) };
  }

  // 2. Verify Firebase ID Token
  try {
    const decodedToken = await adminAuth.verifyIdToken(token);
    const email = decodedToken.email || `${decodedToken.uid}@firebase.local`;
    const user = await getOrCreateFirebaseUser({
      uid: decodedToken.uid,
      email,
      emailVerified: Boolean(decodedToken.email_verified),
      fullName: decodedToken.name || email.split('@')[0],
      avatarUrl: decodedToken.picture,
    });
    if (!user.isActive) {
      return { status: 'INACTIVE' };
    }
    return { status: 'OK', user };
  } catch (err: unknown) {
    if (err instanceof EmailVerificationRequiredError) {
      return { status: 'UNVERIFIED_EMAIL', message: err.message };
    }
    const fbCode =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : '';
    if (fbCode === 'auth/id-token-expired' || fbCode === 'auth/id-token-revoked') {
      return { status: 'SESSION_EXPIRED' };
    }
    console.error('Firebase token verification/sync failed:', err);
    return { status: 'UNAUTHORIZED' };
  }
}

export async function resolveAuthUserFromHeader(
  authHeader?: string
): Promise<AuthUser | null> {
  const result = await resolveAuthUserWithStatus(authHeader);
  return result.status === 'OK' ? result.user : null;
}

export type RequestAuthResult =
  | {
      status: 'OK';
      user: AuthUser;
      session?: UserSessionRecord;
      authMethod: 'cookie' | 'bearer';
      rotatedCookieToken?: string;
    }
  | {
      status: 'SESSION_EXPIRED' | 'REVOKED' | 'INACTIVE' | 'UNAUTHORIZED' | 'CSRF_FAILED';
      clearCookie?: boolean;
    }
  | { status: 'UNVERIFIED_EMAIL'; message: string; clearCookie?: boolean };

export async function resolveRequestAuth(
  req: Request,
  options?: { sessionSvc?: ServerSessionService; allowBearerFallback?: boolean }
): Promise<RequestAuthResult> {
  const sessionSvc = options?.sessionSvc ?? sessionService;
  const rawCookie = getSessionCookieFromRequest(req);
  const authHeader = req.headers.authorization;
  const hasBearer = Boolean(authHeader && authHeader.startsWith('Bearer '));

  if (rawCookie) {
    if (!hasBearer && !verifyCookieCsrfProtection(req)) {
      return { status: 'CSRF_FAILED' };
    }

    const sessionResult = await sessionSvc.validateSession(rawCookie, {
      rotateIfDue: true,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
      ipAddress: req.ip ?? req.socket?.remoteAddress ?? null,
    });

    if (sessionResult.status === 'VALID') {
      const userRow = sessionResult.user;
      if (
        isProductionRuntime() &&
        (userRow.isDemo || isDemoEmailAddress(userRow.email)) &&
        userRow.role === 'ADMIN'
      ) {
        return { status: 'INACTIVE', clearCookie: true };
      }
      return {
        status: 'OK',
        user: toAuthUser(userRow),
        session: sessionResult.session,
        authMethod: 'cookie',
        rotatedCookieToken: sessionResult.rotatedCookieToken,
      };
    }

    if (!hasBearer || options?.allowBearerFallback === false) {
      if (sessionResult.status === 'EXPIRED') {
        return { status: 'SESSION_EXPIRED', clearCookie: true };
      }
      if (sessionResult.status === 'REVOKED') {
        return { status: 'REVOKED', clearCookie: true };
      }
      if (sessionResult.status === 'INACTIVE') {
        return { status: 'INACTIVE', clearCookie: true };
      }
      return { status: 'UNAUTHORIZED', clearCookie: true };
    }
  }

  if (!hasBearer) {
    return { status: 'UNAUTHORIZED' };
  }

  const bearerResult = await resolveAuthUserWithStatus(authHeader);
  if (bearerResult.status === 'OK') {
    return {
      status: 'OK',
      user: bearerResult.user,
      authMethod: 'bearer',
    };
  }
  return bearerResult;
}

export function createRequireAuthMiddleware(options?: {
  sessionSvc?: ServerSessionService;
}) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const result = await resolveRequestAuth(req, {
        sessionSvc: options?.sessionSvc,
      });

      if (result.status !== 'OK' && 'clearCookie' in result && result.clearCookie) {
        clearSessionCookieOnResponse(res, req, {
          isProduction: isProductionRuntime(),
        });
      }

      if (result.status === 'CSRF_FAILED') {
        return sendAuthError(res, {
          code: AUTH_ERROR_CODES.FORBIDDEN,
          message: 'Cross-site request rejected. Refresh the page and try again.',
          statusCode: 403,
        });
      }
      if (result.status === 'SESSION_EXPIRED') {
        return sendAuthError(res, {
          code: AUTH_ERROR_CODES.SESSION_EXPIRED,
          message: 'Your session has expired. Please sign in again.',
          statusCode: 401,
        });
      }
      if (result.status === 'REVOKED') {
        return sendAuthError(res, {
          code: AUTH_ERROR_CODES.UNAUTHORIZED,
          message: 'Your session is no longer valid. Please sign in again.',
          statusCode: 401,
        });
      }
      if (result.status === 'INACTIVE') {
        return sendAuthError(res, {
          code: AUTH_ERROR_CODES.FORBIDDEN,
          message: 'This account has been deactivated.',
          statusCode: 403,
        });
      }
      if (result.status === 'UNVERIFIED_EMAIL') {
        return sendAuthError(res, {
          code: AUTH_ERROR_CODES.FORBIDDEN,
          message: result.message,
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

      if (result.rotatedCookieToken) {
        setSessionCookieOnResponse(res, req, result.rotatedCookieToken, {
          isProduction: isProductionRuntime(),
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
  };
}

export const requireAuth = createRequireAuthMiddleware();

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
