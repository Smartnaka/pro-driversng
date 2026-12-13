import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express, { type Request, type Response } from 'express';
import {
  and,
  avg,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import { closePool, db } from './src/db/index.ts';
import {
  availabilityBlocks,
  bookings,
  bookingStatusLogs,
  driverDocuments,
  driverProfiles,
  notifications,
  payments,
  platformSettings,
  reviews,
  transactions,
  users,
  userSessions,
  vehicleImages,
  vehicleOwners,
  vehicles,
} from './src/db/schema.ts';
import {
  clearSessionCookieOnResponse,
  getOrCreateFirebaseUser,
  getSessionCookieFromRequest,
  hashPassword,
  isDemoEmailAddress,
  isProductionRuntime,
  isSafeImageInput,
  requireAuth,
  requireRole,
  sessionService,
  setSessionCookieOnResponse,
  toAuthUser,
  validateProductionAuthConfig,
  verifyCookieCsrfProtection,
  verifyPassword,
  type AuthRequest,
} from './src/server/auth.ts';
import {
  AdminBootstrapService,
  DrizzleAdminBootstrapRepository,
} from './src/server/admin-bootstrap.ts';
import {
  ACTIVE_BOOKING_STATUSES,
  assertDriverCanUpdateTripStatus,
  assertValidBookingTransition,
  BookingConflictError,
  BookingServiceError,
  BookingValidationError,
  checkAvailabilityConflicts,
  createAvailabilityBlockTransactional,
  createNotification,
  createTransactionalBooking,
  DISPUTE_STATUSES,
  isActiveBookingStatus,
  isValidBookingStatus,
  mapPostgresBookingError,
} from './src/server/bookings.ts';
import {
  canAccessDriverDocument,
  normalizeStoredDocumentDataUrl,
  parseAndValidateDocumentDataUrl,
  sanitizeDriverDocumentRecord,
} from './src/server/identity-docs.ts';
import {
  AUTH_ERROR_CODES,
  AuthAppError,
  isValidEmailFormat,
  normalizeEmailInput,
  sendAuthError,
  validatePasswordStrength,
  type AuthErrorCode,
  type AuthFieldErrors,
} from './src/server/auth-errors.ts';
import { LoginAttemptService } from './src/server/login.ts';
import { EnvMailTransport } from './src/server/mailer.ts';
import {
  DrizzlePasswordResetRepository,
  PasswordResetService,
  ResetValidationError,
} from './src/server/password-reset.ts';
import {
  createPostgresRateLimiter,
  createRateLimitMiddleware,
  RateLimitError,
} from './src/server/rate-limit.ts';
import { PaymentLifecycleService } from './src/server/payment-lifecycle.ts';
import { DrizzlePaymentRepository } from './src/server/payment-repository.ts';
import {
  getPaystackSecretKey,
  isSandboxPaymentAllowed,
  PaymentServiceError,
} from './src/server/paystack.ts';
import {
  calculateBookingPricing,
  getCommissionRatePct,
  type DurationUnit,
  type RentalOption,
  type ServiceType,
} from './src/server/pricing.ts';

dotenv.config();

const paymentLifecycle = new PaymentLifecycleService(new DrizzlePaymentRepository());
const loginAttemptService = new LoginAttemptService(
  createPostgresRateLimiter({ keyPrefix: 'auth:login' })
);
const registerRateLimiter = createPostgresRateLimiter({ keyPrefix: 'auth:register' });
const adminBootstrapRateLimiter = createPostgresRateLimiter({
  keyPrefix: 'auth:admin-bootstrap',
});
const firebaseSyncRateLimiter = createPostgresRateLimiter({
  keyPrefix: 'auth:firebase-sync',
});
const accountActionRateLimiter = createPostgresRateLimiter({
  keyPrefix: 'auth:account',
});
const adminApiRateLimiter = createPostgresRateLimiter({
  keyPrefix: 'admin:api',
});
const adminBootstrapService = new AdminBootstrapService({
  repo: new DrizzleAdminBootstrapRepository(db),
});

const passwordResetService = new PasswordResetService({
  limiter: createPostgresRateLimiter({ keyPrefix: 'auth:pwreset' }),
  repo: new DrizzlePasswordResetRepository(db),
  mailer: new EnvMailTransport(),
  hashPasswordFn: hashPassword,
  minResponseMs: 60,
});

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket.remoteAddress || 'unknown';
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);
const DEFAULT_PORT = 3000;

// Capture rawBody for Paystack HMAC-SHA512 webhook signature verification
app.use(
  express.json({
    limit: '2mb',
    verify: (req, _res, buf) => {
      (req as Request & { rawBody?: Buffer }).rawBody = buf;
    },
  })
);

app.use((err: unknown, _req: Request, res: Response, next: express.NextFunction) => {
  if (
    err instanceof SyntaxError &&
    'status' in err &&
    (err as { status?: number }).status === 400
  ) {
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.VALIDATION_ERROR,
      message: 'Malformed JSON request body.',
      statusCode: 400,
    });
  }
  return next(err);
});

// ---------------- HEALTH & CONFIG ----------------

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'prodrivers-api' });
});

app.get('/api/config', async (_req, res) => {
  const commissionRatePct = await getCommissionRatePct();
  res.json({
    paystackConfigured: Boolean(getPaystackSecretKey()),
    paystackPublicKey: process.env.PAYSTACK_PUBLIC_KEY || '',
    sandboxModeEnabled: isSandboxPaymentAllowed(),
    mapsApiKeyConfigured: Boolean(process.env.VITE_GOOGLE_MAPS_API_KEY),
    commissionRatePct,
    currency: 'NGN',
  });
});

// ---------------- AUTHENTICATION ----------------

app.post('/api/auth/register', async (req, res) => {
  try {
    const clientIp = getClientIp(req);
    await registerRateLimiter.checkAndRecord({
      key: `register:ip:${clientIp}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 12,
      message: 'Too many attempts. Please try again later.',
    });

    const {
      email,
      password,
      confirmPassword,
      fullName,
      phone,
      role = 'CUSTOMER',
      location = 'Victoria Island, Lagos',
      companyName,
      yearsExperience = 5,
    } = req.body ?? {};

    const normalizedEmail = normalizeEmailInput(email);
    const trimmedName = typeof fullName === 'string' ? fullName.trim() : '';
    const trimmedPhone = typeof phone === 'string' ? phone.trim() : '';
    const rawPassword = typeof password === 'string' ? password : '';
    const fieldErrors: AuthFieldErrors = {};

    if (trimmedName.length < 2) {
      fieldErrors.fullName = 'Enter your full name (at least 2 characters).';
    }
    if (!isValidEmailFormat(normalizedEmail)) {
      fieldErrors.email = 'Enter a valid email address.';
    }
    if (trimmedPhone && trimmedPhone.replace(/\D/g, '').length < 7) {
      fieldErrors.phone = 'Enter a valid contact phone number.';
    }
    const pwStrength = validatePasswordStrength(rawPassword);
    if (!pwStrength.valid) {
      fieldErrors.password = pwStrength.message || 'Password requirements not met.';
    }
    if (typeof confirmPassword === 'string' && rawPassword !== confirmPassword) {
      fieldErrors.confirmPassword = 'Passwords do not match.';
    }

    if (Object.keys(fieldErrors).length > 0) {
      let code: AuthErrorCode = AUTH_ERROR_CODES.VALIDATION_ERROR;
      let message = 'Please review the highlighted fields and try again.';
      const keys = Object.keys(fieldErrors);
      if (keys.length === 1) {
        if (fieldErrors.email) {
          code = AUTH_ERROR_CODES.INVALID_EMAIL;
          message = fieldErrors.email;
        } else if (fieldErrors.password) {
          code = AUTH_ERROR_CODES.WEAK_PASSWORD;
          message = fieldErrors.password;
        } else if (fieldErrors.confirmPassword) {
          code = AUTH_ERROR_CODES.PASSWORD_MISMATCH;
          message = fieldErrors.confirmPassword;
        } else {
          message = fieldErrors[keys[0]];
        }
      }
      return sendAuthError(res, {
        code,
        message,
        statusCode: 400,
        fieldErrors,
      });
    }

    if (typeof role === 'string' && role.trim().toUpperCase() === 'ADMIN') {
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message: 'Administrator accounts cannot be created via public registration.',
        statusCode: 403,
      });
    }

    const allowedRoles = ['CUSTOMER', 'DRIVER', 'VEHICLE_OWNER'];
    const targetRole = allowedRoles.includes(role) ? role : 'CUSTOMER';

    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, normalizedEmail))
      .limit(1);

    if (existing.length > 0) {
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.EMAIL_ALREADY_EXISTS,
        message: 'An account with this email address already exists.',
        statusCode: 409,
        fieldErrors: {
          email: 'An account with this email already exists. Try signing in instead.',
        },
      });
    }

    const createdUser = await db.transaction(async (tx) => {
      const uid = `local_${crypto.randomUUID()}`;
      const [user] = await tx
        .insert(users)
        .values({
          uid,
          email: normalizedEmail,
          fullName: trimmedName,
          phone: trimmedPhone || null,
          passwordHash: hashPassword(rawPassword),
          role: targetRole,
          isDemo: false,
        })
        .returning();

      if (targetRole === 'DRIVER') {
        await tx.insert(driverProfiles).values({
          userId: user.id,
          fullName: user.fullName,
          photoUrl: '/src/assets/images/driver_chinedu_okafor_1795309128141.jpg',
          location: String(location || 'Lagos'),
          serviceAreas: [String(location || 'Victoria Island'), 'Ikoyi', 'Lekki Phase 1'],
          yearsExperience: Math.max(1, Number(yearsExperience) || 3),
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

      if (targetRole === 'VEHICLE_OWNER') {
        await tx.insert(vehicleOwners).values({
          userId: user.id,
          companyName:
            typeof companyName === 'string' && companyName.trim()
              ? companyName.trim()
              : `${user.fullName} Fleet`,
          location: String(location || 'Lagos'),
          contactPhone: trimmedPhone || '+234 800 000 0000',
          verificationStatus: 'PENDING',
        });
      }

      await createNotification(
        {
          userId: user.id,
          type: 'GENERAL',
          title: 'Welcome to ProDrivers',
          message:
            targetRole === 'DRIVER'
              ? 'Complete your driver profile and submit verification credentials to start receiving bookings.'
              : targetRole === 'VEHICLE_OWNER'
                ? 'Complete your fleet verification and submit vehicles for admin approval.'
                : 'Complete your rider preferences to streamline future bookings.',
          linkUrl: '/onboarding',
        },
        tx as unknown as typeof db
      );

      return user;
    });

    const { cookieToken } = await sessionService.createSession({
      userId: createdUser.id,
      authMethod: 'PASSWORD',
      userAgent:
        typeof req.headers['user-agent'] === 'string'
          ? req.headers['user-agent']
          : null,
      ipAddress: getClientIp(req),
    });

    setSessionCookieOnResponse(res, req, cookieToken, {
      isProduction: isProductionRuntime(),
    });

    res.status(201).json({
      user: toAuthUser(createdUser),
    });
  } catch (err: unknown) {
    if (err instanceof RateLimitError) {
      return sendAuthError(res, {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        retryAfterSeconds: err.retryAfterSeconds,
      });
    }
    const pgCode =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : '';
    if (pgCode === '23505') {
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.EMAIL_ALREADY_EXISTS,
        message: 'An account with this email address already exists.',
        statusCode: 409,
        fieldErrors: {
          email: 'An account with this email already exists. Try signing in instead.',
        },
      });
    }
    console.error('Register error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to complete registration right now. Please try again.',
      statusCode: 500,
    });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body ?? {};
    const authenticated = await loginAttemptService.authenticate({
      email,
      password,
      clientIp: getClientIp(req),
      verifyPasswordFn: verifyPassword,
      findUserByEmail: async (normalizedEmail) => {
        const [row] = await db
          .select({
            id: users.id,
            uid: users.uid,
            email: users.email,
            role: users.role,
            passwordHash: users.passwordHash,
            isActive: users.isActive,
          })
          .from(users)
          .where(eq(users.email, normalizedEmail))
          .limit(1);
        return row ?? null;
      },
    });

    const [fullUser] = await db
      .select()
      .from(users)
      .where(eq(users.id, authenticated.id))
      .limit(1);

    if (!fullUser) {
      return sendAuthError(res, {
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
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message: 'Demo administrator accounts cannot be used in production.',
        statusCode: 403,
      });
    }

    const existingCookie = getSessionCookieFromRequest(req);
    if (existingCookie) {
      await sessionService
        .revokeSessionByCookie(existingCookie, 'REPLACED_BY_LOGIN')
        .catch(() => false);
    }

    const { cookieToken } = await sessionService.createSession({
      userId: fullUser.id,
      authMethod: 'PASSWORD',
      userAgent:
        typeof req.headers['user-agent'] === 'string'
          ? req.headers['user-agent']
          : null,
      ipAddress: getClientIp(req),
    });

    setSessionCookieOnResponse(res, req, cookieToken, {
      isProduction: isProductionRuntime(),
    });

    res.json({
      user: toAuthUser(fullUser),
    });
  } catch (err: unknown) {
    if (err instanceof RateLimitError) {
      return sendAuthError(res, {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        retryAfterSeconds: err.retryAfterSeconds,
      });
    }
    if (err instanceof AuthAppError) {
      return sendAuthError(res, {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        fieldErrors: err.fieldErrors,
        retryAfterSeconds: err.retryAfterSeconds,
      });
    }
    console.error('Login error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to sign in right now. Please try again.',
      statusCode: 500,
    });
  }
});

app.post('/api/auth/firebase-sync', requireAuth, async (req: AuthRequest, res) => {
  try {
    const clientIp = getClientIp(req);
    await firebaseSyncRateLimiter.checkAndRecord({
      key: `firebase-sync:ip:${clientIp}:user:${req.authUser!.id}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 20,
      message: 'Too many attempts. Please try again later.',
    });

    const requestedRole = req.body?.role;
    const authUser = req.authUser!;
    const initialRole = authUser.role;

    if (typeof requestedRole === 'string' && requestedRole.trim().toUpperCase() === 'ADMIN') {
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message: 'Administrator privileges cannot be assigned via profile sync.',
        statusCode: 403,
      });
    }

    // Optionally initialize driver or owner profile if newly registering via Google with a role
    if (requestedRole === 'DRIVER' && authUser.role === 'CUSTOMER') {
      const existingDriver = await db
        .select()
        .from(driverProfiles)
        .where(eq(driverProfiles.userId, authUser.id))
        .limit(1);
      if (existingDriver.length === 0) {
        await db.transaction(async (tx) => {
          await tx
            .update(users)
            .set({ role: 'DRIVER' })
            .where(eq(users.id, authUser.id));
          await tx.insert(driverProfiles).values({
            userId: authUser.id,
            fullName: authUser.fullName,
            photoUrl:
              authUser.avatarUrl ||
              '/src/assets/images/driver_chinedu_okafor_1795309128141.jpg',
            location: 'Victoria Island, Lagos',
            serviceAreas: ['Victoria Island', 'Ikoyi', 'Lekki Phase 1'],
            yearsExperience: 3,
            bio: 'Professional driver registered via Google Sign-In.',
            categories: ['Executive Chauffeur'],
            languages: ['English'],
            hourlyRateNgn: 3500,
            dailyRateNgn: 22000,
            weeklyRateNgn: 130000,
            monthlyRateNgn: 450000,
            verificationStatus: 'PENDING',
          });
        });
        authUser.role = 'DRIVER';
      }
    } else if (requestedRole === 'VEHICLE_OWNER' && authUser.role === 'CUSTOMER') {
      const existingOwner = await db
        .select()
        .from(vehicleOwners)
        .where(eq(vehicleOwners.userId, authUser.id))
        .limit(1);
      if (existingOwner.length === 0) {
        await db.transaction(async (tx) => {
          await tx
            .update(users)
            .set({ role: 'VEHICLE_OWNER' })
            .where(eq(users.id, authUser.id));
          await tx.insert(vehicleOwners).values({
            userId: authUser.id,
            companyName: `${authUser.fullName} Fleet`,
            location: 'Lagos',
            contactPhone: authUser.phone || '+234 800 000 0000',
            verificationStatus: 'PENDING',
          });
        });
        authUser.role = 'VEHICLE_OWNER';
      }
    }

    const roleChanged = initialRole !== authUser.role;
    const userAgent =
      typeof req.headers['user-agent'] === 'string'
        ? req.headers['user-agent']
        : null;
    const clientIpAddress = getClientIp(req);

    if (req.authSession && roleChanged) {
      const rotated = await sessionService.rotateSession(req.authSession, {
        authMethod: 'GOOGLE',
        userAgent,
        ipAddress: clientIpAddress,
        reason: 'ROLE_UPDATED',
        allowGraceWindow: false,
      });
      if (rotated.rotated && rotated.cookieToken) {
        setSessionCookieOnResponse(res, req, rotated.cookieToken, {
          isProduction: isProductionRuntime(),
        });
      }
    } else if (!req.authSession) {
      const { cookieToken } = await sessionService.createSession({
        userId: authUser.id,
        authMethod: 'GOOGLE',
        userAgent,
        ipAddress: clientIpAddress,
      });
      setSessionCookieOnResponse(res, req, cookieToken, {
        isProduction: isProductionRuntime(),
      });
    }

    res.json({ user: authUser });
  } catch (err) {
    if (err instanceof RateLimitError) {
      return sendAuthError(res, {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        retryAfterSeconds: err.retryAfterSeconds,
      });
    }
    console.error('Firebase sync error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to synchronize your account session. Please try again.',
      statusCode: 500,
    });
  }
});

app.post('/api/auth/admin-bootstrap', requireAuth, async (req: AuthRequest, res) => {
  const clientIp = getClientIp(req);
  const userAgent =
    typeof req.headers['user-agent'] === 'string'
      ? req.headers['user-agent']
      : null;
  const providedToken =
    req.body?.bootstrapToken ?? req.headers['x-admin-bootstrap-token'];

  try {
    await adminBootstrapRateLimiter.checkAndRecord({
      key: `admin-bootstrap:ip:${clientIp}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 10,
      message: 'Too many attempts. Please try again later.',
    });
    await adminBootstrapRateLimiter.checkAndRecord({
      key: `admin-bootstrap:ip:${clientIp}:user:${req.authUser!.id}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 5,
      message: 'Too many attempts. Please try again later.',
    });

    const { user: updated } = await adminBootstrapService.provisionAdmin({
      userId: req.authUser!.id,
      providedToken,
      ipAddress: clientIp,
      userAgent,
    });

    const authUser = toAuthUser(updated);

    if (req.authSession) {
      const rotated = await sessionService.rotateSession(req.authSession, {
        authMethod: 'BOOTSTRAP',
        userAgent,
        ipAddress: clientIp,
        reason: 'PRIVILEGE_ESCALATION',
        allowGraceWindow: false,
      });
      if (rotated.rotated && rotated.cookieToken) {
        setSessionCookieOnResponse(res, req, rotated.cookieToken, {
          isProduction: isProductionRuntime(),
        });
      }
    } else {
      const { cookieToken } = await sessionService.createSession({
        userId: authUser.id,
        authMethod: 'BOOTSTRAP',
        userAgent,
        ipAddress: clientIp,
      });
      setSessionCookieOnResponse(res, req, cookieToken, {
        isProduction: isProductionRuntime(),
      });
    }

    res.json({ user: authUser, bootstrapDeactivated: true });
  } catch (err) {
    if (err instanceof RateLimitError) {
      await adminBootstrapService.recordRejectedAttempt({
        actorUserId: req.authUser?.id ?? null,
        actorEmail: req.authUser?.email ?? null,
        providedToken,
        reason: 'RATE_LIMITED',
        ipAddress: clientIp,
        userAgent,
      });
      return sendAuthError(res, {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        retryAfterSeconds: err.retryAfterSeconds,
      });
    }
    if (err instanceof AuthAppError) {
      return sendAuthError(res, {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        fieldErrors: err.fieldErrors,
        retryAfterSeconds: err.retryAfterSeconds,
      });
    }
    console.error('Admin bootstrap error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to complete admin provisioning.',
      statusCode: 500,
    });
  }
});

app.post('/api/auth/password-reset/request', async (req, res) => {
  try {
    const { email } = req.body ?? {};
    const result = await passwordResetService.requestReset({
      email: typeof email === 'string' ? email : '',
      clientIp: getClientIp(req),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof RateLimitError) {
      return sendAuthError(res, {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        retryAfterSeconds: err.retryAfterSeconds,
      });
    }
    if (err instanceof ResetValidationError) {
      return sendAuthError(res, {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        fieldErrors: err.fieldErrors,
      });
    }
    console.error('Password reset request error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to process reset request right now. Please try again.',
      statusCode: 500,
    });
  }
});

app.post('/api/auth/password-reset/confirm', async (req, res) => {
  try {
    const { email, code, newPassword, confirmPassword } = req.body ?? {};
    const result = await passwordResetService.confirmReset({
      email: typeof email === 'string' ? email : '',
      code: typeof code === 'string' ? code : '',
      newPassword: typeof newPassword === 'string' ? newPassword : '',
      confirmPassword: typeof confirmPassword === 'string' ? confirmPassword : undefined,
      clientIp: getClientIp(req),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof RateLimitError) {
      return sendAuthError(res, {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        retryAfterSeconds: err.retryAfterSeconds,
      });
    }
    if (err instanceof ResetValidationError) {
      return sendAuthError(res, {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        fieldErrors: err.fieldErrors,
      });
    }
    console.error('Password reset confirm error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to reset password right now. Please try again.',
      statusCode: 500,
    });
  }
});

app.get('/api/auth/me', requireAuth, async (req: AuthRequest, res) => {
  try {
    const authUser = req.authUser!;
    const [driver] = await db
      .select()
      .from(driverProfiles)
      .where(eq(driverProfiles.userId, authUser.id))
      .limit(1);
    const [owner] = await db
      .select()
      .from(vehicleOwners)
      .where(eq(vehicleOwners.userId, authUser.id))
      .limit(1);

    let ownerVehiclesCount = 0;
    let driverDocsCount = 0;
    if (driver) {
      const [docAgg] = await db
        .select({ total: count() })
        .from(driverDocuments)
        .where(eq(driverDocuments.driverId, driver.id));
      driverDocsCount = Number(docAgg?.total ?? 0);
    }
    if (owner) {
      const [vehAgg] = await db
        .select({ total: count() })
        .from(vehicles)
        .where(eq(vehicles.ownerId, owner.id));
      ownerVehiclesCount = Number(vehAgg?.total ?? 0);
    }

    res.json({
      user: authUser,
      driverProfile: driver || null,
      vehicleOwner: owner || null,
      driverDocsCount,
      ownerVehiclesCount,
      session: req.authSession
        ? {
            expiresAt: req.authSession.expiresAt.toISOString(),
            idleExpiresAt: req.authSession.idleExpiresAt.toISOString(),
            authMethod: req.authSession.authMethod,
          }
        : null,
    });
  } catch (err) {
    console.error('Get me error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to load your profile right now.',
      statusCode: 500,
    });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const rawCookie = getSessionCookieFromRequest(req);
    const hasBearer = Boolean(req.headers.authorization?.startsWith('Bearer '));
    if (rawCookie && !hasBearer && !verifyCookieCsrfProtection(req)) {
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message: 'Cross-site request rejected. Refresh the page and try again.',
        statusCode: 403,
      });
    }

    if (rawCookie) {
      await sessionService.revokeSessionByCookie(rawCookie, 'USER_LOGOUT');
    }

    clearSessionCookieOnResponse(res, req, {
      isProduction: isProductionRuntime(),
    });
    res.json({ success: true, message: 'Signed out successfully.' });
  } catch (err) {
    console.error('Logout error:', err);
    clearSessionCookieOnResponse(res, req, {
      isProduction: isProductionRuntime(),
    });
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to complete sign out right now.',
      statusCode: 500,
    });
  }
});

app.post('/api/auth/logout-all', requireAuth, async (req: AuthRequest, res) => {
  try {
    const revokedCount = await sessionService.revokeAllUserSessions(
      req.authUser!.id,
      'USER_LOGOUT_ALL'
    );
    clearSessionCookieOnResponse(res, req, {
      isProduction: isProductionRuntime(),
    });
    res.json({
      success: true,
      revokedCount,
      message: 'Signed out from all active sessions.',
    });
  } catch (err) {
    console.error('Logout all sessions error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to revoke sessions right now.',
      statusCode: 500,
    });
  }
});

app.post('/api/auth/session/rotate', requireAuth, async (req: AuthRequest, res) => {
  try {
    const clientIp = getClientIp(req);
    await accountActionRateLimiter.checkAndRecord({
      key: `session-rotate:user:${req.authUser!.id}:ip:${clientIp}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 30,
      message: 'Too many attempts. Please try again later.',
    });

    const userAgent =
      typeof req.headers['user-agent'] === 'string'
        ? req.headers['user-agent']
        : null;

    let activeSession = req.authSession;
    if (req.authSession) {
      const rotated = await sessionService.rotateSession(req.authSession, {
        userAgent,
        ipAddress: clientIp,
        reason: 'EXPLICIT_ROTATE',
        allowGraceWindow: false,
        preserveAbsoluteExpiry: true,
      });
      if (!rotated.rotated) {
        return sendAuthError(res, {
          code: AUTH_ERROR_CODES.UNAUTHORIZED,
          message: 'Your session is no longer valid. Please sign in again.',
          statusCode: 401,
        });
      }
      activeSession = rotated.session;
      setSessionCookieOnResponse(res, req, rotated.cookieToken, {
        isProduction: isProductionRuntime(),
      });
    } else {
      const created = await sessionService.createSession({
        userId: req.authUser!.id,
        authMethod: 'GOOGLE',
        userAgent,
        ipAddress: clientIp,
      });
      activeSession = created.session;
      setSessionCookieOnResponse(res, req, created.cookieToken, {
        isProduction: isProductionRuntime(),
      });
    }

    res.json({
      user: req.authUser,
      session: {
        expiresAt: activeSession.expiresAt.toISOString(),
        idleExpiresAt: activeSession.idleExpiresAt.toISOString(),
        authMethod: activeSession.authMethod,
      },
    });
  } catch (err) {
    if (err instanceof RateLimitError) {
      return sendAuthError(res, {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        retryAfterSeconds: err.retryAfterSeconds,
      });
    }
    console.error('Session rotate error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to refresh session right now.',
      statusCode: 500,
    });
  }
});

app.patch('/api/auth/me', requireAuth, async (req: AuthRequest, res) => {
  try {
    const {
      fullName,
      phone,
      email,
      avatarUrl,
      defaultPickupLocation,
      onboardingCompleted,
      notificationPrefs,
    } = req.body ?? {};

    const authUser = req.authUser!;
    let nextEmail = authUser.email;
    const fieldErrors: AuthFieldErrors = {};

    if (typeof fullName === 'string' && fullName.trim().length > 0 && fullName.trim().length < 2) {
      fieldErrors.fullName = 'Full name must be at least 2 characters.';
    }

    if (typeof email === 'string' && email.trim().toLowerCase() !== authUser.email) {
      const candidate = normalizeEmailInput(email);
      if (!isValidEmailFormat(candidate)) {
        return sendAuthError(res, {
          code: AUTH_ERROR_CODES.INVALID_EMAIL,
          message: 'Enter a valid email address.',
          statusCode: 400,
          fieldErrors: { email: 'Enter a valid email address.' },
        });
      }
      const existing = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, candidate))
        .limit(1);
      if (existing.length > 0 && existing[0].id !== authUser.id) {
        return sendAuthError(res, {
          code: AUTH_ERROR_CODES.EMAIL_ALREADY_EXISTS,
          message: 'That email address is already in use.',
          statusCode: 409,
          fieldErrors: { email: 'That email address is already in use.' },
        });
      }
      nextEmail = candidate;
    }

    let nextAvatar = authUser.avatarUrl;
    if (avatarUrl === null || avatarUrl === '') {
      nextAvatar = null;
    } else if (avatarUrl !== undefined) {
      if (!isSafeImageInput(avatarUrl)) {
        fieldErrors.avatarUrl =
          'Avatar must be a valid HTTPS URL, preset asset, or PNG/JPEG/WEBP image under 650KB.';
      } else {
        nextAvatar = avatarUrl.trim();
      }
    }

    if (Object.keys(fieldErrors).length > 0) {
      const firstMsg = Object.values(fieldErrors)[0];
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.VALIDATION_ERROR,
        message: firstMsg,
        statusCode: 400,
        fieldErrors,
      });
    }

    const nextName =
      typeof fullName === 'string' && fullName.trim().length >= 2
        ? fullName.trim()
        : authUser.fullName;

    const nextPrefs = notificationPrefs && typeof notificationPrefs === 'object'
      ? {
          bookingAlerts:
            typeof notificationPrefs.bookingAlerts === 'boolean'
              ? notificationPrefs.bookingAlerts
              : authUser.notificationPrefs.bookingAlerts,
          paymentAlerts:
            typeof notificationPrefs.paymentAlerts === 'boolean'
              ? notificationPrefs.paymentAlerts
              : authUser.notificationPrefs.paymentAlerts,
          marketingEmails:
            typeof notificationPrefs.marketingEmails === 'boolean'
              ? notificationPrefs.marketingEmails
              : authUser.notificationPrefs.marketingEmails,
        }
      : authUser.notificationPrefs;

    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(users)
        .set({
          fullName: nextName,
          email: nextEmail,
          phone: typeof phone === 'string' ? phone.trim() : authUser.phone,
          avatarUrl: nextAvatar,
          defaultPickupLocation:
            typeof defaultPickupLocation === 'string'
              ? defaultPickupLocation.trim() || null
              : authUser.defaultPickupLocation,
          onboardingCompleted:
            typeof onboardingCompleted === 'boolean'
              ? onboardingCompleted
              : authUser.onboardingCompleted,
          notificationPrefs: nextPrefs,
        })
        .where(eq(users.id, authUser.id))
        .returning();

      if (authUser.role === 'DRIVER' && nextName !== authUser.fullName) {
        await tx
          .update(driverProfiles)
          .set({ fullName: nextName })
          .where(eq(driverProfiles.userId, authUser.id));
      }

      return row;
    });

    res.json({ user: toAuthUser(updated) });
  } catch (err) {
    console.error('Update profile error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to update profile settings.',
      statusCode: 500,
    });
  }
});

app.post('/api/auth/me/password', requireAuth, async (req: AuthRequest, res) => {
  try {
    const clientIp = getClientIp(req);
    await accountActionRateLimiter.checkAndRecord({
      key: `password-change:user:${req.authUser!.id}:ip:${clientIp}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 10,
      message: 'Too many attempts. Please try again later.',
    });

    const { currentPassword, newPassword, confirmPassword } = req.body ?? {};
    const pwStrength = validatePasswordStrength(newPassword);
    if (!pwStrength.valid) {
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.WEAK_PASSWORD,
        message: pwStrength.message || 'Password requirements not met.',
        statusCode: 400,
        fieldErrors: {
          newPassword: pwStrength.message || 'Password requirements not met.',
        },
      });
    }
    if (typeof confirmPassword === 'string' && newPassword !== confirmPassword) {
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.PASSWORD_MISMATCH,
        message: 'Passwords do not match.',
        statusCode: 400,
        fieldErrors: { confirmPassword: 'Passwords do not match.' },
      });
    }

    const [userRow] = await db
      .select()
      .from(users)
      .where(eq(users.id, req.authUser!.id))
      .limit(1);

    if (!userRow) {
      return sendAuthError(res, {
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
        return sendAuthError(res, {
          code: AUTH_ERROR_CODES.INVALID_CREDENTIALS,
          message: 'Current password is incorrect.',
          statusCode: 401,
          fieldErrors: { currentPassword: 'Current password is incorrect.' },
        });
      }
    }

    await db
      .update(users)
      .set({ passwordHash: hashPassword(newPassword) })
      .where(eq(users.id, userRow.id));

    await sessionService.revokeAllUserSessions(
      userRow.id,
      'PASSWORD_CHANGE',
      req.authSession?.sessionId
    );

    if (req.authSession) {
      const rotated = await sessionService.rotateSession(req.authSession, {
        userAgent:
          typeof req.headers['user-agent'] === 'string'
            ? req.headers['user-agent']
            : null,
        ipAddress: clientIp,
        reason: 'PASSWORD_CHANGE',
        allowGraceWindow: false,
      });
      if (rotated.rotated && rotated.cookieToken) {
        setSessionCookieOnResponse(res, req, rotated.cookieToken, {
          isProduction: isProductionRuntime(),
        });
      }
    }

    res.json({ message: 'Password updated successfully.' });
  } catch (err) {
    if (err instanceof RateLimitError) {
      return sendAuthError(res, {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        retryAfterSeconds: err.retryAfterSeconds,
      });
    }
    console.error('Change password error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to update password right now.',
      statusCode: 500,
    });
  }
});

app.post('/api/auth/me/deactivate', requireAuth, async (req: AuthRequest, res) => {
  try {
    const clientIp = getClientIp(req);
    await accountActionRateLimiter.checkAndRecord({
      key: `deactivate:user:${req.authUser!.id}:ip:${clientIp}`,
      windowMs: 15 * 60 * 1000,
      maxHits: 5,
      message: 'Too many attempts. Please try again later.',
    });

    if (req.authUser!.role === 'ADMIN') {
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.FORBIDDEN,
        message: 'Admin accounts cannot be self-deactivated.',
        statusCode: 403,
      });
    }

    const { password } = req.body ?? {};
    const [userRow] = await db
      .select()
      .from(users)
      .where(eq(users.id, req.authUser!.id))
      .limit(1);

    if (!userRow) {
      return sendAuthError(res, {
        code: AUTH_ERROR_CODES.UNAUTHORIZED,
        message: 'Account not found.',
        statusCode: 404,
      });
    }

    if (userRow.passwordHash) {
      if (typeof password !== 'string' || !verifyPassword(password, userRow.passwordHash)) {
        return sendAuthError(res, {
          code: AUTH_ERROR_CODES.INVALID_CREDENTIALS,
          message: 'Enter your current password to confirm deactivation.',
          statusCode: 401,
          fieldErrors: { password: 'The password you entered is incorrect.' },
        });
      }
    }

    await db
      .update(users)
      .set({ isActive: false })
      .where(eq(users.id, userRow.id));

    await sessionService.revokeAllUserSessions(userRow.id, 'ACCOUNT_DEACTIVATED');
    clearSessionCookieOnResponse(res, req, {
      isProduction: isProductionRuntime(),
    });

    res.json({ message: 'Account deactivated.' });
  } catch (err) {
    if (err instanceof RateLimitError) {
      return sendAuthError(res, {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        retryAfterSeconds: err.retryAfterSeconds,
      });
    }
    console.error('Deactivate account error:', err);
    return sendAuthError(res, {
      code: AUTH_ERROR_CODES.SERVER_ERROR,
      message: 'Unable to deactivate account right now.',
      statusCode: 500,
    });
  }
});

// ---------------- NOTIFICATIONS ----------------

app.get('/api/notifications', requireAuth, async (req: AuthRequest, res) => {
  try {
    const rows = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, req.authUser!.id))
      .orderBy(desc(notifications.createdAt))
      .limit(50);

    const unreadCount = rows.filter((n) => !n.isRead).length;
    res.json({ notifications: rows, unreadCount });
  } catch (err) {
    console.error('Load notifications error:', err);
    res.status(500).json({ error: 'Unable to load notifications.' });
  }
});

app.patch('/api/notifications/:id/read', requireAuth, async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid notification ID.' });
    }

    const [updated] = await db
      .update(notifications)
      .set({ isRead: true })
      .where(
        and(
          eq(notifications.id, id),
          eq(notifications.userId, req.authUser!.id)
        )
      )
      .returning();

    if (!updated) {
      return res.status(404).json({ error: 'Notification not found.' });
    }

    res.json({ notification: updated });
  } catch (err) {
    console.error('Mark notification read error:', err);
    res.status(500).json({ error: 'Unable to update notification.' });
  }
});

app.post('/api/notifications/read-all', requireAuth, async (req: AuthRequest, res) => {
  try {
    await db
      .update(notifications)
      .set({ isRead: true })
      .where(
        and(
          eq(notifications.userId, req.authUser!.id),
          eq(notifications.isRead, false)
        )
      );

    res.json({ success: true });
  } catch (err) {
    console.error('Mark all notifications read error:', err);
    res.status(500).json({ error: 'Unable to update notifications.' });
  }
});

// ---------------- PUBLIC MARKETPLACE: DRIVERS ----------------

app.get('/api/drivers', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const location = String(req.query.location || '').trim();
    const availability = String(req.query.availability || '').trim();
    const minExp = Number(req.query.minExp || 0);
    const maxPrice = Number(req.query.maxPrice || 0);
    const category = String(req.query.category || '').trim();

    const conditions = [eq(driverProfiles.verificationStatus, 'VERIFIED')];

    if (q) {
      conditions.push(
        or(
          ilike(driverProfiles.fullName, `%${q}%`),
          ilike(driverProfiles.location, `%${q}%`),
          ilike(driverProfiles.bio, `%${q}%`)
        )!
      );
    }
    if (location && location !== 'ALL') {
      conditions.push(ilike(driverProfiles.location, `%${location}%`));
    }
    if (availability && availability !== 'ALL') {
      conditions.push(eq(driverProfiles.availabilityStatus, availability));
    }
    if (minExp > 0) {
      conditions.push(gte(driverProfiles.yearsExperience, minExp));
    }
    if (maxPrice > 0) {
      conditions.push(lte(driverProfiles.dailyRateNgn, maxPrice));
    }

    let rows = await db
      .select()
      .from(driverProfiles)
      .where(and(...conditions))
      .orderBy(desc(driverProfiles.ratingAvg));

    if (category && category !== 'ALL') {
      rows = rows.filter((d) =>
        d.categories.some((c) => c.toLowerCase().includes(category.toLowerCase()))
      );
    }

    res.json({ drivers: rows });
  } catch (err) {
    console.error('List drivers error:', err);
    res.status(500).json({ error: 'Unable to load drivers.' });
  }
});

app.get('/api/drivers/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid driver ID.' });
    }

    const [driver] = await db
      .select()
      .from(driverProfiles)
      .where(eq(driverProfiles.id, id))
      .limit(1);

    if (!driver || driver.verificationStatus !== 'VERIFIED') {
      return res.status(404).json({ error: 'Driver profile not found.' });
    }

    const docs = await db
      .select({
        id: driverDocuments.id,
        docType: driverDocuments.docType,
        status: driverDocuments.status,
        verifiedAt: driverDocuments.verifiedAt,
      })
      .from(driverDocuments)
      .where(
        and(
          eq(driverDocuments.driverId, driver.id),
          eq(driverDocuments.status, 'VERIFIED')
        )
      );

    const driverReviews = await db
      .select({
        id: reviews.id,
        rating: reviews.rating,
        comment: reviews.comment,
        isDemo: reviews.isDemo,
        createdAt: reviews.createdAt,
        customerName: users.fullName,
      })
      .from(reviews)
      .innerJoin(users, eq(reviews.customerId, users.id))
      .where(eq(reviews.driverId, driver.id))
      .orderBy(desc(reviews.createdAt));

    const bookedRanges = await db
      .select({
        startDate: bookings.startDate,
        endDate: bookings.endDate,
        status: bookings.status,
      })
      .from(bookings)
      .where(
        and(
          eq(bookings.driverId, driver.id),
          inArray(bookings.status, [...ACTIVE_BOOKING_STATUSES])
        )
      );

    const blockedRanges = await db
      .select({
        startDate: availabilityBlocks.startDate,
        endDate: availabilityBlocks.endDate,
        reason: availabilityBlocks.reason,
      })
      .from(availabilityBlocks)
      .where(
        and(
          eq(availabilityBlocks.targetType, 'DRIVER'),
          eq(availabilityBlocks.targetId, driver.id)
        )
      );

    res.json({
      driver,
      verifiedDocuments: docs,
      reviews: driverReviews,
      unavailableWindows: [...bookedRanges, ...blockedRanges],
    });
  } catch (err) {
    console.error('Get driver profile error:', err);
    res.status(500).json({ error: 'Unable to load driver profile.' });
  }
});

// ---------------- PUBLIC MARKETPLACE: VEHICLES ----------------

app.get('/api/cars', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const location = String(req.query.location || '').trim();
    const category = String(req.query.category || '').trim();
    const transmission = String(req.query.transmission || '').trim();
    const minSeats = Number(req.query.minSeats || 0);
    const maxPrice = Number(req.query.maxPrice || 0);
    const rentalOption = String(req.query.rentalOption || '').trim();

    const conditions = [
      eq(vehicles.approvalStatus, 'APPROVED'),
      eq(vehicleOwners.verificationStatus, 'VERIFIED'),
    ];

    if (q) {
      conditions.push(
        or(
          ilike(vehicles.make, `%${q}%`),
          ilike(vehicles.model, `%${q}%`),
          ilike(vehicles.location, `%${q}%`)
        )!
      );
    }
    if (location && location !== 'ALL') {
      conditions.push(ilike(vehicles.location, `%${location}%`));
    }
    if (category && category !== 'ALL') {
      conditions.push(eq(vehicles.category, category.toUpperCase()));
    }
    if (transmission && transmission !== 'ALL') {
      conditions.push(eq(vehicles.transmission, transmission.toUpperCase()));
    }
    if (minSeats > 0) {
      conditions.push(gte(vehicles.seats, minSeats));
    }
    if (maxPrice > 0) {
      conditions.push(lte(vehicles.dailyRateNgn, maxPrice));
    }
    if (rentalOption === 'SELF_DRIVE') {
      conditions.push(eq(vehicles.allowsSelfDrive, true));
    } else if (rentalOption === 'CHAUFFEUR') {
      conditions.push(eq(vehicles.allowsChauffeur, true));
    }

    const rows = await db
      .select({
        vehicle: vehicles,
        ownerCompany: vehicleOwners.companyName,
      })
      .from(vehicles)
      .innerJoin(vehicleOwners, eq(vehicles.ownerId, vehicleOwners.id))
      .where(and(...conditions))
      .orderBy(desc(vehicles.createdAt));

    res.json({
      cars: rows.map((r) => ({
        ...r.vehicle,
        ownerCompany: r.ownerCompany,
      })),
    });
  } catch (err) {
    console.error('List cars error:', err);
    res.status(500).json({ error: 'Unable to load vehicles.' });
  }
});

app.get('/api/cars/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid vehicle ID.' });
    }

    const rows = await db
      .select({
        vehicle: vehicles,
        ownerCompany: vehicleOwners.companyName,
        ownerLocation: vehicleOwners.location,
        ownerVerificationStatus: vehicleOwners.verificationStatus,
      })
      .from(vehicles)
      .innerJoin(vehicleOwners, eq(vehicles.ownerId, vehicleOwners.id))
      .where(eq(vehicles.id, id))
      .limit(1);

    if (
      rows.length === 0 ||
      rows[0].vehicle.approvalStatus !== 'APPROVED' ||
      rows[0].ownerVerificationStatus !== 'VERIFIED'
    ) {
      return res.status(404).json({ error: 'Vehicle listing not found.' });
    }

    const gallery = await db
      .select()
      .from(vehicleImages)
      .where(eq(vehicleImages.vehicleId, id));

    const carReviews = await db
      .select({
        id: reviews.id,
        rating: reviews.rating,
        comment: reviews.comment,
        isDemo: reviews.isDemo,
        createdAt: reviews.createdAt,
        customerName: users.fullName,
      })
      .from(reviews)
      .innerJoin(users, eq(reviews.customerId, users.id))
      .where(eq(reviews.vehicleId, id))
      .orderBy(desc(reviews.createdAt));

    const bookedRanges = await db
      .select({
        startDate: bookings.startDate,
        endDate: bookings.endDate,
        status: bookings.status,
      })
      .from(bookings)
      .where(
        and(
          eq(bookings.vehicleId, id),
          inArray(bookings.status, [...ACTIVE_BOOKING_STATUSES])
        )
      );

    const blockedRanges = await db
      .select({
        startDate: availabilityBlocks.startDate,
        endDate: availabilityBlocks.endDate,
        reason: availabilityBlocks.reason,
      })
      .from(availabilityBlocks)
      .where(
        and(
          eq(availabilityBlocks.targetType, 'VEHICLE'),
          eq(availabilityBlocks.targetId, id)
        )
      );

    res.json({
      car: {
        ...rows[0].vehicle,
        ownerCompany: rows[0].ownerCompany,
        ownerLocation: rows[0].ownerLocation,
      },
      images: gallery,
      reviews: carReviews,
      unavailableWindows: [...bookedRanges, ...blockedRanges],
    });
  } catch (err) {
    console.error('Get car error:', err);
    res.status(500).json({ error: 'Unable to load vehicle details.' });
  }
});

// ---------------- PUBLIC GENUINE REVIEWS ----------------

app.get('/api/reviews/public', async (_req, res) => {
  try {
    const rows = await db
      .select({
        id: reviews.id,
        rating: reviews.rating,
        comment: reviews.comment,
        createdAt: reviews.createdAt,
        customerName: users.fullName,
        serviceType: bookings.serviceType,
        driverName: driverProfiles.fullName,
        vehicleMake: vehicles.make,
        vehicleModel: vehicles.model,
      })
      .from(reviews)
      .innerJoin(users, eq(reviews.customerId, users.id))
      .innerJoin(bookings, eq(reviews.bookingId, bookings.id))
      .leftJoin(driverProfiles, eq(reviews.driverId, driverProfiles.id))
      .leftJoin(vehicles, eq(reviews.vehicleId, vehicles.id))
      .where(eq(reviews.isDemo, false))
      .orderBy(desc(reviews.createdAt))
      .limit(6);

    res.json({ reviews: rows });
  } catch (err) {
    console.error('Public reviews error:', err);
    res.status(500).json({ error: 'Unable to load customer reviews.' });
  }
});

// ---------------- SERVER-SIDE PRICING QUOTE ----------------

app.post('/api/pricing/quote', async (req, res) => {
  try {
    const {
      driverId,
      vehicleId,
      serviceType = 'DRIVER_HIRE',
      rentalOption = 'CHAUFFEUR',
      durationUnit = 'DAILY',
      durationCount = 1,
    } = req.body ?? {};

    const quote = await calculateBookingPricing({
      driverId: driverId ? Number(driverId) : null,
      vehicleId: vehicleId ? Number(vehicleId) : null,
      serviceType: serviceType as ServiceType,
      rentalOption: rentalOption as RentalOption,
      durationUnit: durationUnit as DurationUnit,
      durationCount:
        durationCount === undefined || durationCount === null || durationCount === ''
          ? 1
          : Number(durationCount),
    });

    res.json({ quote });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unable to calculate quote.';
    res.status(400).json({ error: msg });
  }
});

// ---------------- BOOKINGS ----------------

app.post('/api/bookings', requireAuth, async (req: AuthRequest, res) => {
  try {
    const {
      driverId,
      vehicleId,
      serviceType = 'DRIVER_HIRE',
      rentalOption = 'CHAUFFEUR',
      durationUnit = 'DAILY',
      durationCount = 1,
      startDateIso,
      pickupLocation,
      destination,
      customerName,
      customerPhone,
      customerEmail,
      notes,
    } = req.body ?? {};

    if (!startDateIso || !pickupLocation || !customerName || !customerPhone || !customerEmail) {
      return res.status(400).json({
        error: 'Pickup date, pickup location, and customer contact details are required.',
        code: 'MISSING_REQUIRED_FIELDS',
      });
    }

    const parsedDriverId =
      driverId === undefined || driverId === null || driverId === ''
        ? null
        : Number(driverId);
    const parsedVehicleId =
      vehicleId === undefined || vehicleId === null || vehicleId === ''
        ? null
        : Number(vehicleId);
    const parsedDurationCount =
      durationCount === undefined || durationCount === null || durationCount === ''
        ? 1
        : Number(durationCount);

    const result = await createTransactionalBooking({
      customerId: req.authUser!.id,
      driverId: parsedDriverId,
      vehicleId: parsedVehicleId,
      serviceType: serviceType as ServiceType,
      rentalOption: rentalOption as RentalOption,
      durationUnit: durationUnit as DurationUnit,
      durationCount: parsedDurationCount,
      startDateIso: String(startDateIso),
      pickupLocation: String(pickupLocation),
      destination: destination ? String(destination) : undefined,
      customerName: String(customerName),
      customerPhone: String(customerPhone),
      customerEmail: String(customerEmail),
      notes: notes ? String(notes) : undefined,
    });

    res.status(201).json(result);
  } catch (err: unknown) {
    const bookingErr =
      err instanceof BookingServiceError ? err : mapPostgresBookingError(err);
    if (bookingErr) {
      return res.status(bookingErr.statusCode).json({
        error: bookingErr.message,
        code: bookingErr.code,
      });
    }
    const message = err instanceof Error ? err.message : 'Failed to create booking.';
    const status = message.includes('already') || message.includes('unavailable') ? 409 : 400;
    res.status(status).json({ error: message });
  }
});

app.get('/api/bookings', requireAuth, async (req: AuthRequest, res) => {
  try {
    const user = req.authUser!;
    const rows = await db
      .select({
        booking: bookings,
        driverName: driverProfiles.fullName,
        driverPhoto: driverProfiles.photoUrl,
        vehicleMake: vehicles.make,
        vehicleModel: vehicles.model,
        vehicleYear: vehicles.year,
        vehicleImage: vehicles.primaryImageUrl,
        reviewId: reviews.id,
      })
      .from(bookings)
      .leftJoin(driverProfiles, eq(bookings.driverId, driverProfiles.id))
      .leftJoin(vehicles, eq(bookings.vehicleId, vehicles.id))
      .leftJoin(reviews, eq(bookings.id, reviews.bookingId))
      .where(eq(bookings.customerId, user.id))
      .orderBy(desc(bookings.createdAt));

    res.json({
      bookings: rows.map((r) => ({
        ...r.booking,
        driverName: r.driverName,
        driverPhoto: r.driverPhoto,
        vehicleName: r.vehicleMake
          ? `${r.vehicleYear} ${r.vehicleMake} ${r.vehicleModel}`
          : null,
        vehicleImage: r.vehicleImage,
        hasReview: Boolean(r.reviewId),
      })),
    });
  } catch (err) {
    console.error('List customer bookings error:', err);
    res.status(500).json({ error: 'Unable to load bookings.' });
  }
});

app.get('/api/bookings/:id', requireAuth, async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid booking ID.' });
    }

    const [booking] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.id, id))
      .limit(1);

    if (!booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }

    // Strict ownership check
    const user = req.authUser!;
    let authorized = user.role === 'ADMIN' || booking.customerId === user.id;

    if (!authorized && booking.driverId) {
      const [driver] = await db
        .select()
        .from(driverProfiles)
        .where(eq(driverProfiles.id, booking.driverId))
        .limit(1);
      if (driver && driver.userId === user.id) authorized = true;
    }

    if (!authorized && booking.vehicleId) {
      const [vehicle] = await db
        .select({ ownerUserId: vehicleOwners.userId })
        .from(vehicles)
        .innerJoin(vehicleOwners, eq(vehicles.ownerId, vehicleOwners.id))
        .where(eq(vehicles.id, booking.vehicleId))
        .limit(1);
      if (vehicle && vehicle.ownerUserId === user.id) authorized = true;
    }

    if (!authorized) {
      return res.status(403).json({ error: 'Access denied for this booking.' });
    }

    const logs = await db
      .select()
      .from(bookingStatusLogs)
      .where(eq(bookingStatusLogs.bookingId, booking.id))
      .orderBy(desc(bookingStatusLogs.createdAt));

    const bookingPayments = await db
      .select({
        id: payments.id,
        bookingId: payments.bookingId,
        reference: payments.reference,
        provider: payments.provider,
        amountNgn: payments.amountNgn,
        currency: payments.currency,
        status: payments.status,
        channel: payments.channel,
        paidAt: payments.paidAt,
        createdAt: payments.createdAt,
      })
      .from(payments)
      .where(eq(payments.bookingId, booking.id))
      .orderBy(desc(payments.createdAt));

    let assignedDriver: {
      id: number;
      fullName: string;
      photoUrl: string;
      location: string;
      yearsExperience: number;
      verificationStatus: string;
    } | null = null;

    if (booking.driverId) {
      const [dRow] = await db
        .select({
          id: driverProfiles.id,
          fullName: driverProfiles.fullName,
          photoUrl: driverProfiles.photoUrl,
          location: driverProfiles.location,
          yearsExperience: driverProfiles.yearsExperience,
          verificationStatus: driverProfiles.verificationStatus,
        })
        .from(driverProfiles)
        .where(eq(driverProfiles.id, booking.driverId))
        .limit(1);
      assignedDriver = dRow || null;
    }

    let assignedVehicle: {
      id: number;
      make: string;
      model: string;
      year: number;
      category: string;
      transmission: string;
      seats: number;
      location: string;
      primaryImageUrl: string;
      approvalStatus: string;
    } | null = null;

    if (booking.vehicleId) {
      const [vRow] = await db
        .select({
          id: vehicles.id,
          make: vehicles.make,
          model: vehicles.model,
          year: vehicles.year,
          category: vehicles.category,
          transmission: vehicles.transmission,
          seats: vehicles.seats,
          location: vehicles.location,
          primaryImageUrl: vehicles.primaryImageUrl,
          approvalStatus: vehicles.approvalStatus,
        })
        .from(vehicles)
        .where(eq(vehicles.id, booking.vehicleId))
        .limit(1);
      assignedVehicle = vRow || null;
    }

    const isCustomerOrAdmin =
      user.role === 'ADMIN' || booking.customerId === user.id;

    // Limit personal contact exposure on partner views; only confirmed/active bookings share phone
    const canSeeContactPhone =
      isCustomerOrAdmin ||
      ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'].includes(booking.status);

    res.json({
      booking: {
        ...booking,
        customerEmail: isCustomerOrAdmin ? booking.customerEmail : '',
        customerPhone: canSeeContactPhone ? booking.customerPhone : 'Shared on confirmation',
      },
      driver: assignedDriver,
      vehicle: assignedVehicle,
      statusLogs: logs,
      payments: bookingPayments,
    });
  } catch (err) {
    console.error('Get booking detail error:', err);
    res.status(500).json({ error: 'Unable to load booking.' });
  }
});

app.post('/api/bookings/:id/cancel', requireAuth, async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid booking ID.' });
    }

    const [booking] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.id, id))
      .limit(1);

    if (!booking || booking.customerId !== req.authUser!.id) {
      return res.status(404).json({ error: 'Booking not found.' });
    }

    if (!['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(booking.status)) {
      return res.status(400).json({
        error: `Bookings in ${booking.status} status cannot be cancelled.`,
      });
    }

    const refundResult = await paymentLifecycle.refundPaidBooking({
      bookingId: booking.id,
      actorUserId: req.authUser!.id,
      reason: 'Cancelled by customer',
    });

    if (refundResult.refunded) {
      return res.json({ booking: refundResult.booking });
    }

    const updated = await db.transaction(async (tx) => {
      const [lockedBooking] = await tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, id))
        .for('update')
        .limit(1);

      if (!lockedBooking || lockedBooking.customerId !== req.authUser!.id) {
        throw new BookingServiceError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
      }

      if (!['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(lockedBooking.status)) {
        throw new BookingServiceError(
          409,
          'INVALID_STATUS_TRANSITION',
          `Bookings in ${lockedBooking.status} status cannot be cancelled.`
        );
      }

      assertValidBookingTransition(lockedBooking.status, 'CANCELLED');

      const [paidCheck] = await tx
        .select({ id: payments.id })
        .from(payments)
        .where(
          and(
            eq(payments.bookingId, lockedBooking.id),
            inArray(payments.status, ['PAID', 'REFUND_PENDING'])
          )
        )
        .for('update')
        .limit(1);

      if (paidCheck) {
        throw new BookingConflictError(
          'Payment was finalized concurrently. Please retry cancellation to initiate refund.',
          'PAYMENT_CONCURRENCY_CONFLICT'
        );
      }

      const [row] = await tx
        .update(bookings)
        .set({ status: 'CANCELLED', updatedAt: new Date() })
        .where(eq(bookings.id, lockedBooking.id))
        .returning();

      await tx.insert(bookingStatusLogs).values({
        bookingId: lockedBooking.id,
        fromStatus: lockedBooking.status,
        toStatus: 'CANCELLED',
        changedByUserId: req.authUser!.id,
        note: 'Cancelled by customer prior to payment.',
      });

      await createNotification(
        {
          userId: lockedBooking.customerId,
          type: 'BOOKING',
          title: `Booking Cancelled (${lockedBooking.bookingCode})`,
          message: `Booking ${lockedBooking.bookingCode} was cancelled prior to payment.`,
          linkUrl: `/dashboard/bookings/${lockedBooking.id}`,
        },
        tx as unknown as typeof db
      );

      if (lockedBooking.driverId) {
        const [drv] = await tx
          .select({ userId: driverProfiles.userId })
          .from(driverProfiles)
          .where(eq(driverProfiles.id, lockedBooking.driverId))
          .limit(1);
        if (drv) {
          await createNotification(
            {
              userId: drv.userId,
              type: 'BOOKING',
              title: `Trip Cancelled (${lockedBooking.bookingCode})`,
              message: `Customer cancelled booking ${lockedBooking.bookingCode}. Your calendar slot is now open.`,
              linkUrl: `/dashboard/bookings/${lockedBooking.id}`,
            },
            tx as unknown as typeof db
          );
        }
      }

      if (lockedBooking.vehicleId) {
        const [veh] = await tx
          .select({ ownerUserId: vehicleOwners.userId })
          .from(vehicles)
          .innerJoin(vehicleOwners, eq(vehicles.ownerId, vehicleOwners.id))
          .where(eq(vehicles.id, lockedBooking.vehicleId))
          .limit(1);
        if (veh) {
          await createNotification(
            {
              userId: veh.ownerUserId,
              type: 'BOOKING',
              title: `Rental Cancelled (${lockedBooking.bookingCode})`,
              message: `Customer cancelled rental ${lockedBooking.bookingCode}. Vehicle slot has been released.`,
              linkUrl: `/dashboard/bookings/${lockedBooking.id}`,
            },
            tx as unknown as typeof db
          );
        }
      }

      return row;
    });

    res.json({ booking: updated });
  } catch (err) {
    if (err instanceof PaymentServiceError || err instanceof BookingServiceError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('Cancel booking error:', err);
    res.status(500).json({ error: 'Unable to cancel booking.' });
  }
});

app.post('/api/bookings/:id/dispute', requireAuth, async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 5) {
      return res.status(400).json({ error: 'Please describe the issue.' });
    }

    const [booking] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.id, id))
      .limit(1);

    if (!booking || booking.customerId !== req.authUser!.id) {
      return res.status(404).json({ error: 'Booking not found.' });
    }

    const [updated] = await db
      .update(bookings)
      .set({
        disputeStatus: 'OPEN',
        disputeReason: reason,
        updatedAt: new Date(),
      })
      .where(eq(bookings.id, booking.id))
      .returning();

    res.json({ booking: updated });
  } catch (err) {
    console.error('Open dispute error:', err);
    res.status(500).json({ error: 'Unable to submit dispute.' });
  }
});

app.post('/api/bookings/:id/review', requireAuth, async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    const rating = Math.min(5, Math.max(1, Number(req.body?.rating || 5)));
    const comment = String(req.body?.comment || '').trim();

    if (comment.length < 4) {
      return res.status(400).json({ error: 'Please enter a short review comment.' });
    }

    const [booking] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.id, id))
      .limit(1);

    if (!booking || booking.customerId !== req.authUser!.id) {
      return res.status(404).json({ error: 'Booking not found.' });
    }

    if (booking.status !== 'COMPLETED') {
      return res
        .status(400)
        .json({ error: 'You can review a booking once it is completed.' });
    }

    const existing = await db
      .select({ id: reviews.id })
      .from(reviews)
      .where(eq(reviews.bookingId, booking.id))
      .limit(1);

    if (existing.length > 0) {
      return res.status(409).json({ error: 'You have already reviewed this trip.' });
    }

    const created = await db.transaction(async (tx) => {
      const [reviewRow] = await tx
        .insert(reviews)
        .values({
          bookingId: booking.id,
          customerId: req.authUser!.id,
          driverId: booking.driverId,
          vehicleId: booking.vehicleId,
          rating,
          comment,
          isDemo: false,
        })
        .returning();

      if (booking.driverId) {
        const [agg] = await tx
          .select({ average: avg(reviews.rating) })
          .from(reviews)
          .where(eq(reviews.driverId, booking.driverId));
        if (agg?.average) {
          await tx
            .update(driverProfiles)
            .set({ ratingAvg: Number(agg.average).toFixed(2) })
            .where(eq(driverProfiles.id, booking.driverId));
        }
      }

      return reviewRow;
    });

    res.status(201).json({ review: created });
  } catch (err) {
    console.error('Review submission error:', err);
    res.status(500).json({ error: 'Unable to submit review.' });
  }
});

// ---------------- PAYSTACK PAYMENTS ----------------

app.post('/api/payments/initialize', requireAuth, async (req: AuthRequest, res) => {
  try {
    const bookingId = Number(req.body?.bookingId);
    const appUrl =
      process.env.APP_URL || `${req.protocol}://${req.get('host')}`;

    const result = await paymentLifecycle.initializePayment({
      bookingId,
      userId: req.authUser!.id,
      appUrl,
    });

    res.json(result);
  } catch (err) {
    if (err instanceof PaymentServiceError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('Payment init error:', err);
    res.status(500).json({ error: 'Unable to initialize payment.' });
  }
});

app.post('/api/payments/verify', requireAuth, async (req: AuthRequest, res) => {
  try {
    const reference = String(req.body?.reference || '').trim();
    const sandboxConfirm = Boolean(req.body?.sandboxConfirm);

    const finalized = await paymentLifecycle.verifyPayment({
      reference,
      sandboxConfirm,
      userId: req.authUser!.id,
      userRole: req.authUser!.role,
    });

    res.json(finalized);
  } catch (err) {
    if (err instanceof PaymentServiceError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('Payment verify error:', err);
    res.status(500).json({ error: 'Unable to verify payment.' });
  }
});

app.post('/api/payments/webhook/paystack', async (req, res) => {
  try {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    const outcome = await paymentLifecycle.handleWebhook({
      rawBody,
      signatureHeader: req.headers['x-paystack-signature'],
      parsedBody: req.body,
    });
    res.status(outcome.status).json(outcome.body);
  } catch (err) {
    if (err instanceof PaymentServiceError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('Paystack webhook error:', err);
    res.status(500).json({ error: 'Webhook processing error.' });
  }
});

app.get('/api/payments/my', requireAuth, async (req: AuthRequest, res) => {
  try {
    const rows = await db
      .select({
        id: payments.id,
        bookingId: payments.bookingId,
        reference: payments.reference,
        provider: payments.provider,
        amountNgn: payments.amountNgn,
        currency: payments.currency,
        status: payments.status,
        channel: payments.channel,
        paidAt: payments.paidAt,
        createdAt: payments.createdAt,
        bookingCode: bookings.bookingCode,
        serviceType: bookings.serviceType,
        pickupLocation: bookings.pickupLocation,
      })
      .from(payments)
      .innerJoin(bookings, eq(payments.bookingId, bookings.id))
      .where(eq(bookings.customerId, req.authUser!.id))
      .orderBy(desc(payments.createdAt));

    res.json({ payments: rows });
  } catch (err) {
    console.error('List my payments error:', err);
    res.status(500).json({ error: 'Unable to load payment history.' });
  }
});

// ---------------- DRIVER DASHBOARD ----------------

app.get(
  '/api/driver/me',
  requireAuth,
  requireRole('DRIVER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const [profile] = await db
        .select()
        .from(driverProfiles)
        .where(eq(driverProfiles.userId, req.authUser!.id))
        .limit(1);

      if (!profile) {
        return res.status(404).json({ error: 'Driver profile not found.' });
      }

      const docs = await db
        .select()
        .from(driverDocuments)
        .where(eq(driverDocuments.driverId, profile.id))
        .orderBy(desc(driverDocuments.createdAt));

      const bookingRows = await db
        .select({
          booking: bookings,
          vehicleMake: vehicles.make,
          vehicleModel: vehicles.model,
          vehicleYear: vehicles.year,
        })
        .from(bookings)
        .leftJoin(vehicles, eq(bookings.vehicleId, vehicles.id))
        .where(eq(bookings.driverId, profile.id))
        .orderBy(desc(bookings.createdAt));

      const driverBookings = bookingRows.map((r) => ({
        ...r.booking,
        customerEmail: '',
        customerPhone: ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'].includes(
          r.booking.status
        )
          ? r.booking.customerPhone
          : 'Shared on confirmation',
        vehicleName: r.vehicleMake
          ? `${r.vehicleYear} ${r.vehicleMake} ${r.vehicleModel}`
          : null,
      }));

      const bookingIds = driverBookings.map((b) => b.id);
      const paidPayments =
        bookingIds.length > 0
          ? await db
              .select({
                bookingId: payments.bookingId,
                reference: payments.reference,
                status: payments.status,
                paidAt: payments.paidAt,
              })
              .from(payments)
              .where(
                and(
                  inArray(payments.bookingId, bookingIds),
                  eq(payments.status, 'PAID')
                )
              )
          : [];

      const paidByBooking = new Map(paidPayments.map((p) => [p.bookingId, p]));

      const blocks = await db
        .select()
        .from(availabilityBlocks)
        .where(
          and(
            eq(availabilityBlocks.targetType, 'DRIVER'),
            eq(availabilityBlocks.targetId, profile.id)
          )
        )
        .orderBy(desc(availabilityBlocks.startDate));

      const computeDriverShare = (b: typeof bookings.$inferSelect) => {
        if (!b.vehicleId) return b.subtotalNgn;
        const unitRate =
          b.durationUnit === 'HOURLY'
            ? profile.hourlyRateNgn
            : b.durationUnit === 'WEEKLY'
              ? profile.weeklyRateNgn
              : b.durationUnit === 'MONTHLY'
                ? profile.monthlyRateNgn
                : profile.dailyRateNgn;
        return Math.min(b.subtotalNgn, unitRate * b.durationCount);
      };

      const earningsLedger = driverBookings
        .filter(
          (b) =>
            ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'].includes(b.status) &&
            paidByBooking.has(b.id)
        )
        .map((b) => {
          const pay = paidByBooking.get(b.id)!;
          const driverShareNgn = computeDriverShare(b);
          return {
            bookingId: b.id,
            bookingCode: b.bookingCode,
            serviceType: b.serviceType,
            status: b.status,
            reference: pay.reference,
            paidAt: pay.paidAt || b.createdAt,
            grossSubtotalNgn: b.subtotalNgn,
            platformFeeNgn: b.platformFeeNgn,
            driverShareNgn,
          };
        });

      const completedEarningsNgn = earningsLedger
        .filter((e) => e.status === 'COMPLETED')
        .reduce((sum, e) => sum + e.driverShareNgn, 0);

      const pendingEarningsNgn = earningsLedger
        .filter((e) => e.status === 'CONFIRMED' || e.status === 'IN_PROGRESS')
        .reduce((sum, e) => sum + e.driverShareNgn, 0);

      const completedJobsCount = driverBookings.filter(
        (b) => b.status === 'COMPLETED'
      ).length;

      res.json({
        profile: {
          ...profile,
          phone: req.authUser!.phone,
        },
        documents: docs.map(sanitizeDriverDocumentRecord),
        bookings: driverBookings,
        availabilityBlocks: blocks,
        earningsNgn: completedEarningsNgn,
        completedEarningsNgn,
        pendingEarningsNgn,
        completedJobsCount,
        earningsLedger,
      });
    } catch (err) {
      console.error('Driver dashboard error:', err);
      res.status(500).json({ error: 'Unable to load driver dashboard.' });
    }
  }
);

app.patch(
  '/api/driver/profile',
  requireAuth,
  requireRole('DRIVER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const [profile] = await db
        .select()
        .from(driverProfiles)
        .where(eq(driverProfiles.userId, req.authUser!.id))
        .limit(1);

      if (!profile) {
        return res.status(404).json({ error: 'Driver profile not found.' });
      }

      const {
        fullName,
        phone,
        photoUrl,
        yearsExperience,
        bio,
        location,
        serviceAreas,
        categories,
        languages,
        hourlyRateNgn,
        dailyRateNgn,
        weeklyRateNgn,
        monthlyRateNgn,
        availabilityStatus,
      } = req.body ?? {};

      let nextPhotoUrl = profile.photoUrl;
      if (photoUrl !== undefined && photoUrl !== null && photoUrl !== '') {
        if (!isSafeImageInput(photoUrl)) {
          return res.status(400).json({
            error: 'Profile photo must be a valid HTTPS URL, preset asset, or PNG/JPEG/WEBP upload under 650KB.',
          });
        }
        nextPhotoUrl = photoUrl.trim();
      }

      const nextName =
        typeof fullName === 'string' && fullName.trim().length >= 2
          ? fullName.trim()
          : profile.fullName;

      const updated = await db.transaction(async (tx) => {
        const [driverRow] = await tx
          .update(driverProfiles)
          .set({
            fullName: nextName,
            photoUrl: nextPhotoUrl,
            yearsExperience:
              Number(yearsExperience) >= 1 && Number(yearsExperience) <= 50
                ? Math.floor(Number(yearsExperience))
                : profile.yearsExperience,
            bio: typeof bio === 'string' && bio.trim() ? bio.trim() : profile.bio,
            location:
              typeof location === 'string' && location.trim()
                ? location.trim()
                : profile.location,
            serviceAreas: Array.isArray(serviceAreas)
              ? serviceAreas.map((s) => String(s).trim()).filter(Boolean)
              : profile.serviceAreas,
            categories: Array.isArray(categories)
              ? categories.map((s) => String(s).trim()).filter(Boolean)
              : profile.categories,
            languages: Array.isArray(languages)
              ? languages.map((s) => String(s).trim()).filter(Boolean)
              : profile.languages,
            hourlyRateNgn:
              Number(hourlyRateNgn) >= 1000
                ? Math.round(Number(hourlyRateNgn))
                : profile.hourlyRateNgn,
            dailyRateNgn:
              Number(dailyRateNgn) >= 5000
                ? Math.round(Number(dailyRateNgn))
                : profile.dailyRateNgn,
            weeklyRateNgn:
              Number(weeklyRateNgn) >= 20000
                ? Math.round(Number(weeklyRateNgn))
                : profile.weeklyRateNgn,
            monthlyRateNgn:
              Number(monthlyRateNgn) >= 80000
                ? Math.round(Number(monthlyRateNgn))
                : profile.monthlyRateNgn,
            availabilityStatus: ['AVAILABLE', 'BUSY', 'OFFLINE'].includes(
              availabilityStatus
            )
              ? availabilityStatus
              : profile.availabilityStatus,
          })
          .where(eq(driverProfiles.id, profile.id))
          .returning();

        await tx
          .update(users)
          .set({
            fullName: nextName,
            phone:
              typeof phone === 'string' ? phone.trim() : req.authUser!.phone,
          })
          .where(eq(users.id, req.authUser!.id));

        return driverRow;
      });

      res.json({ profile: updated });
    } catch (err) {
      console.error('Update driver profile error:', err);
      res.status(500).json({ error: 'Unable to update driver profile.' });
    }
  }
);

app.post(
  '/api/driver/documents',
  requireAuth,
  requireRole('DRIVER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const [profile] = await db
        .select()
        .from(driverProfiles)
        .where(eq(driverProfiles.userId, req.authUser!.id))
        .limit(1);

      if (!profile) {
        return res.status(404).json({ error: 'Driver profile not found.' });
      }

      const { docType, documentNumber, fileUrl } = req.body ?? {};
      const allowedTypes = [
        'DRIVERS_LICENSE',
        'LASDRI_CERT',
        'NIN_ID',
        'BACKGROUND_CHECK',
      ];
      if (
        !allowedTypes.includes(String(docType)) ||
        !documentNumber ||
        String(documentNumber).trim().length < 4
      ) {
        return res
          .status(400)
          .json({ error: 'Valid document type and document number are required.' });
      }

      let safeFileUrl: string | null = null;
      if (fileUrl !== undefined && fileUrl !== null && fileUrl !== '') {
        safeFileUrl = normalizeStoredDocumentDataUrl(fileUrl);
        if (!safeFileUrl) {
          return res.status(400).json({
            error:
              'Document scan must be a verified PNG, JPEG, WEBP, or PDF upload under 650KB.',
          });
        }
      }

      const [doc] = await db
        .insert(driverDocuments)
        .values({
          driverId: profile.id,
          docType: String(docType),
          documentNumber: String(documentNumber).trim(),
          fileUrl: safeFileUrl,
          status: 'PENDING',
        })
        .returning();

      res.status(201).json({ document: sanitizeDriverDocumentRecord(doc) });
    } catch (err) {
      console.error('Upload driver doc error:', err);
      res.status(500).json({ error: 'Unable to submit verification document.' });
    }
  }
);

app.get(
  '/api/driver-documents/:id/file',
  requireAuth,
  async (req: AuthRequest, res) => {
    try {
      const docId = Number(req.params.id);
      if (!Number.isInteger(docId) || docId <= 0) {
        return res.status(400).json({ error: 'Invalid document ID.' });
      }

      const [row] = await db
        .select({
          doc: driverDocuments,
          ownerUserId: driverProfiles.userId,
        })
        .from(driverDocuments)
        .innerJoin(driverProfiles, eq(driverDocuments.driverId, driverProfiles.id))
        .where(eq(driverDocuments.id, docId))
        .limit(1);

      if (!row) {
        return res.status(404).json({ error: 'Document not found.' });
      }

      if (
        !canAccessDriverDocument({
          requesterRole: req.authUser!.role,
          requesterUserId: req.authUser!.id,
          ownerDriverUserId: row.ownerUserId,
        })
      ) {
        return res
          .status(403)
          .json({ error: 'You do not have permission to access this document.' });
      }

      const parsed = parseAndValidateDocumentDataUrl(row.doc.fileUrl);
      if (!parsed) {
        return res.status(404).json({ error: 'Document scan file not available.' });
      }

      res.setHeader('Content-Type', parsed.mimeType);
      res.setHeader(
        'Content-Disposition',
        `inline; filename="prodrivers-doc-${row.doc.id}.${parsed.extension}"`
      );
      res.setHeader(
        'Cache-Control',
        'no-store, no-cache, must-revalidate, private'
      );
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; sandbox"
      );
      return res.send(parsed.buffer);
    } catch (err) {
      console.error('Get driver document file error:', err);
      return res.status(500).json({ error: 'Unable to load document file.' });
    }
  }
);

app.post(
  '/api/driver/availability',
  requireAuth,
  requireRole('DRIVER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const { startDate, endDate, reason = 'Personal Unavailable' } = req.body ?? {};
      const block = await createAvailabilityBlockTransactional({
        targetType: 'DRIVER',
        actorUserId: req.authUser!.id,
        startDateInput: startDate,
        endDateInput: endDate,
        reason,
      });

      res.status(201).json({ block });
    } catch (err) {
      const bookingErr =
        err instanceof BookingServiceError ? err : mapPostgresBookingError(err);
      if (bookingErr) {
        return res
          .status(bookingErr.statusCode)
          .json({ error: bookingErr.message, code: bookingErr.code });
      }
      console.error('Driver availability block error:', err);
      res.status(500).json({ error: 'Unable to save availability block.' });
    }
  }
);

app.delete(
  '/api/driver/availability/:id',
  requireAuth,
  requireRole('DRIVER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const blockId = Number(req.params.id);
      const [profile] = await db
        .select()
        .from(driverProfiles)
        .where(eq(driverProfiles.userId, req.authUser!.id))
        .limit(1);

      if (!profile) {
        return res.status(404).json({ error: 'Driver profile not found.' });
      }

      const [deleted] = await db
        .delete(availabilityBlocks)
        .where(
          and(
            eq(availabilityBlocks.id, blockId),
            eq(availabilityBlocks.targetType, 'DRIVER'),
            eq(availabilityBlocks.targetId, profile.id)
          )
        )
        .returning();

      if (!deleted) {
        return res.status(404).json({ error: 'Availability block not found.' });
      }

      res.json({ deleted: true });
    } catch (err) {
      console.error('Delete driver availability block error:', err);
      res.status(500).json({ error: 'Unable to remove availability block.' });
    }
  }
);

app.post(
  '/api/driver/bookings/:id/decision',
  requireAuth,
  requireRole('DRIVER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const bookingId = Number(req.params.id);
      if (!Number.isInteger(bookingId) || bookingId <= 0) {
        return res.status(400).json({ error: 'Invalid booking ID.' });
      }
      const decision = String(req.body?.decision || '').toUpperCase();
      if (!['ACCEPTED', 'REJECTED'].includes(decision)) {
        return res.status(400).json({ error: 'Decision must be ACCEPTED or REJECTED.' });
      }

      const [profile] = await db
        .select()
        .from(driverProfiles)
        .where(eq(driverProfiles.userId, req.authUser!.id))
        .limit(1);

      if (!profile) {
        return res.status(404).json({ error: 'Driver profile not found.' });
      }

      if (decision === 'ACCEPTED' && profile.verificationStatus !== 'VERIFIED') {
        return res.status(403).json({
          error: 'Only verified drivers can accept confirmed bookings.',
        });
      }

      const [initialBooking] = await db
        .select()
        .from(bookings)
        .where(eq(bookings.id, bookingId))
        .limit(1);

      if (!initialBooking || initialBooking.driverId !== profile.id) {
        return res.status(404).json({ error: 'Booking not found.' });
      }

      if (!['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(initialBooking.status)) {
        return res.status(400).json({
          error: `Cannot update assignment for a ${initialBooking.status.toLowerCase()} booking.`,
        });
      }

      if (initialBooking.driverDecision !== 'PENDING') {
        return res.status(409).json({
          error: `Assignment has already been ${initialBooking.driverDecision?.toLowerCase()}.`,
        });
      }

      if (decision === 'REJECTED') {
        const refundResult = await paymentLifecycle.refundPaidBooking({
          bookingId: initialBooking.id,
          actorUserId: req.authUser!.id,
          reason: `Driver ${profile.fullName} rejected booking assignment`,
          overrides: { driverDecision: 'REJECTED' },
        });
        if (refundResult.refunded) {
          return res.json({ booking: refundResult.booking });
        }
      }

      const updated = await db.transaction(async (tx) => {
        const [lockedProfile] = await tx
          .select()
          .from(driverProfiles)
          .where(eq(driverProfiles.id, profile.id))
          .for('update')
          .limit(1);

        if (!lockedProfile) {
          throw new BookingServiceError(404, 'DRIVER_NOT_FOUND', 'Driver profile not found.');
        }

        if (decision === 'ACCEPTED' && lockedProfile.verificationStatus !== 'VERIFIED') {
          throw new BookingServiceError(
            403,
            'DRIVER_NOT_VERIFIED',
            'Only verified drivers can accept confirmed bookings.'
          );
        }

        const [booking] = await tx
          .select()
          .from(bookings)
          .where(eq(bookings.id, bookingId))
          .for('update')
          .limit(1);

        if (!booking || booking.driverId !== lockedProfile.id) {
          throw new BookingServiceError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
        }

        if (!['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(booking.status)) {
          throw new BookingValidationError(
            `Cannot update assignment for a ${booking.status.toLowerCase()} booking.`,
            'INVALID_STATUS_TRANSITION'
          );
        }

        if (booking.driverDecision !== 'PENDING') {
          throw new BookingConflictError(
            `Assignment has already been ${booking.driverDecision?.toLowerCase()}.`,
            'DECISION_ALREADY_RECORDED'
          );
        }

        if (decision === 'ACCEPTED') {
          const conflict = await checkAvailabilityConflicts(
            {
              driverId: lockedProfile.id,
              startDate: booking.startDate,
              endDate: booking.endDate,
              excludeBookingId: booking.id,
              lockRows: true,
            },
            tx as unknown as typeof db
          );
          if (conflict) {
            throw new BookingConflictError(conflict, 'DRIVER_UNAVAILABLE');
          }
        } else {
          const [paidCheck] = await tx
            .select({ id: payments.id })
            .from(payments)
            .where(
              and(
                eq(payments.bookingId, booking.id),
                inArray(payments.status, ['PAID', 'REFUND_PENDING'])
              )
            )
            .for('update')
            .limit(1);
          if (paidCheck) {
            throw new BookingConflictError(
              'Payment was finalized concurrently. Please retry declining so the customer refund can be processed.',
              'PAYMENT_CONCURRENCY_CONFLICT'
            );
          }
          assertValidBookingTransition(booking.status, 'CANCELLED');
        }

        const nextStatus = decision === 'REJECTED' ? 'CANCELLED' : booking.status;

        const [row] = await tx
          .update(bookings)
          .set({
            driverDecision: decision,
            status: nextStatus,
            updatedAt: new Date(),
          })
          .where(eq(bookings.id, booking.id))
          .returning();

        await tx.insert(bookingStatusLogs).values({
          bookingId: booking.id,
          fromStatus: booking.status,
          toStatus: nextStatus,
          changedByUserId: req.authUser!.id,
          note: `Driver ${decision.toLowerCase()} booking request.`,
        });

        await createNotification(
          {
            userId: booking.customerId,
            type: 'BOOKING',
            title:
              decision === 'ACCEPTED'
                ? `Driver Accepted (${booking.bookingCode})`
                : `Driver Declined (${booking.bookingCode})`,
            message:
              decision === 'ACCEPTED'
                ? `${lockedProfile.fullName} accepted your assignment for ${booking.bookingCode}.`
                : `${lockedProfile.fullName} declined assignment ${booking.bookingCode}. Booking has been cancelled.`,
            linkUrl: `/dashboard/bookings/${booking.id}`,
          },
          tx as unknown as typeof db
        );

        return row;
      });

      res.json({ booking: updated });
    } catch (err) {
      if (err instanceof PaymentServiceError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      const bookingErr =
        err instanceof BookingServiceError ? err : mapPostgresBookingError(err);
      if (bookingErr) {
        return res
          .status(bookingErr.statusCode)
          .json({ error: bookingErr.message, code: bookingErr.code });
      }
      console.error('Driver decision error:', err);
      res.status(500).json({ error: 'Unable to update booking decision.' });
    }
  }
);

app.post(
  '/api/driver/bookings/:id/status',
  requireAuth,
  requireRole('DRIVER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const bookingId = Number(req.params.id);
      if (!Number.isInteger(bookingId) || bookingId <= 0) {
        return res.status(400).json({ error: 'Invalid booking ID.' });
      }
      const nextStatus = String(req.body?.status || '').toUpperCase();
      if (!['IN_PROGRESS', 'COMPLETED'].includes(nextStatus)) {
        return res
          .status(400)
          .json({ error: 'Driver can transition trips to IN_PROGRESS or COMPLETED.' });
      }

      const [updated] = await db.transaction(async (tx) => {
        const [profile] = await tx
          .select()
          .from(driverProfiles)
          .where(eq(driverProfiles.userId, req.authUser!.id))
          .for('update')
          .limit(1);

        if (!profile) {
          throw new BookingServiceError(
            404,
            'DRIVER_NOT_FOUND',
            'Driver profile not found.'
          );
        }

        const [booking] = await tx
          .select()
          .from(bookings)
          .where(eq(bookings.id, bookingId))
          .for('update')
          .limit(1);

        if (!booking || booking.driverId !== profile.id) {
          throw new BookingServiceError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
        }

        const validatedStatus = assertDriverCanUpdateTripStatus(booking, nextStatus);

        const rows = await tx
          .update(bookings)
          .set({ status: validatedStatus, updatedAt: new Date() })
          .where(eq(bookings.id, booking.id))
          .returning();

        await tx.insert(bookingStatusLogs).values({
          bookingId: booking.id,
          fromStatus: booking.status,
          toStatus: validatedStatus,
          changedByUserId: req.authUser!.id,
          note: `Trip marked ${validatedStatus} by driver.`,
        });

        if (validatedStatus === 'COMPLETED') {
          await tx
            .update(driverProfiles)
            .set({ totalTrips: sql`${driverProfiles.totalTrips} + 1` })
            .where(eq(driverProfiles.id, profile.id));
        }

        await createNotification(
          {
            userId: booking.customerId,
            type: 'BOOKING',
            title:
              nextStatus === 'IN_PROGRESS'
                ? `Trip Started (${booking.bookingCode})`
                : `Trip Completed (${booking.bookingCode})`,
            message:
              nextStatus === 'IN_PROGRESS'
                ? `${profile.fullName} marked booking ${booking.bookingCode} as in progress.`
                : `Your trip ${booking.bookingCode} with ${profile.fullName} is complete. You can now leave a review.`,
            linkUrl: `/dashboard/bookings/${booking.id}`,
          },
          tx as unknown as typeof db
        );

        return rows;
      });

      res.json({ booking: updated });
    } catch (err) {
      const bookingErr =
        err instanceof BookingServiceError ? err : mapPostgresBookingError(err);
      if (bookingErr) {
        return res
          .status(bookingErr.statusCode)
          .json({ error: bookingErr.message, code: bookingErr.code });
      }
      console.error('Driver trip status error:', err);
      res.status(500).json({ error: 'Unable to update trip status.' });
    }
  }
);

// ---------------- VEHICLE OWNER DASHBOARD ----------------

app.get(
  '/api/owner/me',
  requireAuth,
  requireRole('VEHICLE_OWNER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const [owner] = await db
        .select()
        .from(vehicleOwners)
        .where(eq(vehicleOwners.userId, req.authUser!.id))
        .limit(1);

      if (!owner) {
        return res.status(404).json({ error: 'Vehicle owner profile not found.' });
      }

      const ownerVehicles = await db
        .select()
        .from(vehicles)
        .where(eq(vehicles.ownerId, owner.id))
        .orderBy(desc(vehicles.createdAt));

      const vehicleIds = ownerVehicles.map((v) => v.id);

      const galleryRows =
        vehicleIds.length > 0
          ? await db
              .select()
              .from(vehicleImages)
              .where(inArray(vehicleImages.vehicleId, vehicleIds))
              .orderBy(vehicleImages.sortOrder)
          : [];

      const imagesByVehicle = new Map<number, typeof galleryRows>();
      for (const img of galleryRows) {
        const list = imagesByVehicle.get(img.vehicleId) || [];
        list.push(img);
        imagesByVehicle.set(img.vehicleId, list);
      }

      const enrichedVehicles = ownerVehicles.map((v) => ({
        ...v,
        images: imagesByVehicle.get(v.id) || [],
      }));

      const bookingRows =
        vehicleIds.length > 0
          ? await db
              .select({
                booking: bookings,
                driverName: driverProfiles.fullName,
              })
              .from(bookings)
              .leftJoin(driverProfiles, eq(bookings.driverId, driverProfiles.id))
              .where(inArray(bookings.vehicleId, vehicleIds))
              .orderBy(desc(bookings.createdAt))
          : [];

      const vehicleMap = new Map(ownerVehicles.map((v) => [v.id, v]));
      const ownerBookings = bookingRows.map((r) => {
        const v = r.booking.vehicleId ? vehicleMap.get(r.booking.vehicleId) : null;
        return {
          ...r.booking,
          customerEmail: '',
          customerPhone: ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'].includes(
            r.booking.status
          )
            ? r.booking.customerPhone
            : 'Shared on confirmation',
          driverName: r.driverName,
          vehicleName: v ? `${v.year} ${v.make} ${v.model}` : null,
        };
      });

      const bookingIds = ownerBookings.map((b) => b.id);
      const paidPayments =
        bookingIds.length > 0
          ? await db
              .select({
                bookingId: payments.bookingId,
                reference: payments.reference,
                status: payments.status,
                paidAt: payments.paidAt,
              })
              .from(payments)
              .where(
                and(
                  inArray(payments.bookingId, bookingIds),
                  eq(payments.status, 'PAID')
                )
              )
          : [];
      const paidByBooking = new Map(paidPayments.map((p) => [p.bookingId, p]));

      const computeOwnerShare = (b: typeof bookings.$inferSelect) => {
        if (!b.driverId) return b.subtotalNgn;
        const v = b.vehicleId ? vehicleMap.get(b.vehicleId) : null;
        if (!v) return b.subtotalNgn;
        const unitRate =
          b.durationUnit === 'WEEKLY'
            ? v.weeklyRateNgn
            : b.durationUnit === 'MONTHLY'
              ? v.monthlyRateNgn
              : v.dailyRateNgn;
        return Math.min(b.subtotalNgn, unitRate * b.durationCount);
      };

      const earningsLedger = ownerBookings
        .filter(
          (b) =>
            ['CONFIRMED', 'IN_PROGRESS', 'COMPLETED'].includes(b.status) &&
            paidByBooking.has(b.id)
        )
        .map((b) => {
          const pay = paidByBooking.get(b.id)!;
          const ownerShareNgn = computeOwnerShare(b);
          return {
            bookingId: b.id,
            bookingCode: b.bookingCode,
            vehicleName: b.vehicleName,
            serviceType: b.serviceType,
            status: b.status,
            reference: pay.reference,
            paidAt: pay.paidAt || b.createdAt,
            grossSubtotalNgn: b.subtotalNgn,
            platformFeeNgn: b.platformFeeNgn,
            ownerShareNgn,
          };
        });

      const completedEarningsNgn = earningsLedger
        .filter((e) => e.status === 'COMPLETED')
        .reduce((sum, e) => sum + e.ownerShareNgn, 0);

      const pendingEarningsNgn = earningsLedger
        .filter((e) => e.status === 'CONFIRMED' || e.status === 'IN_PROGRESS')
        .reduce((sum, e) => sum + e.ownerShareNgn, 0);

      const completedRentalsCount = ownerBookings.filter(
        (b) => b.status === 'COMPLETED'
      ).length;

      res.json({
        owner,
        vehicles: enrichedVehicles,
        bookings: ownerBookings,
        earningsNgn: completedEarningsNgn,
        completedEarningsNgn,
        pendingEarningsNgn,
        completedRentalsCount,
        earningsLedger,
      });
    } catch (err) {
      console.error('Owner dashboard error:', err);
      res.status(500).json({ error: 'Unable to load owner dashboard.' });
    }
  }
);

app.patch(
  '/api/owner/profile',
  requireAuth,
  requireRole('VEHICLE_OWNER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const [owner] = await db
        .select()
        .from(vehicleOwners)
        .where(eq(vehicleOwners.userId, req.authUser!.id))
        .limit(1);

      if (!owner) {
        return res.status(404).json({ error: 'Vehicle owner profile not found.' });
      }

      const { companyName, location, contactPhone } = req.body ?? {};

      const [updated] = await db
        .update(vehicleOwners)
        .set({
          companyName:
            typeof companyName === 'string' && companyName.trim().length >= 2
              ? companyName.trim()
              : owner.companyName,
          location:
            typeof location === 'string' && location.trim()
              ? location.trim()
              : owner.location,
          contactPhone:
            typeof contactPhone === 'string' && contactPhone.trim().length >= 6
              ? contactPhone.trim()
              : owner.contactPhone,
        })
        .where(eq(vehicleOwners.id, owner.id))
        .returning();

      res.json({ owner: updated });
    } catch (err) {
      console.error('Update owner profile error:', err);
      res.status(500).json({ error: 'Unable to update fleet owner profile.' });
    }
  }
);

app.post(
  '/api/owner/vehicles',
  requireAuth,
  requireRole('VEHICLE_OWNER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const [owner] = await db
        .select()
        .from(vehicleOwners)
        .where(eq(vehicleOwners.userId, req.authUser!.id))
        .limit(1);

      if (!owner) {
        return res.status(404).json({ error: 'Vehicle owner profile not found.' });
      }

      const {
        make,
        model,
        year,
        category = 'SEDAN',
        transmission = 'AUTOMATIC',
        fuelType = 'Petrol',
        seats = 5,
        location,
        plateNumber,
        description,
        features,
        dailyRateNgn,
        weeklyRateNgn,
        monthlyRateNgn,
        allowsSelfDrive = true,
        allowsChauffeur = true,
        primaryImageUrl = '/src/assets/images/vehicle_exec_sedan_1795309126661.jpg',
      } = req.body ?? {};

      if (!make || !model || !location || !plateNumber || !dailyRateNgn) {
        return res
          .status(400)
          .json({ error: 'Make, model, location, plate number, and daily rate are required.' });
      }

      const safeImageUrl = isSafeImageInput(primaryImageUrl)
        ? primaryImageUrl.trim()
        : '/src/assets/images/vehicle_exec_sedan_1795309126661.jpg';

      const parsedFeatures = Array.isArray(features) && features.length > 0
        ? features.map((f) => String(f).trim()).filter(Boolean)
        : ['Full AC', 'Comprehensive Insurance'];

      const [vehicle] = await db.transaction(async (tx) => {
        const [v] = await tx
          .insert(vehicles)
          .values({
            ownerId: owner.id,
            make: String(make).trim(),
            model: String(model).trim(),
            year: Math.max(1995, Math.min(2028, Number(year) || 2023)),
            category: String(category).toUpperCase(),
            transmission: String(transmission).toUpperCase(),
            fuelType: String(fuelType),
            seats: Math.max(2, Number(seats) || 5),
            location: String(location).trim(),
            plateNumber: String(plateNumber).trim().toUpperCase(),
            description:
              String(description || '').trim() ||
              `${year || 2023} ${make} ${model} available in ${location}.`,
            features: parsedFeatures,
            requirements: ['Valid ID required at pickup'],
            dailyRateNgn: Math.max(5000, Number(dailyRateNgn)),
            weeklyRateNgn: Math.max(
              25000,
              Number(weeklyRateNgn) || Number(dailyRateNgn) * 6
            ),
            monthlyRateNgn: Math.max(
              100000,
              Number(monthlyRateNgn) || Number(dailyRateNgn) * 22
            ),
            allowsSelfDrive: Boolean(allowsSelfDrive),
            allowsChauffeur: Boolean(allowsChauffeur),
            approvalStatus: 'PENDING',
            availabilityStatus: 'AVAILABLE',
            primaryImageUrl: safeImageUrl,
          })
          .returning();

        await tx.insert(vehicleImages).values({
          vehicleId: v.id,
          imageUrl: safeImageUrl,
          caption: `${v.year} ${v.make} ${v.model}`,
          sortOrder: 0,
        });

        return [v];
      });

      res.status(201).json({ vehicle });
    } catch (err) {
      console.error('Register vehicle error:', err);
      res.status(500).json({ error: 'Unable to register vehicle.' });
    }
  }
);

app.patch(
  '/api/owner/vehicles/:id',
  requireAuth,
  requireRole('VEHICLE_OWNER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const vehicleId = Number(req.params.id);
      const [owner] = await db
        .select()
        .from(vehicleOwners)
        .where(eq(vehicleOwners.userId, req.authUser!.id))
        .limit(1);

      const [vehicle] = await db
        .select()
        .from(vehicles)
        .where(eq(vehicles.id, vehicleId))
        .limit(1);

      if (
        !vehicle ||
        (!owner && req.authUser!.role !== 'ADMIN') ||
        (owner && vehicle.ownerId !== owner.id && req.authUser!.role !== 'ADMIN')
      ) {
        return res.status(404).json({ error: 'Vehicle not found.' });
      }

      const {
        make,
        model,
        year,
        category,
        transmission,
        fuelType,
        seats,
        location,
        plateNumber,
        description,
        features,
        dailyRateNgn,
        weeklyRateNgn,
        monthlyRateNgn,
        allowsSelfDrive,
        allowsChauffeur,
        availabilityStatus,
        primaryImageUrl,
      } = req.body ?? {};

      let nextPrimaryImage = vehicle.primaryImageUrl;
      if (primaryImageUrl !== undefined && primaryImageUrl !== null && primaryImageUrl !== '') {
        if (!isSafeImageInput(primaryImageUrl)) {
          return res.status(400).json({
            error: 'Vehicle photo must be a valid HTTPS URL, preset asset, or PNG/JPEG/WEBP upload.',
          });
        }
        nextPrimaryImage = primaryImageUrl.trim();
      }

      const [updated] = await db
        .update(vehicles)
        .set({
          make: typeof make === 'string' && make.trim() ? make.trim() : vehicle.make,
          model: typeof model === 'string' && model.trim() ? model.trim() : vehicle.model,
          year:
            Number(year) >= 1995 && Number(year) <= 2028
              ? Math.floor(Number(year))
              : vehicle.year,
          category:
            typeof category === 'string' && category.trim()
              ? category.toUpperCase()
              : vehicle.category,
          transmission:
            typeof transmission === 'string' && ['AUTOMATIC', 'MANUAL'].includes(transmission.toUpperCase())
              ? transmission.toUpperCase()
              : vehicle.transmission,
          fuelType:
            typeof fuelType === 'string' && fuelType.trim()
              ? fuelType.trim()
              : vehicle.fuelType,
          seats:
            Number(seats) >= 2 && Number(seats) <= 50
              ? Math.floor(Number(seats))
              : vehicle.seats,
          location:
            typeof location === 'string' && location.trim()
              ? location.trim()
              : vehicle.location,
          plateNumber:
            typeof plateNumber === 'string' && plateNumber.trim()
              ? plateNumber.trim().toUpperCase()
              : vehicle.plateNumber,
          description:
            typeof description === 'string' && description.trim()
              ? description.trim()
              : vehicle.description,
          features: Array.isArray(features)
            ? features.map((f) => String(f).trim()).filter(Boolean)
            : vehicle.features,
          dailyRateNgn:
            Number(dailyRateNgn) >= 5000
              ? Math.round(Number(dailyRateNgn))
              : vehicle.dailyRateNgn,
          weeklyRateNgn:
            Number(weeklyRateNgn) >= 10000
              ? Math.round(Number(weeklyRateNgn))
              : vehicle.weeklyRateNgn,
          monthlyRateNgn:
            Number(monthlyRateNgn) >= 50000
              ? Math.round(Number(monthlyRateNgn))
              : vehicle.monthlyRateNgn,
          allowsSelfDrive:
            typeof allowsSelfDrive === 'boolean'
              ? allowsSelfDrive
              : vehicle.allowsSelfDrive,
          allowsChauffeur:
            typeof allowsChauffeur === 'boolean'
              ? allowsChauffeur
              : vehicle.allowsChauffeur,
          availabilityStatus: ['AVAILABLE', 'RENTED', 'MAINTENANCE'].includes(
            availabilityStatus
          )
            ? availabilityStatus
            : vehicle.availabilityStatus,
          primaryImageUrl: nextPrimaryImage,
        })
        .where(eq(vehicles.id, vehicle.id))
        .returning();

      res.json({ vehicle: updated });
    } catch (err) {
      console.error('Update vehicle error:', err);
      res.status(500).json({ error: 'Unable to update vehicle.' });
    }
  }
);

app.post(
  '/api/owner/vehicles/:id/images',
  requireAuth,
  requireRole('VEHICLE_OWNER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const vehicleId = Number(req.params.id);
      const { imageUrl, caption, setAsPrimary } = req.body ?? {};
      if (!isSafeImageInput(imageUrl)) {
        return res.status(400).json({
          error: 'Image must be an HTTPS URL, preset asset, or PNG/JPEG/WEBP image under 650KB.',
        });
      }

      const [owner] = await db
        .select()
        .from(vehicleOwners)
        .where(eq(vehicleOwners.userId, req.authUser!.id))
        .limit(1);

      const [vehicle] = await db
        .select()
        .from(vehicles)
        .where(eq(vehicles.id, vehicleId))
        .limit(1);

      if (
        !vehicle ||
        (!owner && req.authUser!.role !== 'ADMIN') ||
        (owner && vehicle.ownerId !== owner.id && req.authUser!.role !== 'ADMIN')
      ) {
        return res.status(404).json({ error: 'Vehicle not found.' });
      }

      const cleanUrl = imageUrl.trim();
      const [createdImage] = await db.transaction(async (tx) => {
        const rows = await tx
          .insert(vehicleImages)
          .values({
            vehicleId: vehicle.id,
            imageUrl: cleanUrl,
            caption: caption ? String(caption).trim() : null,
            sortOrder: 1,
          })
          .returning();

        if (setAsPrimary) {
          await tx
            .update(vehicles)
            .set({ primaryImageUrl: cleanUrl })
            .where(eq(vehicles.id, vehicle.id));
        }

        return rows;
      });

      res.status(201).json({ image: createdImage });
    } catch (err) {
      console.error('Add vehicle image error:', err);
      res.status(500).json({ error: 'Unable to add vehicle photo.' });
    }
  }
);

app.delete(
  '/api/owner/vehicles/:id/images/:imageId',
  requireAuth,
  requireRole('VEHICLE_OWNER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const vehicleId = Number(req.params.id);
      const imageId = Number(req.params.imageId);
      const [owner] = await db
        .select()
        .from(vehicleOwners)
        .where(eq(vehicleOwners.userId, req.authUser!.id))
        .limit(1);

      const [vehicle] = await db
        .select()
        .from(vehicles)
        .where(eq(vehicles.id, vehicleId))
        .limit(1);

      if (
        !vehicle ||
        (!owner && req.authUser!.role !== 'ADMIN') ||
        (owner && vehicle.ownerId !== owner.id && req.authUser!.role !== 'ADMIN')
      ) {
        return res.status(404).json({ error: 'Vehicle not found.' });
      }

      await db
        .delete(vehicleImages)
        .where(
          and(
            eq(vehicleImages.id, imageId),
            eq(vehicleImages.vehicleId, vehicle.id)
          )
        );

      res.json({ deleted: true });
    } catch (err) {
      console.error('Delete vehicle image error:', err);
      res.status(500).json({ error: 'Unable to remove vehicle photo.' });
    }
  }
);

app.delete(
  '/api/owner/vehicles/:id',
  requireAuth,
  requireRole('VEHICLE_OWNER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const vehicleId = Number(req.params.id);
      const [owner] = await db
        .select()
        .from(vehicleOwners)
        .where(eq(vehicleOwners.userId, req.authUser!.id))
        .limit(1);

      const [vehicle] = await db
        .select()
        .from(vehicles)
        .where(eq(vehicles.id, vehicleId))
        .limit(1);

      if (
        !vehicle ||
        (!owner && req.authUser!.role !== 'ADMIN') ||
        (owner && vehicle.ownerId !== owner.id && req.authUser!.role !== 'ADMIN')
      ) {
        return res.status(404).json({ error: 'Vehicle not found.' });
      }

      const activeBookings = await db
        .select({ id: bookings.id })
        .from(bookings)
        .where(
          and(
            eq(bookings.vehicleId, vehicle.id),
            inArray(bookings.status, [
              'PENDING',
              'AWAITING_PAYMENT',
              'CONFIRMED',
              'IN_PROGRESS',
            ])
          )
        )
        .limit(1);

      if (activeBookings.length > 0) {
        return res.status(409).json({
          error: 'Cannot remove a vehicle with active or upcoming bookings. Set status to Maintenance instead.',
        });
      }

      await db.delete(vehicles).where(eq(vehicles.id, vehicle.id));
      res.json({ deleted: true });
    } catch (err) {
      console.error('Delete vehicle error:', err);
      res.status(500).json({ error: 'Unable to remove vehicle.' });
    }
  }
);

app.post(
  '/api/owner/availability',
  requireAuth,
  requireRole('VEHICLE_OWNER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const { vehicleId, startDate, endDate, reason = 'Scheduled Maintenance' } =
        req.body ?? {};
      const block = await createAvailabilityBlockTransactional({
        targetType: 'VEHICLE',
        actorUserId: req.authUser!.id,
        vehicleId: Number(vehicleId),
        startDateInput: startDate,
        endDateInput: endDate,
        reason,
      });

      res.status(201).json({ block });
    } catch (err) {
      const bookingErr =
        err instanceof BookingServiceError ? err : mapPostgresBookingError(err);
      if (bookingErr) {
        return res
          .status(bookingErr.statusCode)
          .json({ error: bookingErr.message, code: bookingErr.code });
      }
      console.error('Owner availability block error:', err);
      res.status(500).json({ error: 'Unable to save availability block.' });
    }
  }
);

app.post(
  '/api/owner/bookings/:id/decision',
  requireAuth,
  requireRole('VEHICLE_OWNER', 'ADMIN'),
  async (req: AuthRequest, res) => {
    try {
      const bookingId = Number(req.params.id);
      if (!Number.isInteger(bookingId) || bookingId <= 0) {
        return res.status(400).json({ error: 'Invalid booking ID.' });
      }
      const decision = String(req.body?.decision || '').toUpperCase();
      if (!['ACCEPTED', 'REJECTED'].includes(decision)) {
        return res.status(400).json({ error: 'Decision must be ACCEPTED or REJECTED.' });
      }

      const [owner] = await db
        .select()
        .from(vehicleOwners)
        .where(eq(vehicleOwners.userId, req.authUser!.id))
        .limit(1);

      const [initialBooking] = await db
        .select()
        .from(bookings)
        .where(eq(bookings.id, bookingId))
        .limit(1);

      if (!initialBooking || !initialBooking.vehicleId || !owner) {
        return res.status(404).json({ error: 'Rental booking not found.' });
      }

      if (decision === 'ACCEPTED' && owner.verificationStatus !== 'VERIFIED') {
        return res.status(403).json({
          error: 'Only verified fleet owners can accept rental bookings.',
        });
      }

      const [initialVehicle] = await db
        .select()
        .from(vehicles)
        .where(eq(vehicles.id, initialBooking.vehicleId))
        .limit(1);

      if (!initialVehicle || initialVehicle.ownerId !== owner.id) {
        return res.status(403).json({ error: 'Unauthorized.' });
      }

      if (!['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(initialBooking.status)) {
        return res.status(400).json({
          error: `Cannot update decision for a ${initialBooking.status.toLowerCase()} booking.`,
        });
      }

      if (initialBooking.ownerDecision !== 'PENDING') {
        return res.status(409).json({
          error: `Rental request was already ${initialBooking.ownerDecision?.toLowerCase()}.`,
        });
      }

      if (decision === 'REJECTED') {
        const refundResult = await paymentLifecycle.refundPaidBooking({
          bookingId: initialBooking.id,
          actorUserId: req.authUser!.id,
          reason: `Vehicle owner rejected rental for ${initialVehicle.year} ${initialVehicle.make} ${initialVehicle.model}`,
          overrides: { ownerDecision: 'REJECTED' },
        });
        if (refundResult.refunded) {
          return res.json({ booking: refundResult.booking });
        }
      }

      const updated = await db.transaction(async (tx) => {
        const [vehicle] = await tx
          .select()
          .from(vehicles)
          .where(eq(vehicles.id, initialVehicle.id))
          .for('update')
          .limit(1);

        if (!vehicle || vehicle.ownerId !== owner.id) {
          throw new BookingServiceError(403, 'FORBIDDEN', 'Unauthorized.');
        }

        const [booking] = await tx
          .select()
          .from(bookings)
          .where(eq(bookings.id, bookingId))
          .for('update')
          .limit(1);

        if (!booking || booking.vehicleId !== vehicle.id) {
          throw new BookingServiceError(
            404,
            'BOOKING_NOT_FOUND',
            'Rental booking not found.'
          );
        }

        if (!['PENDING', 'AWAITING_PAYMENT', 'CONFIRMED'].includes(booking.status)) {
          throw new BookingValidationError(
            `Cannot update decision for a ${booking.status.toLowerCase()} booking.`,
            'INVALID_STATUS_TRANSITION'
          );
        }

        if (booking.ownerDecision !== 'PENDING') {
          throw new BookingConflictError(
            `Rental request was already ${booking.ownerDecision?.toLowerCase()}.`,
            'DECISION_ALREADY_RECORDED'
          );
        }

        if (decision === 'ACCEPTED') {
          const conflict = await checkAvailabilityConflicts(
            {
              vehicleId: vehicle.id,
              startDate: booking.startDate,
              endDate: booking.endDate,
              excludeBookingId: booking.id,
              lockRows: true,
            },
            tx as unknown as typeof db
          );
          if (conflict) {
            throw new BookingConflictError(conflict, 'VEHICLE_UNAVAILABLE');
          }
        } else {
          const [paidCheck] = await tx
            .select({ id: payments.id })
            .from(payments)
            .where(
              and(
                eq(payments.bookingId, booking.id),
                inArray(payments.status, ['PAID', 'REFUND_PENDING'])
              )
            )
            .for('update')
            .limit(1);
          if (paidCheck) {
            throw new BookingConflictError(
              'Payment was finalized concurrently. Please retry declining so the customer refund can be processed.',
              'PAYMENT_CONCURRENCY_CONFLICT'
            );
          }
          assertValidBookingTransition(booking.status, 'CANCELLED');
        }

        const nextStatus = decision === 'REJECTED' ? 'CANCELLED' : booking.status;

        const [row] = await tx
          .update(bookings)
          .set({
            ownerDecision: decision,
            status: nextStatus,
            updatedAt: new Date(),
          })
          .where(eq(bookings.id, booking.id))
          .returning();

        await tx.insert(bookingStatusLogs).values({
          bookingId: booking.id,
          fromStatus: booking.status,
          toStatus: nextStatus,
          changedByUserId: req.authUser!.id,
          note: `Vehicle owner ${decision.toLowerCase()} rental request.`,
        });

        await createNotification(
          {
            userId: booking.customerId,
            type: 'BOOKING',
            title:
              decision === 'ACCEPTED'
                ? `Rental Approved (${booking.bookingCode})`
                : `Rental Declined (${booking.bookingCode})`,
            message:
              decision === 'ACCEPTED'
                ? `${vehicle.year} ${vehicle.make} ${vehicle.model} reservation ${booking.bookingCode} has been approved by the owner.`
                : `Owner declined reservation ${booking.bookingCode} for ${vehicle.year} ${vehicle.make} ${vehicle.model}.`,
            linkUrl: `/dashboard/bookings/${booking.id}`,
          },
          tx as unknown as typeof db
        );

        return row;
      });

      res.json({ booking: updated });
    } catch (err) {
      if (err instanceof PaymentServiceError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      const bookingErr =
        err instanceof BookingServiceError ? err : mapPostgresBookingError(err);
      if (bookingErr) {
        return res
          .status(bookingErr.statusCode)
          .json({ error: bookingErr.message, code: bookingErr.code });
      }
      console.error('Owner booking decision error:', err);
      res.status(500).json({ error: 'Unable to update rental decision.' });
    }
  }
);

// ---------------- ADMIN DASHBOARD ----------------

const adminIpFloodRateLimit = createRateLimitMiddleware({
  limiter: adminApiRateLimiter,
  scope: 'ip-flood',
  windowMs: 60 * 1000,
  maxHits: 120,
  message: 'Too many admin API requests. Please wait a moment and try again.',
});

const adminReadRateLimit = createRateLimitMiddleware({
  limiter: adminApiRateLimiter,
  scope: 'read',
  windowMs: 60 * 1000,
  maxHits: 60,
  message: 'Too many admin dashboard requests. Please wait a moment.',
});

const adminMutationRateLimit = createRateLimitMiddleware({
  limiter: adminApiRateLimiter,
  scope: 'mutation',
  windowMs: 5 * 60 * 1000,
  maxHits: 30,
  message: 'Too many administrative changes in a short period. Please wait before retrying.',
});

const adminSensitiveRateLimit = createRateLimitMiddleware({
  limiter: adminApiRateLimiter,
  scope: 'sensitive',
  windowMs: 5 * 60 * 1000,
  maxHits: 10,
  message: 'Too many sensitive administrative requests. Please wait before retrying.',
});

app.use('/api/admin', adminIpFloodRateLimit);

app.get(
  '/api/admin/overview',
  requireAuth,
  requireRole('ADMIN'),
  adminReadRateLimit,
  async (_req: AuthRequest, res) => {
    try {
      const [customerCount] = await db
        .select({ total: count() })
        .from(users)
        .where(eq(users.role, 'CUSTOMER'));
      const [driverCount] = await db.select({ total: count() }).from(driverProfiles);
      const [vehicleCount] = await db.select({ total: count() }).from(vehicles);
      const [bookingCount] = await db.select({ total: count() }).from(bookings);
      const [revenueAgg] = await db
        .select({
          grossVolume: sql<number>`coalesce(sum(${payments.amountNgn}), 0)`,
        })
        .from(payments)
        .where(eq(payments.status, 'PAID'));

      const pendingDrivers = await db
        .select()
        .from(driverProfiles)
        .where(eq(driverProfiles.verificationStatus, 'PENDING'));

      const allDrivers = await db
        .select()
        .from(driverProfiles)
        .orderBy(desc(driverProfiles.createdAt));

      const driverDocRows = await db
        .select()
        .from(driverDocuments)
        .orderBy(desc(driverDocuments.createdAt));

      const docsByDriverId = new Map<
        number,
        ReturnType<typeof sanitizeDriverDocumentRecord>[]
      >();
      for (const doc of driverDocRows) {
        const list = docsByDriverId.get(doc.driverId) || [];
        list.push(sanitizeDriverDocumentRecord(doc));
        docsByDriverId.set(doc.driverId, list);
      }

      const enrichDriverWithDocs = (d: typeof driverProfiles.$inferSelect) => ({
        ...d,
        documents: docsByDriverId.get(d.id) || [],
      });

      const allOwners = await db
        .select({
          id: vehicleOwners.id,
          userId: vehicleOwners.userId,
          companyName: vehicleOwners.companyName,
          location: vehicleOwners.location,
          contactPhone: vehicleOwners.contactPhone,
          verificationStatus: vehicleOwners.verificationStatus,
          createdAt: vehicleOwners.createdAt,
          ownerEmail: users.email,
          ownerFullName: users.fullName,
        })
        .from(vehicleOwners)
        .innerJoin(users, eq(vehicleOwners.userId, users.id))
        .orderBy(desc(vehicleOwners.createdAt));

      const pendingOwners = allOwners.filter(
        (o) => o.verificationStatus === 'PENDING'
      );

      const pendingVehicles = await db
        .select()
        .from(vehicles)
        .where(eq(vehicles.approvalStatus, 'PENDING'));

      const allVehicles = await db
        .select()
        .from(vehicles)
        .orderBy(desc(vehicles.createdAt));

      const allBookings = await db
        .select()
        .from(bookings)
        .orderBy(desc(bookings.createdAt))
        .limit(50);

      const allUsers = await db
        .select({
          id: users.id,
          email: users.email,
          fullName: users.fullName,
          phone: users.phone,
          role: users.role,
          isActive: users.isActive,
          isDemo: users.isDemo,
          createdAt: users.createdAt,
        })
        .from(users)
        .orderBy(desc(users.createdAt));

      const commissionRatePct = await getCommissionRatePct();

      res.json({
        stats: {
          totalCustomers: Number(customerCount?.total ?? 0),
          registeredDrivers: Number(driverCount?.total ?? 0),
          registeredOwners: allOwners.length,
          registeredVehicles: Number(vehicleCount?.total ?? 0),
          totalBookings: Number(bookingCount?.total ?? 0),
          grossRevenueNgn: Number(revenueAgg?.grossVolume ?? 0),
          commissionRatePct,
        },
        pendingDrivers: pendingDrivers.map(enrichDriverWithDocs),
        allDrivers: allDrivers.map(enrichDriverWithDocs),
        pendingOwners,
        allOwners,
        pendingVehicles,
        allVehicles,
        bookings: allBookings,
        users: allUsers,
      });
    } catch (err) {
      console.error('Admin overview error:', err);
      res.status(500).json({ error: 'Unable to load admin overview.' });
    }
  }
);

app.post(
  '/api/admin/drivers/:id/verify',
  requireAuth,
  requireRole('ADMIN'),
  adminMutationRateLimit,
  async (req: AuthRequest, res) => {
    try {
      const driverId = Number(req.params.id);
      const status = String(req.body?.status || '').toUpperCase();
      if (!['VERIFIED', 'REJECTED', 'PENDING'].includes(status)) {
        return res.status(400).json({ error: 'Invalid verification status.' });
      }

      const [updated] = await db.transaction(async (tx) => {
        const rows = await tx
          .update(driverProfiles)
          .set({ verificationStatus: status })
          .where(eq(driverProfiles.id, driverId))
          .returning();

        if (status === 'VERIFIED') {
          await tx
            .update(driverDocuments)
            .set({ status: 'VERIFIED', verifiedAt: new Date() })
            .where(eq(driverDocuments.driverId, driverId));
        }

        if (rows[0]) {
          await createNotification(
            {
              userId: rows[0].userId,
              type: 'VERIFICATION',
              title: `Driver Verification ${status === 'VERIFIED' ? 'Approved' : status === 'REJECTED' ? 'Rejected' : 'Updated'}`,
              message:
                status === 'VERIFIED'
                  ? 'Your driver profile is now verified and visible on the ProDrivers marketplace.'
                  : status === 'REJECTED'
                    ? 'Your driver verification documents require attention. Review and resubmit from your dashboard.'
                    : 'Your driver verification status is pending administrative review.',
              linkUrl: '/dashboard/driver',
            },
            tx as unknown as typeof db
          );
        }

        return rows;
      });

      if (!updated) {
        return res.status(404).json({ error: 'Driver not found.' });
      }

      res.json({ driver: updated });
    } catch (err) {
      console.error('Admin verify driver error:', err);
      res.status(500).json({ error: 'Unable to update driver verification.' });
    }
  }
);

app.post(
  '/api/admin/owners/:id/verify',
  requireAuth,
  requireRole('ADMIN'),
  adminMutationRateLimit,
  async (req: AuthRequest, res) => {
    try {
      const ownerId = Number(req.params.id);
      const status = String(req.body?.status || '').toUpperCase();
      if (!['VERIFIED', 'REJECTED', 'PENDING'].includes(status)) {
        return res.status(400).json({ error: 'Invalid verification status.' });
      }

      const [updated] = await db.transaction(async (tx) => {
        const rows = await tx
          .update(vehicleOwners)
          .set({ verificationStatus: status })
          .where(eq(vehicleOwners.id, ownerId))
          .returning();

        if (rows[0]) {
          await createNotification(
            {
              userId: rows[0].userId,
              type: 'VERIFICATION',
              title: `Fleet Owner Verification ${status === 'VERIFIED' ? 'Approved' : status === 'REJECTED' ? 'Rejected' : 'Updated'}`,
              message:
                status === 'VERIFIED'
                  ? 'Your fleet partner account is now verified. Approved vehicles can go live in the marketplace.'
                  : status === 'REJECTED'
                    ? 'Your fleet verification requires updates. Review your company details in your Owner Dashboard.'
                    : 'Your fleet owner verification is pending administrative review.',
              linkUrl: '/dashboard/owner',
            },
            tx as unknown as typeof db
          );
        }

        return rows;
      });

      if (!updated) {
        return res.status(404).json({ error: 'Fleet owner not found.' });
      }

      res.json({ owner: updated });
    } catch (err) {
      console.error('Admin verify owner error:', err);
      res.status(500).json({ error: 'Unable to update fleet owner verification.' });
    }
  }
);

app.post(
  '/api/admin/vehicles/:id/approve',
  requireAuth,
  requireRole('ADMIN'),
  adminMutationRateLimit,
  async (req: AuthRequest, res) => {
    try {
      const vehicleId = Number(req.params.id);
      const status = String(req.body?.status || '').toUpperCase();
      if (!['APPROVED', 'REJECTED', 'PENDING'].includes(status)) {
        return res.status(400).json({ error: 'Invalid approval status.' });
      }

      const [existingVehicle] = await db
        .select()
        .from(vehicles)
        .where(eq(vehicles.id, vehicleId))
        .limit(1);

      if (!existingVehicle) {
        return res.status(404).json({ error: 'Vehicle not found.' });
      }

      const [owner] = await db
        .select()
        .from(vehicleOwners)
        .where(eq(vehicleOwners.id, existingVehicle.ownerId))
        .limit(1);

      if (status === 'APPROVED' && (!owner || owner.verificationStatus !== 'VERIFIED')) {
        return res.status(400).json({
          error:
            'Fleet owner must be verified before their vehicle listings can be approved.',
        });
      }

      const [updated] = await db.transaction(async (tx) => {
        const rows = await tx
          .update(vehicles)
          .set({ approvalStatus: status })
          .where(eq(vehicles.id, vehicleId))
          .returning();

        if (rows[0] && owner) {
          await createNotification(
            {
              userId: owner.userId,
              type: 'VERIFICATION',
              title: `Vehicle Listing ${status === 'APPROVED' ? 'Approved' : status === 'REJECTED' ? 'Rejected' : 'Pending'}`,
              message: `${rows[0].year} ${rows[0].make} ${rows[0].model} (${rows[0].plateNumber}) approval status is now ${status}.`,
              linkUrl: '/dashboard/owner',
            },
            tx as unknown as typeof db
          );
        }

        return rows;
      });

      res.json({ vehicle: updated });
    } catch (err) {
      console.error('Admin approve vehicle error:', err);
      res.status(500).json({ error: 'Unable to update vehicle approval.' });
    }
  }
);

app.patch(
  '/api/admin/bookings/:id',
  requireAuth,
  requireRole('ADMIN'),
  adminMutationRateLimit,
  async (req: AuthRequest, res) => {
    try {
      const bookingId = Number(req.params.id);
      if (!Number.isInteger(bookingId) || bookingId <= 0) {
        return res.status(400).json({ error: 'Invalid booking ID.' });
      }
      const { status, disputeStatus, note } = req.body ?? {};

      const normalizedStatus =
        status !== undefined && status !== null && String(status).trim() !== ''
          ? String(status).trim().toUpperCase()
          : undefined;
      if (normalizedStatus !== undefined && !isValidBookingStatus(normalizedStatus)) {
        return res.status(400).json({
          error: `Invalid booking status "${status}".`,
          code: 'INVALID_BOOKING_STATUS',
        });
      }

      const normalizedDispute =
        disputeStatus !== undefined &&
        disputeStatus !== null &&
        String(disputeStatus).trim() !== ''
          ? String(disputeStatus).trim().toUpperCase()
          : undefined;
      if (
        normalizedDispute !== undefined &&
        !(DISPUTE_STATUSES as readonly string[]).includes(normalizedDispute)
      ) {
        return res.status(400).json({
          error: `Invalid dispute status "${disputeStatus}".`,
          code: 'INVALID_DISPUTE_STATUS',
        });
      }

      const [existing] = await db
        .select()
        .from(bookings)
        .where(eq(bookings.id, bookingId))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ error: 'Booking not found.' });
      }

      const nextStatus = normalizedStatus ?? existing.status;
      const nextDispute = normalizedDispute ?? existing.disputeStatus;

      if (nextStatus !== existing.status) {
        assertValidBookingTransition(existing.status, nextStatus);
      }

      if (nextStatus === 'REFUNDED' && existing.status !== 'REFUNDED') {
        const refundResult = await paymentLifecycle.refundPaidBooking({
          bookingId: existing.id,
          actorUserId: req.authUser!.id,
          reason:
            typeof note === 'string' && note.trim()
              ? note.trim()
              : 'Admin initiated refund',
          overrides:
            nextDispute && nextDispute !== existing.disputeStatus
              ? { disputeStatus: String(nextDispute) }
              : undefined,
        });

        if (!refundResult.refunded) {
          return res.status(400).json({
            error:
              'Booking has no paid transaction to refund. Mark as CANCELLED instead.',
          });
        }

        return res.json({ booking: refundResult.booking });
      }

      const [updated] = await db.transaction(async (tx) => {
        if (isActiveBookingStatus(nextStatus) && !isActiveBookingStatus(existing.status)) {
          if (existing.driverId) {
            await tx
              .select({ id: driverProfiles.id })
              .from(driverProfiles)
              .where(eq(driverProfiles.id, existing.driverId))
              .for('update')
              .limit(1);
          }
          if (existing.vehicleId) {
            await tx
              .select({ id: vehicles.id })
              .from(vehicles)
              .where(eq(vehicles.id, existing.vehicleId))
              .for('update')
              .limit(1);
          }
        }

        const [locked] = await tx
          .select()
          .from(bookings)
          .where(eq(bookings.id, bookingId))
          .for('update')
          .limit(1);

        if (!locked) {
          throw new BookingServiceError(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
        }

        const lockedNextStatus = normalizedStatus ?? locked.status;
        const lockedNextDispute = normalizedDispute ?? locked.disputeStatus;

        if (lockedNextStatus !== locked.status) {
          assertValidBookingTransition(locked.status, lockedNextStatus);
          if (isActiveBookingStatus(lockedNextStatus) && !isActiveBookingStatus(locked.status)) {
            const conflict = await checkAvailabilityConflicts(
              {
                driverId: locked.driverId,
                vehicleId: locked.vehicleId,
                startDate: locked.startDate,
                endDate: locked.endDate,
                excludeBookingId: locked.id,
                lockRows: true,
              },
              tx as unknown as typeof db
            );
            if (conflict) {
              throw new BookingConflictError(conflict, 'BOOKING_CONFLICT');
            }
          }
        }

        const rows = await tx
          .update(bookings)
          .set({
            status: lockedNextStatus,
            disputeStatus: lockedNextDispute,
            updatedAt: new Date(),
          })
          .where(eq(bookings.id, bookingId))
          .returning();

        if (lockedNextStatus !== locked.status) {
          await tx.insert(bookingStatusLogs).values({
            bookingId,
            fromStatus: locked.status,
            toStatus: lockedNextStatus,
            changedByUserId: req.authUser!.id,
            note:
              typeof note === 'string' && note.trim()
                ? note.trim()
                : `Admin updated booking status to ${lockedNextStatus}.`,
          });
        }

        return rows;
      });

      res.json({ booking: updated });
    } catch (err) {
      if (err instanceof PaymentServiceError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      const bookingErr =
        err instanceof BookingServiceError ? err : mapPostgresBookingError(err);
      if (bookingErr) {
        return res
          .status(bookingErr.statusCode)
          .json({ error: bookingErr.message, code: bookingErr.code });
      }
      console.error('Admin booking update error:', err);
      res.status(500).json({ error: 'Unable to update booking.' });
    }
  }
);

app.post(
  '/api/admin/bookings/:id/refund',
  requireAuth,
  requireRole('ADMIN'),
  adminSensitiveRateLimit,
  async (req: AuthRequest, res) => {
    try {
      const bookingId = Number(req.params.id);
      const { reason, resolveDispute } = req.body ?? {};

      const refundResult = await paymentLifecycle.refundPaidBooking({
        bookingId,
        actorUserId: req.authUser!.id,
        reason:
          typeof reason === 'string' && reason.trim()
            ? reason.trim()
            : 'Admin refund',
        overrides: resolveDispute ? { disputeStatus: 'RESOLVED' } : undefined,
      });

      if (!refundResult.refunded) {
        return res.status(400).json({
          error: 'No verified paid transaction exists for this booking.',
        });
      }

      res.json({
        booking: refundResult.booking,
        alreadyRefunded: Boolean(refundResult.alreadyRefunded),
      });
    } catch (err) {
      if (err instanceof PaymentServiceError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      console.error('Admin refund error:', err);
      res.status(500).json({ error: 'Unable to execute Paystack refund.' });
    }
  }
);

app.patch(
  '/api/admin/users/:id',
  requireAuth,
  requireRole('ADMIN'),
  adminSensitiveRateLimit,
  async (req: AuthRequest, res) => {
    try {
      const userId = Number(req.params.id);
      const { isActive, role } = req.body ?? {};

      const [existing] = await db
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ error: 'User not found.' });
      }

      const [updated] = await db
        .update(users)
        .set({
          isActive: typeof isActive === 'boolean' ? isActive : existing.isActive,
          role: ['CUSTOMER', 'DRIVER', 'VEHICLE_OWNER', 'ADMIN'].includes(role)
            ? role
            : existing.role,
        })
        .where(eq(users.id, userId))
        .returning({
          id: users.id,
          email: users.email,
          fullName: users.fullName,
          role: users.role,
          isActive: users.isActive,
        });

      if (updated.isActive === false || updated.role !== existing.role) {
        await sessionService.revokeAllUserSessions(
          userId,
          updated.isActive ? 'ADMIN_ROLE_CHANGED' : 'ADMIN_DEACTIVATED'
        );
      }

      if (updated.role !== existing.role) {
        await adminBootstrapService.recordAdminRoleChange({
          actorUserId: req.authUser!.id,
          actorEmail: req.authUser!.email,
          targetUserId: updated.id,
          targetEmail: updated.email,
          fromRole: existing.role,
          toRole: updated.role,
          ipAddress: getClientIp(req),
          userAgent:
            typeof req.headers['user-agent'] === 'string'
              ? req.headers['user-agent']
              : null,
        });
      }

      res.json({ user: updated });
    } catch (err) {
      console.error('Admin update user error:', err);
      res.status(500).json({ error: 'Unable to update user.' });
    }
  }
);

app.get(
  '/api/admin/bootstrap/status',
  requireAuth,
  requireRole('ADMIN'),
  adminSensitiveRateLimit,
  async (_req: AuthRequest, res) => {
    try {
      const status = await adminBootstrapService.getStatus();
      res.json(status);
    } catch (err) {
      console.error('Get admin bootstrap status error:', err);
      res.status(500).json({ error: 'Unable to inspect bootstrap status.' });
    }
  }
);

app.post(
  '/api/admin/bootstrap/deactivate',
  requireAuth,
  requireRole('ADMIN'),
  adminSensitiveRateLimit,
  async (req: AuthRequest, res) => {
    try {
      const result = await adminBootstrapService.deactivateBootstrap({
        actorUserId: req.authUser!.id,
        actorEmail: req.authUser!.email,
        reason:
          typeof req.body?.reason === 'string' ? req.body.reason : undefined,
        ipAddress: getClientIp(req),
        userAgent:
          typeof req.headers['user-agent'] === 'string'
            ? req.headers['user-agent']
            : null,
      });
      res.json({ success: true, ...result });
    } catch (err) {
      console.error('Deactivate admin bootstrap error:', err);
      res.status(500).json({ error: 'Unable to deactivate bootstrap provisioning.' });
    }
  }
);

app.get(
  '/api/admin/audit-logs',
  requireAuth,
  requireRole('ADMIN'),
  adminSensitiveRateLimit,
  async (_req: AuthRequest, res) => {
    try {
      const status = await adminBootstrapService.getStatus();
      res.json({ logs: status.recentAuditLogs });
    } catch (err) {
      console.error('Get admin audit logs error:', err);
      res.status(500).json({ error: 'Unable to load admin audit logs.' });
    }
  }
);

app.patch(
  '/api/admin/settings/commission',
  requireAuth,
  requireRole('ADMIN'),
  adminSensitiveRateLimit,
  async (req: AuthRequest, res) => {
    try {
      const rate = Number(req.body?.commissionRatePct);
      if (Number.isNaN(rate) || rate < 0 || rate > 40) {
        return res
          .status(400)
          .json({ error: 'Commission rate must be between 0% and 40%.' });
      }

      await db
        .insert(platformSettings)
        .values({ key: 'commission_rate_pct', value: String(rate) })
        .onConflictDoUpdate({
          target: platformSettings.key,
          set: { value: String(rate), updatedAt: new Date() },
        });

      res.json({ commissionRatePct: rate });
    } catch (err) {
      console.error('Update commission error:', err);
      res.status(500).json({ error: 'Unable to update commission rate.' });
    }
  }
);

// ---------------- VITE / STATIC SERVING ----------------

let frontendMiddlewareConfigured = false;

export function isVercelRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.VERCEL?.trim().toLowerCase();
  return flag === '1' || flag === 'true';
}

export function isRenderRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.RENDER?.trim().toLowerCase();
  return flag === '1' || flag === 'true' || Boolean(env.RENDER_SERVICE_ID?.trim());
}

export function resolveListenPort(
  explicitPort?: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  if (
    typeof explicitPort === 'number' &&
    Number.isInteger(explicitPort) &&
    explicitPort >= 0
  ) {
    return explicitPort;
  }
  const rawPort = env.PORT?.trim();
  if (rawPort) {
    const parsed = Number(rawPort);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
      return parsed;
    }
  }
  return DEFAULT_PORT;
}

export interface GracefulShutdownOptions {
  closePoolFn?: () => Promise<void>;
  exitFn?: (code: number) => void;
  timeoutMs?: number;
}

export function attachGracefulShutdown(
  httpServer: http.Server,
  options?: GracefulShutdownOptions
): {
  shutdown: (signal: NodeJS.Signals) => Promise<void>;
  detach: () => void;
} {
  const closePoolFn = options?.closePoolFn ?? closePool;
  const exitFn = options?.exitFn ?? ((code: number) => process.exit(code));
  const timeoutMs = options?.timeoutMs ?? 10000;

  let shuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`Received ${signal}. Shutting down HTTP server and PostgreSQL pool...`);

    const forceTimer = setTimeout(() => {
      console.error('Graceful shutdown timed out; forcing exit.');
      exitFn(1);
    }, timeoutMs);
    forceTimer.unref();

    let exitCode = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        if (!httpServer.listening) {
          resolve();
          return;
        }
        httpServer.close((err) => {
          if (err) reject(err);
          else resolve();
        });
        if (typeof httpServer.closeIdleConnections === 'function') {
          httpServer.closeIdleConnections();
        }
      });
    } catch (err) {
      exitCode = 1;
      console.error('Error closing HTTP server during shutdown:', err);
    }

    try {
      await closePoolFn();
    } catch (err) {
      exitCode = 1;
      console.error('Error closing PostgreSQL pool during shutdown:', err);
    } finally {
      clearTimeout(forceTimer);
    }

    exitFn(exitCode);
  };

  const onSigTerm = () => {
    void shutdown('SIGTERM');
  };
  const onSigInt = () => {
    void shutdown('SIGINT');
  };

  process.once('SIGTERM', onSigTerm);
  process.once('SIGINT', onSigInt);

  const detach = () => {
    process.off('SIGTERM', onSigTerm);
    process.off('SIGINT', onSigInt);
  };

  httpServer.once('close', detach);

  return { shutdown, detach };
}

export function initServerlessApp(
  env: NodeJS.ProcessEnv = process.env
): express.Express {
  validateProductionAuthConfig(env);
  return app;
}

if (isProductionRuntime() || isVercelRuntime()) {
  validateProductionAuthConfig();
}

export async function startServer(options?: {
  port?: number;
  host?: string;
}): Promise<http.Server> {
  if (isVercelRuntime() && !isRenderRuntime()) {
    throw new Error(
      'startServer() must not be called in a Vercel serverless runtime.'
    );
  }
  validateProductionAuthConfig();
  const httpServer = http.createServer(app);

  if (!frontendMiddlewareConfigured) {
    frontendMiddlewareConfigured = true;
    if (!isProductionRuntime() && !isVercelRuntime()) {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: {
          middlewareMode: true,
          ws: { server: httpServer },
        },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distDir = path.resolve(__dirname, 'dist');
      app.use(express.static(distDir));
      app.get('*', (req, res) => {
        if (req.path === '/api' || req.path.startsWith('/api/')) {
          return res.status(404).json({ error: 'API route not found.' });
        }
        const indexHtml = path.join(distDir, 'index.html');
        if (fs.existsSync(indexHtml)) {
          return res.sendFile(indexHtml);
        }
        return res.status(404).send('Production build not found.');
      });
    }
  }

  const listenPort = resolveListenPort(options?.port);
  const listenHost = options?.host ?? '0.0.0.0';

  attachGracefulShutdown(httpServer);

  await new Promise<void>((resolve) => {
    httpServer.listen(listenPort, listenHost, () => {
      const address = httpServer.address();
      const boundPort =
        typeof address === 'object' && address ? address.port : listenPort;
      console.log(`ProDrivers server listening on http://${listenHost}:${boundPort}`);
      resolve();
    });
  });

  return httpServer;
}

export { app };
export default app;

const isDirectExecution = (() => {
  try {
    if (typeof process === 'undefined' || !process.argv[1]) return false;
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  } catch {
    return false;
  }
})();

if (isDirectExecution && !isVercelRuntime()) {
  startServer().catch((err) => {
    console.error('Server startup failed:', err);
    process.exit(1);
  });
}
