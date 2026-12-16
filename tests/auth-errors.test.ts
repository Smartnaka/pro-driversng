import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { hashPassword, verifyPassword } from 'better-auth/crypto';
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
import type { AuthUser } from '../src/server/auth.ts';
import {
  AUTH_ERROR_CODES as SERVER_CODES,
  AuthAppError,
  buildAuthErrorPayload,
  sendAuthError,
} from '../src/server/auth-errors.ts';
import { RateLimitError } from '../src/server/rate-limit.ts';
import {
  validatePartnerRoleBody,
  validateProfileUpdateBody,
  validateSetPasswordBody,
} from '../src/server/validators/auth.validator.ts';

const sampleUser: AuthUser = {
  id: 1,
  email: 'rider@prodrivers.ng',
  emailVerified: true,
  fullName: 'Adaeze Okafor',
  phone: '+2348000000001',
  role: 'CUSTOMER',
  avatarUrl: null,
  defaultPickupLocation: null,
  onboardingCompleted: false,
  notificationPrefs: {
    bookingAlerts: true,
    paymentAlerts: true,
    marketingEmails: false,
  },
  hasPassword: true,
  isActive: true,
};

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

test('Better Auth password crypto hashes and verifies securely with random salts', async () => {
  const hash1 = await hashPassword('StrongPass123!');
  const hash2 = await hashPassword('StrongPass123!');
  assert.notEqual(hash1, 'StrongPass123!');
  assert.notEqual(hash1, hash2);
  assert.equal(await verifyPassword({ hash: hash1, password: 'StrongPass123!' }), true);
  assert.equal(await verifyPassword({ hash: hash1, password: 'WrongPassword1!' }), false);
});

test('Server account validators produce structured AuthAppError codes and fieldErrors', () => {
  assert.throws(
    () => validatePartnerRoleBody({ role: 'ADMIN' }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === 'FORBIDDEN' &&
      err.statusCode === 403
  );

  assert.throws(
    () => validatePartnerRoleBody({ role: 'SUPERUSER' }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === 'VALIDATION_ERROR' &&
      err.statusCode === 400 &&
      Boolean(err.fieldErrors?.role)
  );

  assert.throws(
    () => validateProfileUpdateBody({ email: 'not-an-email' }, sampleUser),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === 'INVALID_EMAIL' &&
      err.statusCode === 400 &&
      Boolean(err.fieldErrors?.email)
  );

  assert.throws(
    () => validateSetPasswordBody({ newPassword: 'short' }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === 'WEAK_PASSWORD' &&
      err.statusCode === 400 &&
      Boolean(err.fieldErrors?.newPassword)
  );

  assert.throws(
    () =>
      validateSetPasswordBody({
        newPassword: 'ValidPassword1',
        confirmPassword: 'DifferentPassword2',
      }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === 'PASSWORD_MISMATCH' &&
      err.statusCode === 400 &&
      Boolean(err.fieldErrors?.confirmPassword)
  );
});

test('Frontend error parser and normalizeAuthError handle standard envelopes, network failures, 500s, and Better Auth codes', () => {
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

  // 500 server responses never expose raw SQL or internal text
  const parsed500 = parseServerErrorResponse(500, {
    success: false,
    error: {
      code: 'SERVER_ERROR',
      message: 'SELECT * FROM users failed: column missing',
    },
  });
  assert.equal(parsed500.code, 'SERVER_ERROR');
  assert.equal(parsed500.message, AUTH_ERROR_DEFAULT_MESSAGES.SERVER_ERROR);
  assert.equal(parsed500.message.includes('SELECT'), false);

  const parsedHtml = parseServerErrorResponse(502, null);
  assert.equal(parsedHtml.code, 'SERVER_ERROR');
  assert.equal(parsedHtml.message, AUTH_ERROR_DEFAULT_MESSAGES.SERVER_ERROR);

  const networkNormalized = normalizeAuthError(
    new TypeError('Failed to fetch')
  );
  assert.equal(networkNormalized.code, 'NETWORK_ERROR');
  assert.equal(networkNormalized.isNetworkError, true);

  // Better Auth error code mappings
  assert.equal(
    normalizeAuthError({ code: 'INVALID_EMAIL_OR_PASSWORD' }).code,
    'INVALID_CREDENTIALS'
  );
  assert.equal(
    normalizeAuthError({ code: 'USER_ALREADY_EXISTS' }).code,
    'EMAIL_ALREADY_EXISTS'
  );
  assert.equal(
    normalizeAuthError({ code: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL' }).code,
    'EMAIL_ALREADY_EXISTS'
  );
  assert.equal(
    normalizeAuthError({ code: 'PASSWORD_TOO_SHORT' }).code,
    'WEAK_PASSWORD'
  );
  assert.equal(
    normalizeAuthError({ code: 'INVALID_TOKEN' }).code,
    'INVALID_RESET_TOKEN'
  );
  assert.equal(
    normalizeAuthError({ code: 'TOKEN_EXPIRED' }).code,
    'RESET_TOKEN_EXPIRED'
  );
  assert.equal(
    normalizeAuthError({ code: 'TOO_MANY_REQUESTS' }).code,
    'TOO_MANY_ATTEMPTS'
  );
  const expiredSession = normalizeAuthError({ code: 'SESSION_EXPIRED' });
  assert.equal(expiredSession.code, 'SESSION_EXPIRED');
  assert.equal(expiredSession.isSessionExpired, true);

  const forbiddenCreate = normalizeAuthError({
    code: 'FAILED_TO_CREATE_USER',
    status: 403,
    message: 'Administrator accounts cannot be created via public registration.',
  });
  assert.equal(forbiddenCreate.code, 'FORBIDDEN');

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
    token: '',
    newPassword: 'Password1',
    confirmPassword: 'Password2',
  });
  assert.ok(resetConfirmErrs.token);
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

test('HTTP integration: sendAuthError formats standard envelope with fieldErrors and Retry-After', async () => {
  const app = express();
  app.use(express.json());
  app.post('/api/account/partner-role', (req, res) => {
    try {
      if (req.header('x-simulate-rate-limit') === '1') {
        throw new RateLimitError('Too many attempts.', 45);
      }
      const role = validatePartnerRoleBody(req.body);
      res.json({ role });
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
    const badRoleRes = await fetch(`${baseUrl}/api/account/partner-role`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'INVALID' }),
    });
    assert.equal(badRoleRes.status, 400);
    const badRoleBody = (await badRoleRes.json()) as {
      success: boolean;
      error: { code: string; fieldErrors?: Record<string, string> };
    };
    assert.equal(badRoleBody.success, false);
    assert.equal(badRoleBody.error.code, 'VALIDATION_ERROR');
    assert.ok(badRoleBody.error.fieldErrors?.role);

    const adminRoleRes = await fetch(`${baseUrl}/api/account/partner-role`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'ADMIN' }),
    });
    assert.equal(adminRoleRes.status, 403);
    const parsedAdmin = parseServerErrorResponse(
      adminRoleRes.status,
      await adminRoleRes.json()
    );
    assert.equal(parsedAdmin.code, 'FORBIDDEN');

    const rateRes = await fetch(`${baseUrl}/api/account/partner-role`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-simulate-rate-limit': '1',
      },
      body: JSON.stringify({ role: 'DRIVER' }),
    });
    assert.equal(rateRes.status, 429);
    assert.equal(Number(rateRes.headers.get('retry-after')), 45);
    const rateBody = (await rateRes.json()) as {
      success: boolean;
      error: { code: string; retryAfterSeconds?: number };
    };
    assert.equal(rateBody.success, false);
    assert.equal(rateBody.error.code, 'TOO_MANY_ATTEMPTS');
    assert.equal(rateBody.error.retryAfterSeconds, 45);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
});
