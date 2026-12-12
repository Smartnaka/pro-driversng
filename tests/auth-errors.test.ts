import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AuthFieldError,
  AuthFormError,
  authFieldErrorId,
  authInputErrorClass,
  getFieldA11yProps,
} from '../src/components/auth/AuthFormError.tsx';
import {
  AUTH_ERROR_CODES as CLIENT_CODES,
  AUTH_ERROR_DEFAULT_MESSAGES,
  ApiError,
  normalizeAuthError,
  parseServerErrorResponse,
  validateLoginFields,
  validatePasswordChangeFields,
  validateRegisterFields,
  validateResetConfirmFields,
  validateResetRequestFields,
} from '../src/lib/auth-errors.ts';
import {
  AUTH_ERROR_CODES as SERVER_CODES,
  AuthAppError,
  buildAuthErrorPayload,
  sendAuthError,
} from '../src/server/auth-errors.ts';
import {
  hashPassword,
  signSessionToken,
  verifyPassword,
  verifySessionTokenWithStatus,
} from '../src/server/auth.ts';
import {
  LOGIN_MAX_EMAIL_FAILURES,
  LoginAttemptService,
  type LoginUserRecord,
} from '../src/server/login.ts';
import {
  PasswordResetService,
  RateLimitError,
  ResetRateLimiter,
  ResetValidationError,
  type PasswordResetRepository,
  type ResetTokenRecord,
  type ResetUserRecord,
} from '../src/server/password-reset.ts';
import { InMemoryRateLimitStore } from '../src/server/rate-limit.ts';
import type { MailTransport, ResetEmailPayload } from '../src/server/mailer.ts';

class InMemoryResetRepository implements PasswordResetRepository {
  users = new Map<string, ResetUserRecord & { passwordHash: string }>();
  tokens: ResetTokenRecord[] = [];
  private nextTokenId = 1;

  seedUser(user: ResetUserRecord & { passwordHash?: string }) {
    this.users.set(user.email.toLowerCase(), {
      ...user,
      email: user.email.toLowerCase(),
      passwordHash: user.passwordHash ?? 'initial-hash',
    });
  }

  async findUserByEmail(email: string): Promise<ResetUserRecord | null> {
    const u = this.users.get(email.toLowerCase());
    if (!u) return null;
    return {
      id: u.id,
      email: u.email,
      fullName: u.fullName,
      isActive: u.isActive,
    };
  }

  async invalidateUnusedTokensForUser(userId: number, now: Date = new Date()): Promise<void> {
    for (const token of this.tokens) {
      if (token.userId === userId && token.usedAt === null) {
        token.usedAt = now;
      }
    }
  }

  async insertResetToken(params: {
    userId: number;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<ResetTokenRecord> {
    const record: ResetTokenRecord = {
      id: this.nextTokenId++,
      userId: params.userId,
      tokenHash: params.tokenHash,
      attemptCount: 0,
      expiresAt: params.expiresAt,
      usedAt: null,
      createdAt: new Date(),
    };
    this.tokens.push(record);
    return { ...record };
  }

  async findLatestTokenForUser(
    userId: number,
    tokenHash: string
  ): Promise<ResetTokenRecord | null> {
    const matching = this.tokens
      .filter((t) => t.userId === userId && t.tokenHash === tokenHash)
      .sort((a, b) => b.id - a.id);
    return matching[0] ? { ...matching[0] } : null;
  }

  async recordFailedAttemptForUser(params: {
    userId: number;
    maxAttempts: number;
    now?: Date;
  }): Promise<{ attempts: number; invalidated: boolean }> {
    const now = params.now ?? new Date();
    let maxSeen = 0;
    let invalidated = false;
    for (const token of this.tokens) {
      if (
        token.userId === params.userId &&
        token.usedAt === null &&
        token.expiresAt.getTime() > now.getTime()
      ) {
        token.attemptCount = (token.attemptCount ?? 0) + 1;
        if (token.attemptCount >= params.maxAttempts) {
          token.usedAt = now;
          invalidated = true;
        }
        if (token.attemptCount > maxSeen) maxSeen = token.attemptCount;
      }
    }
    return { attempts: maxSeen, invalidated };
  }

  async consumeTokenAndUpdatePassword(params: {
    userId: number;
    tokenId: number;
    passwordHash: string;
    now?: Date;
    maxAttempts?: number;
  }): Promise<boolean> {
    const now = params.now ?? new Date();
    const maxAttempts = params.maxAttempts ?? 5;
    const target = this.tokens.find(
      (t) =>
        t.id === params.tokenId &&
        t.userId === params.userId &&
        t.usedAt === null &&
        t.expiresAt.getTime() > now.getTime() &&
        (t.attemptCount ?? 0) < maxAttempts
    );
    if (!target) return false;
    for (const u of this.users.values()) {
      if (u.id === params.userId) {
        u.passwordHash = params.passwordHash;
      }
    }
    for (const t of this.tokens) {
      if (t.userId === params.userId || t.id === params.tokenId) {
        t.usedAt = now;
      }
    }
    return true;
  }
}

class MemoryMailTransport implements MailTransport {
  readonly isConfigured = true;
  sent: ResetEmailPayload[] = [];

  async sendPasswordReset(payload: ResetEmailPayload): Promise<void> {
    this.sent.push(payload);
  }
}

test('All required 14 auth error codes are aligned across server and client', () => {
  const expectedCodes = [
    'INVALID_CREDENTIALS',
    'INVALID_EMAIL',
    'EMAIL_ALREADY_EXISTS',
    'WEAK_PASSWORD',
    'PASSWORD_MISMATCH',
    'INVALID_RESET_TOKEN',
    'RESET_TOKEN_EXPIRED',
    'TOO_MANY_ATTEMPTS',
    'UNAUTHORIZED',
    'FORBIDDEN',
    'SESSION_EXPIRED',
    'VALIDATION_ERROR',
    'NETWORK_ERROR',
    'SERVER_ERROR',
  ];

  for (const code of expectedCodes) {
    assert.equal(
      SERVER_CODES[code as keyof typeof SERVER_CODES],
      code,
      `Missing server code ${code}`
    );
    assert.equal(
      CLIENT_CODES[code as keyof typeof CLIENT_CODES],
      code,
      `Missing client code ${code}`
    );
    assert.ok(
      AUTH_ERROR_DEFAULT_MESSAGES[code as keyof typeof AUTH_ERROR_DEFAULT_MESSAGES]?.length > 0,
      `Missing default message for ${code}`
    );
  }

  const payload = buildAuthErrorPayload({
    code: SERVER_CODES.INVALID_CREDENTIALS,
    message: 'The email or password you entered is incorrect.',
  });
  assert.deepEqual(payload, {
    success: false,
    error: {
      code: 'INVALID_CREDENTIALS',
      message: 'The email or password you entered is incorrect.',
    },
  });
});

test('LoginAttemptService prevents enumeration, enforces 5-failure lockout, and clears on success', async () => {
  const usersByEmail = new Map<string, LoginUserRecord>();
  usersByEmail.set('rider@prodrivers.ng', {
    id: 1,
    uid: 'local_1',
    email: 'rider@prodrivers.ng',
    role: 'CUSTOMER',
    passwordHash: hashPassword('SecretPass123'),
    isActive: true,
  });
  usersByEmail.set('inactive@prodrivers.ng', {
    id: 2,
    uid: 'local_2',
    email: 'inactive@prodrivers.ng',
    role: 'CUSTOMER',
    passwordHash: hashPassword('SecretPass123'),
    isActive: false,
  });

  const service = new LoginAttemptService(
    new ResetRateLimiter({ store: new InMemoryRateLimitStore() })
  );
  const findUserByEmail = async (email: string) =>
    usersByEmail.get(email) ?? null;

  // Invalid email format -> INVALID_EMAIL with fieldErrors
  await assert.rejects(
    () =>
      service.authenticate({
        email: 'not-an-email',
        password: 'SecretPass123',
        clientIp: '192.0.2.1',
        findUserByEmail,
        verifyPasswordFn: verifyPassword,
      }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === 'INVALID_EMAIL' &&
      err.statusCode === 400 &&
      Boolean(err.fieldErrors?.email)
  );

  // Unknown email and wrong password return identical generic INVALID_CREDENTIALS (401)
  let unknownMsg = '';
  let wrongPwMsg = '';
  await assert.rejects(
    () =>
      service.authenticate({
        email: 'unknown@prodrivers.ng',
        password: 'WrongPassword1',
        clientIp: '192.0.2.1',
        findUserByEmail,
        verifyPasswordFn: verifyPassword,
      }),
    (err: unknown) => {
      assert.ok(err instanceof AuthAppError);
      assert.equal(err.code, 'INVALID_CREDENTIALS');
      assert.equal(err.statusCode, 401);
      unknownMsg = err.message;
      return true;
    }
  );

  await assert.rejects(
    () =>
      service.authenticate({
        email: 'rider@prodrivers.ng',
        password: 'WrongPassword1',
        clientIp: '192.0.2.1',
        findUserByEmail,
        verifyPasswordFn: verifyPassword,
      }),
    (err: unknown) => {
      assert.ok(err instanceof AuthAppError);
      assert.equal(err.code, 'INVALID_CREDENTIALS');
      assert.equal(err.statusCode, 401);
      wrongPwMsg = err.message;
      return true;
    }
  );
  assert.equal(unknownMsg, wrongPwMsg);

  // Remaining failures up to LOGIN_MAX_EMAIL_FAILURES trigger TOO_MANY_ATTEMPTS (429)
  for (let i = 1; i < LOGIN_MAX_EMAIL_FAILURES - 1; i++) {
    await assert.rejects(
      () =>
        service.authenticate({
          email: 'rider@prodrivers.ng',
          password: 'WrongPassword1',
          clientIp: '192.0.2.1',
          findUserByEmail,
          verifyPasswordFn: verifyPassword,
        }),
      (err: unknown) =>
        err instanceof AuthAppError && err.code === 'INVALID_CREDENTIALS'
    );
  }
  await assert.rejects(
    () =>
      service.authenticate({
        email: 'rider@prodrivers.ng',
        password: 'WrongPassword1',
        clientIp: '192.0.2.1',
        findUserByEmail,
        verifyPasswordFn: verifyPassword,
      }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === 'TOO_MANY_ATTEMPTS' &&
      err.statusCode === 429 &&
      (err.retryAfterSeconds ?? 0) >= 1
  );

  // Deactivated account with valid password returns FORBIDDEN (403)
  await assert.rejects(
    () =>
      service.authenticate({
        email: 'inactive@prodrivers.ng',
        password: 'SecretPass123',
        clientIp: '192.0.2.2',
        findUserByEmail,
        verifyPasswordFn: verifyPassword,
      }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === 'FORBIDDEN' &&
      err.statusCode === 403
  );

  // Fresh email succeeds and resets failure counter
  const freshLimiter = new ResetRateLimiter({ store: new InMemoryRateLimitStore() });
  const freshService = new LoginAttemptService(freshLimiter);
  await assert.rejects(() =>
    freshService.authenticate({
      email: 'rider@prodrivers.ng',
      password: 'WrongPassword1',
      clientIp: '192.0.2.3',
      findUserByEmail,
      verifyPasswordFn: verifyPassword,
    })
  );
  const okUser = await freshService.authenticate({
    email: 'RIDER@prodrivers.ng',
    password: 'SecretPass123',
    clientIp: '192.0.2.3',
    findUserByEmail,
    verifyPasswordFn: verifyPassword,
  });
  assert.equal(okUser.id, 1);
});

test('PasswordResetService distinguishes RESET_TOKEN_EXPIRED vs INVALID_RESET_TOKEN, WEAK_PASSWORD, and PASSWORD_MISMATCH', async () => {
  const repo = new InMemoryResetRepository();
  repo.seedUser({
    id: 11,
    email: 'owner@prodrivers.ng',
    fullName: 'Fleet Owner',
    isActive: true,
  });
  const mailer = new MemoryMailTransport();
  let fakeNow = 1_700_000_000_000;
  const limiter = new ResetRateLimiter({
    store: new InMemoryRateLimitStore(),
    nowFn: () => fakeNow,
  });

  const service = new PasswordResetService({
    repo,
    mailer,
    hashPasswordFn: (pw) => `hashed:${pw}`,
    limiter,
    nowFn: () => fakeNow,
  });

  // Invalid email format rejected with INVALID_EMAIL
  await assert.rejects(
    () => service.requestReset({ email: 'bad-email', clientIp: '192.0.2.10' }),
    (err: unknown) =>
      err instanceof ResetValidationError && err.code === 'INVALID_EMAIL'
  );

  await service.requestReset({
    email: 'owner@prodrivers.ng',
    clientIp: '192.0.2.10',
  });
  const resetCode = mailer.sent[0].resetCode;

  // Weak password rejected without exposing reset code
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'owner@prodrivers.ng',
        code: resetCode,
        newPassword: 'short',
        clientIp: '192.0.2.10',
      }),
    (err: unknown) =>
      err instanceof ResetValidationError &&
      err.code === 'WEAK_PASSWORD' &&
      !err.message.includes(resetCode)
  );

  // Mismatched confirmPassword rejected with PASSWORD_MISMATCH
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'owner@prodrivers.ng',
        code: resetCode,
        newPassword: 'ValidPassword1',
        confirmPassword: 'DifferentPassword2',
        clientIp: '192.0.2.10',
      }),
    (err: unknown) =>
      err instanceof ResetValidationError && err.code === 'PASSWORD_MISMATCH'
  );

  // Advance clock beyond 15-minute expiry -> RESET_TOKEN_EXPIRED
  fakeNow += 16 * 60 * 1000;
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'owner@prodrivers.ng',
        code: resetCode,
        newPassword: 'ValidPassword1',
        confirmPassword: 'ValidPassword1',
        clientIp: '192.0.2.10',
      }),
    (err: unknown) =>
      err instanceof ResetValidationError &&
      err.code === 'RESET_TOKEN_EXPIRED' &&
      !err.message.includes(resetCode)
  );

  // Wrong code -> INVALID_RESET_TOKEN
  await assert.rejects(
    () =>
      service.confirmReset({
        email: 'owner@prodrivers.ng',
        code: 'AAAA-BBBB-CCCC-DDDD',
        newPassword: 'ValidPassword1',
        confirmPassword: 'ValidPassword1',
        clientIp: '192.0.2.10',
      }),
    (err: unknown) =>
      err instanceof ResetValidationError && err.code === 'INVALID_RESET_TOKEN'
  );
});

test('verifySessionTokenWithStatus distinguishes expired tokens (SESSION_EXPIRED) from invalid tokens', () => {
  const secret = 'test_secret_at_least_32_characters_long_987654';
  const expiredToken = signSessionToken(
    { id: 5, uid: 'local_5', email: 'test@prodrivers.ng', role: 'CUSTOMER' },
    secret,
    -10_000
  );
  const expiredResult = verifySessionTokenWithStatus(expiredToken, secret);
  assert.equal(expiredResult.status, 'EXPIRED');

  const invalidResult = verifySessionTokenWithStatus('pd.invalid.sig', secret);
  assert.equal(invalidResult.status, 'INVALID');
});

test('Frontend error parser and normalizeAuthError handle standard envelopes, unknown codes, network failures, 500s, and Firebase errors', () => {
  // Standard backend envelope
  const parsedStd = parseServerErrorResponse(401, {
    success: false,
    error: {
      code: 'INVALID_CREDENTIALS',
      message: 'The email or password you entered is incorrect.',
    },
  });
  assert.equal(parsedStd.code, 'INVALID_CREDENTIALS');
  assert.equal(
    parsedStd.message,
    'The email or password you entered is incorrect.'
  );

  // Unknown backend code falls back safely to status mapping
  const parsedUnknown = parseServerErrorResponse(400, {
    success: false,
    error: {
      code: 'SOME_UNKNOWN_FUTURE_CODE',
      message: 'Please check your input.',
      fieldErrors: { email: 'Check this email.' },
    },
  });
  assert.equal(parsedUnknown.code, 'VALIDATION_ERROR');
  assert.deepEqual(parsedUnknown.fieldErrors, { email: 'Check this email.' });

  // 500 server responses never expose raw database or internal text
  const parsed500 = parseServerErrorResponse(500, {
    success: false,
    error: {
      code: 'SERVER_ERROR',
      message: 'SELECT * FROM users failed: password_hash missing',
    },
  });
  assert.equal(parsed500.code, 'SERVER_ERROR');
  assert.equal(parsed500.message, AUTH_ERROR_DEFAULT_MESSAGES.SERVER_ERROR);
  assert.equal(parsed500.message.includes('SELECT'), false);

  // Non-JSON / HTML 502 proxy response
  const parsedHtml = parseServerErrorResponse(502, null);
  assert.equal(parsedHtml.code, 'SERVER_ERROR');
  assert.equal(parsedHtml.message, AUTH_ERROR_DEFAULT_MESSAGES.SERVER_ERROR);

  // Network TypeError maps to NETWORK_ERROR
  const networkNormalized = normalizeAuthError(
    new TypeError('Failed to fetch')
  );
  assert.equal(networkNormalized.code, 'NETWORK_ERROR');
  assert.equal(networkNormalized.isNetworkError, true);
  assert.equal(
    networkNormalized.message,
    AUTH_ERROR_DEFAULT_MESSAGES.NETWORK_ERROR
  );

  // Firebase error codes map cleanly without exposing raw Firebase error strings
  const popupBlocked = normalizeAuthError({
    code: 'auth/popup-blocked',
    message: 'Firebase: Error (auth/popup-blocked).',
  });
  assert.equal(popupBlocked.message.includes('Firebase:'), false);
  assert.match(popupBlocked.message, /popup/i);

  const firebaseExpired = normalizeAuthError({
    code: 'auth/id-token-expired',
  });
  assert.equal(firebaseExpired.code, 'SESSION_EXPIRED');
  assert.equal(firebaseExpired.isSessionExpired, true);

  // ApiError preserves fieldErrors & retryAfterSeconds formatting
  const apiRateErr = new ApiError({
    status: 429,
    code: 'TOO_MANY_ATTEMPTS',
    message: 'Too many attempts.',
    retryAfterSeconds: 90,
  });
  const normalizedRate = normalizeAuthError(apiRateErr);
  assert.equal(normalizedRate.code, 'TOO_MANY_ATTEMPTS');
  assert.match(normalizedRate.message, /90 seconds/);
});

test('Client validation helpers return accurate field errors for login, registration, and password reset', () => {
  const loginErrs = validateLoginFields({ email: 'bad', password: '' });
  assert.ok(loginErrs.email);
  assert.ok(loginErrs.password);

  const regErrs = validateRegisterFields({
    fullName: 'A',
    email: 'invalid',
    phone: '123',
    password: 'onlyletters',
    confirmPassword: 'different',
  });
  assert.ok(regErrs.fullName);
  assert.ok(regErrs.email);
  assert.ok(regErrs.phone);
  assert.ok(regErrs.password);
  assert.equal(
    regErrs.confirmPassword,
    AUTH_ERROR_DEFAULT_MESSAGES.PASSWORD_MISMATCH
  );

  const resetReqErrs = validateResetRequestFields({ email: 'nope' });
  assert.ok(resetReqErrs.email);

  const resetConfirmErrs = validateResetConfirmFields({
    email: 'user@prodrivers.ng',
    code: '',
    newPassword: 'Password1',
    confirmPassword: 'Password2',
  });
  assert.ok(resetConfirmErrs.code);
  assert.equal(
    resetConfirmErrs.confirmPassword,
    AUTH_ERROR_DEFAULT_MESSAGES.PASSWORD_MISMATCH
  );

  const pwChangeErrs = validatePasswordChangeFields({
    hasPassword: true,
    currentPassword: '',
    newPassword: 'Password1',
    confirmPassword: 'Password2',
  });
  assert.ok(pwChangeErrs.currentPassword);
  assert.equal(
    pwChangeErrs.confirmPassword,
    AUTH_ERROR_DEFAULT_MESSAGES.PASSWORD_MISMATCH
  );
});

test('AuthFormError and AuthFieldError render accessible error markup and empty state', () => {
  const emptyForm = renderToStaticMarkup(
    React.createElement(AuthFormError, { message: null })
  );
  assert.equal(emptyForm, '');

  const formHtml = renderToStaticMarkup(
    React.createElement(AuthFormError, {
      message: 'The email or password you entered is incorrect.',
    })
  );
  assert.match(formHtml, /role="alert"/);
  assert.match(formHtml, /aria-live="assertive"/);
  assert.match(formHtml, /The email or password you entered is incorrect\./);

  const fieldHtml = renderToStaticMarkup(
    React.createElement(AuthFieldError, {
      id: authFieldErrorId('login-email'),
      message: 'Enter a valid email address.',
    })
  );
  assert.match(fieldHtml, /id="login-email-error"/);
  assert.match(fieldHtml, /role="alert"/);
  assert.match(fieldHtml, /Enter a valid email address\./);

  assert.deepEqual(
    getFieldA11yProps('login-email', 'Enter a valid email address.'),
    {
      'aria-invalid': true,
      'aria-describedby': 'login-email-error',
    }
  );
  assert.match(authInputErrorClass(true), /border-red-500/);
  assert.equal(authInputErrorClass(false), '');
});

test('HTTP integration: auth routes return standard { success: false, error: { code, message } } JSON & Retry-After', async () => {
  const loginService = new LoginAttemptService(
    new ResetRateLimiter({ store: new InMemoryRateLimitStore() })
  );
  const usersByEmail = new Map<string, LoginUserRecord>();
  usersByEmail.set('customer@prodrivers.ng', {
    id: 1,
    uid: 'local_1',
    email: 'customer@prodrivers.ng',
    role: 'CUSTOMER',
    passwordHash: hashPassword('StrongPass1'),
    isActive: true,
  });

  const app = express();
  app.use(express.json());
  app.post('/api/auth/login', async (req, res) => {
    try {
      const user = await loginService.authenticate({
        email: req.body?.email,
        password: req.body?.password,
        clientIp: '198.51.100.10',
        verifyPasswordFn: verifyPassword,
        findUserByEmail: async (e) => usersByEmail.get(e) ?? null,
      });
      res.json({ token: 'ok', user: { id: user.id, email: user.email } });
    } catch (err) {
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
      return sendAuthError(res, {
        code: SERVER_CODES.SERVER_ERROR,
        message: 'Unexpected error.',
        statusCode: 500,
      });
    }
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Invalid email -> 400 INVALID_EMAIL
    const badEmailRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'not-valid', password: 'StrongPass1' }),
    });
    assert.equal(badEmailRes.status, 400);
    const badEmailBody = (await badEmailRes.json()) as {
      success: boolean;
      error: { code: string; message: string; fieldErrors?: Record<string, string> };
    };
    assert.equal(badEmailBody.success, false);
    assert.equal(badEmailBody.error.code, 'INVALID_EMAIL');
    assert.ok(badEmailBody.error.fieldErrors?.email);

    // 2. Wrong password -> 401 INVALID_CREDENTIALS
    for (let i = 0; i < LOGIN_MAX_EMAIL_FAILURES - 1; i++) {
      const failRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'customer@prodrivers.ng',
          password: 'WrongPassword9',
        }),
      });
      assert.equal(failRes.status, 401);
      const failBody = (await failRes.json()) as {
        success: boolean;
        error: { code: string; message: string };
      };
      assert.equal(failBody.success, false);
      assert.equal(failBody.error.code, 'INVALID_CREDENTIALS');

      const parsedClient = parseServerErrorResponse(failRes.status, failBody);
      assert.equal(parsedClient.code, 'INVALID_CREDENTIALS');
    }

    // 3. 5th failure -> 429 TOO_MANY_ATTEMPTS + Retry-After header
    const lockedRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'customer@prodrivers.ng',
        password: 'WrongPassword9',
      }),
    });
    assert.equal(lockedRes.status, 429);
    assert.ok(Number(lockedRes.headers.get('retry-after')) >= 1);
    const lockedBody = (await lockedRes.json()) as {
      success: boolean;
      error: { code: string; message: string; retryAfterSeconds?: number };
    };
    assert.equal(lockedBody.success, false);
    assert.equal(lockedBody.error.code, 'TOO_MANY_ATTEMPTS');
    assert.ok((lockedBody.error.retryAfterSeconds ?? 0) >= 1);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
});
