import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type { Request } from 'express';
import { app } from '../src/server/app.ts';
import type { AuthUser } from '../src/server/auth.ts';
import { AUTH_ERROR_CODES, AuthAppError } from '../src/server/auth-errors.ts';
import { collectExpressRoutes } from '../src/server/docs/openapi.ts';
import { AuthService } from '../src/server/services/auth.service.ts';
import {
  BookingHttpError,
  BookingService,
} from '../src/server/services/booking.service.ts';
import { SESSION_COOKIE_NAME } from '../src/server/sessions.ts';
import {
  validateChangePasswordBody,
  validateProfileUpdateBody,
  validateRegisterBody,
} from '../src/server/validators/auth.validator.ts';
import {
  parseBookingIdParam,
  parseQuoteRequestBody,
  validateCreateBookingBody,
  validateDisputeRequest,
} from '../src/server/validators/booking.validator.ts';

async function withServer<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const addr = srv.address() as AddressInfo;
    return await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

const sampleAuthUser: AuthUser = {
  id: 10,
  uid: 'local_10',
  email: 'customer@example.com',
  fullName: 'Adaeze Obi',
  phone: '+2348000000010',
  role: 'CUSTOMER',
  hasPassword: true,
  isActive: true,
  avatarUrl: null,
  defaultPickupLocation: 'Lekki Phase 1',
  onboardingCompleted: true,
  notificationPrefs: {
    bookingAlerts: true,
    paymentAlerts: true,
    marketingEmails: false,
  },
};

test('1. Extracted Phase 3 Auth and Bookings routes are removed from legacy-api.ts and registered once', () => {
  const legacyPath = path.resolve(
    process.cwd(),
    'src/server/routes/legacy-api.ts'
  );
  const legacySource = fs.readFileSync(legacyPath, 'utf8');

  const extractedSnippets = [
    "app.post('/api/auth/register'",
    "app.post('/api/auth/login'",
    "app.post('/api/auth/firebase-sync'",
    "app.post('/api/auth/admin-bootstrap'",
    "app.post('/api/auth/password-reset/request'",
    "app.post('/api/auth/password-reset/confirm'",
    "app.get('/api/auth/me'",
    "app.post('/api/auth/logout'",
    "app.post('/api/auth/logout-all'",
    "app.post('/api/auth/session/rotate'",
    "app.patch('/api/auth/me'",
    "app.post('/api/auth/me/password'",
    "app.post('/api/auth/me/deactivate'",
    "app.post('/api/pricing/quote'",
    "app.post('/api/bookings'",
    "app.get('/api/bookings'",
    "app.get('/api/bookings/:id'",
    "app.post('/api/bookings/:id/cancel'",
    "app.post('/api/bookings/:id/dispute'",
  ];

  for (const snippet of extractedSnippets) {
    assert.equal(
      legacySource.includes(snippet),
      false,
      `legacy-api.ts still contains extracted handler: ${snippet}`
    );
  }

  const adminServiceSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/server/services/admin.service.ts'),
    'utf8'
  );
  assert.equal(
    adminServiceSource.includes("from './auth.service.ts'"),
    true,
    'admin.service.ts should reuse shared adminBootstrapService from auth.service.ts'
  );

  const discovered = collectExpressRoutes(app).map(
    (r) => `${r.method.toUpperCase()} ${r.openApiPath}`
  );
  const expected = [
    'POST /api/auth/register',
    'POST /api/auth/login',
    'POST /api/auth/firebase-sync',
    'POST /api/auth/admin-bootstrap',
    'POST /api/auth/password-reset/request',
    'POST /api/auth/password-reset/confirm',
    'GET /api/auth/me',
    'POST /api/auth/logout',
    'POST /api/auth/logout-all',
    'POST /api/auth/session/rotate',
    'PATCH /api/auth/me',
    'POST /api/auth/me/password',
    'POST /api/auth/me/deactivate',
    'POST /api/pricing/quote',
    'POST /api/bookings',
    'GET /api/bookings',
    'GET /api/bookings/{id}',
    'POST /api/bookings/{id}/cancel',
    'POST /api/bookings/{id}/dispute',
    'POST /api/bookings/{id}/review',
  ];

  for (const route of expected) {
    assert.ok(discovered.includes(route), `Missing modular route: ${route}`);
  }
});

test('2. Auth validators enforce ADMIN registration block, password strength, email format, and safe avatar rules', () => {
  assert.throws(
    () =>
      validateRegisterBody({
        email: 'bad-email',
        password: 'Password1',
        fullName: 'Adaeze Obi',
      }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === AUTH_ERROR_CODES.INVALID_EMAIL &&
      err.statusCode === 400
  );

  assert.throws(
    () =>
      validateRegisterBody({
        email: 'user@example.com',
        password: 'Password1',
        confirmPassword: 'Password2',
        fullName: 'Adaeze Obi',
      }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === AUTH_ERROR_CODES.PASSWORD_MISMATCH &&
      err.statusCode === 400
  );

  assert.throws(
    () =>
      validateRegisterBody({
        email: 'admin@example.com',
        password: 'Password1',
        fullName: 'Admin Candidate',
        role: 'ADMIN',
      }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === AUTH_ERROR_CODES.FORBIDDEN &&
      err.statusCode === 403
  );

  assert.throws(
    () =>
      validateProfileUpdateBody(
        { avatarUrl: 'javascript:alert(1)' },
        sampleAuthUser
      ),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === AUTH_ERROR_CODES.VALIDATION_ERROR &&
      err.statusCode === 400
  );

  const updatedProfile = validateProfileUpdateBody(
    {
      fullName: '  Adaeze N. Obi  ',
      notificationPrefs: { marketingEmails: true },
    },
    sampleAuthUser
  );
  assert.equal(updatedProfile.fullName, 'Adaeze N. Obi');
  assert.deepEqual(updatedProfile.notificationPrefs, {
    bookingAlerts: true,
    paymentAlerts: true,
    marketingEmails: true,
  });

  assert.throws(
    () =>
      validateChangePasswordBody({
        currentPassword: 'Password1',
        newPassword: 'short',
      }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === AUTH_ERROR_CODES.WEAK_PASSWORD &&
      err.statusCode === 400
  );
});

test('3. AuthService enforces CSRF on cookie logout and blocks ADMIN self-deactivation', async () => {
  const service = new AuthService();

  await assert.rejects(
    () =>
      service.logout({
        rawCookie: 'session_cookie_value',
        hasBearer: false,
        csrfValid: false,
      }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === AUTH_ERROR_CODES.FORBIDDEN &&
      err.statusCode === 403
  );

  const bearerLogout = await service.logout({
    rawCookie: null,
    hasBearer: true,
    csrfValid: false,
  });
  assert.equal(bearerLogout.success, true);

  await assert.rejects(
    () =>
      service.deactivateAccount({
        authUser: { ...sampleAuthUser, role: 'ADMIN' },
        password: 'Password1',
        clientIp: '127.0.0.1',
      }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === AUTH_ERROR_CODES.FORBIDDEN &&
      err.statusCode === 403
  );
});

test('4. Booking validators and service enforce ownership, partner PII redaction, cancellation status, and dispute rules', async () => {
  assert.deepEqual(validateCreateBookingBody({}), {
    ok: false,
    status: 400,
    error:
      'Pickup date, pickup location, and customer contact details are required.',
    code: 'MISSING_REQUIRED_FIELDS',
  });

  const parsedBooking = validateCreateBookingBody({
    driverId: '4',
    vehicleId: '',
    durationCount: '',
    startDateIso: '2026-12-20T10:00:00.000Z',
    pickupLocation: 'Victoria Island, Lagos',
    customerName: 'Adaeze Obi',
    customerPhone: '+2348000000010',
    customerEmail: 'adaeze@example.com',
  });
  assert.equal(parsedBooking.ok, true);
  if (parsedBooking.ok) {
    assert.equal(parsedBooking.data.driverId, 4);
    assert.equal(parsedBooking.data.vehicleId, null);
    assert.equal(parsedBooking.data.durationCount, 1);
  }

  assert.deepEqual(parseQuoteRequestBody({ driverId: '2', durationCount: '' }), {
    driverId: 2,
    vehicleId: null,
    serviceType: 'DRIVER_HIRE',
    rentalOption: 'CHAUFFEUR',
    durationUnit: 'DAILY',
    durationCount: 1,
  });

  assert.deepEqual(parseBookingIdParam('abc'), {
    ok: false,
    status: 400,
    error: 'Invalid booking ID.',
  });

  assert.deepEqual(
    validateDisputeRequest({
      params: { id: '5' },
      body: { reason: 'bad' },
    } as unknown as Request),
    { ok: false, status: 400, error: 'Please describe the issue.' }
  );

  assert.deepEqual(
    validateDisputeRequest({
      params: { id: 'abc' },
      body: { reason: 'Driver arrived 2 hours late.' },
    } as unknown as Request),
    { ok: false, status: 404, error: 'Booking not found.' }
  );

  const fakeRepo = {
    async findById(id: number) {
      if (id === 50) {
        return {
          id: 50,
          bookingCode: 'PD-50',
          customerId: 10,
          driverId: 7,
          vehicleId: null,
          status: 'AWAITING_PAYMENT',
          customerEmail: 'customer@example.com',
          customerPhone: '+2348000000010',
        };
      }
      if (id === 51) {
        return {
          id: 51,
          bookingCode: 'PD-51',
          customerId: 10,
          driverId: 7,
          vehicleId: null,
          status: 'COMPLETED',
          customerEmail: 'customer@example.com',
          customerPhone: '+2348000000010',
        };
      }
      return null;
    },
    async findDriverOwnerUserId(driverId: number) {
      return driverId === 7 ? 20 : null;
    },
    async findVehicleOwnerUserId() {
      return null;
    },
    async findBookingDetailRelations() {
      return {
        statusLogs: [],
        bookingPayments: [],
        assignedDriver: null,
        assignedVehicle: null,
      };
    },
  };

  const service = new BookingService(fakeRepo as never);

  await assert.rejects(
    () => service.getBookingDetail(50, { ...sampleAuthUser, id: 999 }),
    (err: unknown) =>
      err instanceof BookingHttpError &&
      err.statusCode === 403 &&
      err.message === 'Access denied for this booking.'
  );

  const partnerViewPending = await service.getBookingDetail(50, {
    ...sampleAuthUser,
    id: 20,
    role: 'DRIVER',
  });
  assert.equal(partnerViewPending.booking.customerEmail, '');
  assert.equal(
    partnerViewPending.booking.customerPhone,
    'Shared on confirmation'
  );

  const partnerViewCompleted = await service.getBookingDetail(51, {
    ...sampleAuthUser,
    id: 20,
    role: 'DRIVER',
  });
  assert.equal(partnerViewCompleted.booking.customerEmail, '');
  assert.equal(partnerViewCompleted.booking.customerPhone, '+2348000000010');

  await assert.rejects(
    () => service.cancelBooking(51, 10),
    (err: unknown) =>
      err instanceof BookingHttpError &&
      err.statusCode === 400 &&
      err.message === 'Bookings in COMPLETED status cannot be cancelled.'
  );
});

test('5. Live HTTP routes preserve auth enforcement, CSRF rejection, and admin registration block', async () => {
  await withServer(async (baseUrl) => {
    const protectedEndpoints: Array<{
      method: string;
      path: string;
      body?: unknown;
    }> = [
      { method: 'GET', path: '/api/auth/me' },
      { method: 'PATCH', path: '/api/auth/me', body: { fullName: 'Test User' } },
      { method: 'POST', path: '/api/auth/me/password', body: {} },
      { method: 'POST', path: '/api/auth/me/deactivate', body: {} },
      { method: 'POST', path: '/api/auth/session/rotate' },
      { method: 'POST', path: '/api/auth/logout-all' },
      { method: 'POST', path: '/api/auth/firebase-sync', body: {} },
      { method: 'POST', path: '/api/auth/admin-bootstrap', body: {} },
      { method: 'POST', path: '/api/bookings', body: {} },
      { method: 'GET', path: '/api/bookings' },
      { method: 'GET', path: '/api/bookings/1' },
      { method: 'POST', path: '/api/bookings/1/cancel' },
      { method: 'POST', path: '/api/bookings/1/dispute', body: {} },
      { method: 'POST', path: '/api/bookings/1/review', body: {} },
    ];

    for (const check of protectedEndpoints) {
      const res = await fetch(`${baseUrl}${check.path}`, {
        method: check.method,
        headers: check.body ? { 'content-type': 'application/json' } : undefined,
        body: check.body ? JSON.stringify(check.body) : undefined,
      });
      assert.equal(
        res.status,
        401,
        `Expected 401 for unauthenticated ${check.method} ${check.path}, got ${res.status}`
      );
    }

    const adminRegisterRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: `blocked-admin-${Date.now()}@example.com`,
        password: 'Password123',
        fullName: 'Blocked Admin',
        role: 'ADMIN',
      }),
    });
    assert.equal(adminRegisterRes.status, 403);
    const adminBody = (await adminRegisterRes.json()) as {
      success: boolean;
      error: { code: string };
    };
    assert.equal(adminBody.success, false);
    assert.equal(adminBody.error.code, 'FORBIDDEN');

    const csrfLogoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=forged_cookie_value`,
        origin: 'https://evil-site.example',
      },
    });
    assert.equal(csrfLogoutRes.status, 403);

    const badQuoteRes = await fetch(`${baseUrl}/api/pricing/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        serviceType: 'DRIVER_HIRE',
        durationUnit: 'DAILY',
        durationCount: 0,
      }),
    });
    assert.equal(badQuoteRes.status, 400);
  });
});
