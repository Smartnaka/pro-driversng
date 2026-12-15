import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type { Request } from 'express';
import { app } from '../src/server/app.ts';
import { collectExpressRoutes } from '../src/server/docs/openapi.ts';
import {
  NotificationService,
  NotificationServiceError,
} from '../src/server/services/notification.service.ts';
import {
  ReviewService,
  ReviewServiceError,
} from '../src/server/services/review.service.ts';
import { SystemService } from '../src/server/services/system.service.ts';
import { parseNotificationIdParam } from '../src/server/validators/notification.validator.ts';
import { validateCreateReviewRequest } from '../src/server/validators/review.validator.ts';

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

test('1. Extracted Phase 2 routes are registered once and removed from legacy-api.ts', () => {
  const legacyPath = path.resolve(
    process.cwd(),
    'src/server/routes/legacy-api.ts'
  );
  const legacySource = fs.readFileSync(legacyPath, 'utf8');

  const extractedPatterns = [
    "app.get('/api/health'",
    "app.get('/api/config'",
    "app.get('/api/notifications'",
    "app.patch('/api/notifications/:id/read'",
    "app.post('/api/notifications/read-all'",
    "app.get('/api/reviews/public'",
    "app.post('/api/bookings/:id/review'",
    "app.post('/api/payments/initialize'",
    "app.post('/api/payments/verify'",
    "app.post('/api/payments/webhook/paystack'",
    "app.get('/api/payments/my'",
  ];

  for (const snippet of extractedPatterns) {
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
    adminServiceSource.includes("from './payment.service.ts'"),
    true,
    'admin.service.ts should reuse shared paymentLifecycle singleton from payment.service.ts'
  );

  const discovered = collectExpressRoutes(app).map(
    (r) => `${r.method.toUpperCase()} ${r.openApiPath}`
  );
  const expected = [
    'GET /api/health',
    'GET /api/config',
    'GET /api/notifications',
    'PATCH /api/notifications/{id}/read',
    'POST /api/notifications/read-all',
    'GET /api/reviews/public',
    'POST /api/bookings/{id}/review',
    'POST /api/payments/initialize',
    'POST /api/payments/verify',
    'POST /api/payments/webhook/paystack',
    'GET /api/payments/my',
  ];

  for (const route of expected) {
    assert.ok(discovered.includes(route), `Missing modular route: ${route}`);
  }
});

test('2. System endpoints return expected health and config payloads', async () => {
  const sys = new SystemService();
  assert.deepEqual(sys.getHealthStatus(), {
    status: 'ok',
    service: 'prodrivers-api',
  });

  await withServer(async (baseUrl) => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), {
      status: 'ok',
      service: 'prodrivers-api',
    });

    const configRes = await fetch(`${baseUrl}/api/config`);
    assert.equal(configRes.status, 200);
    const configBody = (await configRes.json()) as Record<string, unknown>;
    assert.equal(typeof configBody.paystackConfigured, 'boolean');
    assert.equal(typeof configBody.paystackPublicKey, 'string');
    assert.equal(typeof configBody.sandboxModeEnabled, 'boolean');
    assert.equal(typeof configBody.mapsApiKeyConfigured, 'boolean');
    assert.equal(typeof configBody.commissionRatePct, 'number');
    assert.equal(configBody.currency, 'NGN');
  });
});

test('3. Protected notifications, payments, and review endpoints enforce authentication', async () => {
  await withServer(async (baseUrl) => {
    const checks: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'GET', path: '/api/notifications' },
      { method: 'PATCH', path: '/api/notifications/1/read' },
      { method: 'POST', path: '/api/notifications/read-all' },
      {
        method: 'POST',
        path: '/api/bookings/1/review',
        body: { rating: 5, comment: 'Smooth ride.' },
      },
      {
        method: 'POST',
        path: '/api/payments/initialize',
        body: { bookingId: 1 },
      },
      {
        method: 'POST',
        path: '/api/payments/verify',
        body: { reference: 'ref_123' },
      },
      { method: 'GET', path: '/api/payments/my' },
    ];

    for (const check of checks) {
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
  });
});

test('4. Notification validator and service preserve unread counts and ownership errors', async () => {
  assert.deepEqual(parseNotificationIdParam('0'), {
    ok: false,
    status: 400,
    error: 'Invalid notification ID.',
  });
  assert.deepEqual(parseNotificationIdParam('abc'), {
    ok: false,
    status: 400,
    error: 'Invalid notification ID.',
  });
  assert.deepEqual(parseNotificationIdParam('42'), {
    ok: true,
    id: 42,
  });

  const fakeRepo = {
    async findByUserId() {
      return [
        { id: 1, userId: 7, isRead: false, message: 'A' },
        { id: 2, userId: 7, isRead: true, message: 'B' },
        { id: 3, userId: 7, isRead: false, message: 'C' },
      ];
    },
    async markAsRead(id: number, userId: number) {
      if (id === 1 && userId === 7) {
        return { id: 1, userId: 7, isRead: true, message: 'A' };
      }
      return null;
    },
    async markAllAsRead() {},
  };

  const service = new NotificationService(fakeRepo as never);
  const listResult = await service.listUserNotifications(7);
  assert.equal(listResult.unreadCount, 2);
  assert.equal(listResult.notifications.length, 3);

  const readResult = await service.markNotificationRead(1, 7);
  assert.equal(readResult.notification.isRead, true);

  await assert.rejects(
    () => service.markNotificationRead(1, 999),
    (err: unknown) =>
      err instanceof NotificationServiceError &&
      err.statusCode === 404 &&
      err.message === 'Notification not found.'
  );

  assert.deepEqual(await service.markAllNotificationsRead(7), {
    success: true,
  });
});

test('5. Review validator, service, and public reviews endpoint preserve business rules', async () => {
  const shortComment = validateCreateReviewRequest({
    params: { id: '5' },
    body: { rating: 5, comment: 'ok' },
  } as unknown as Request);
  assert.deepEqual(shortComment, {
    ok: false,
    status: 400,
    error: 'Please enter a short review comment.',
  });

  const invalidBookingId = validateCreateReviewRequest({
    params: { id: 'not-a-number' },
    body: { rating: 99, comment: 'Great driver!' },
  } as unknown as Request);
  assert.deepEqual(invalidBookingId, {
    ok: false,
    status: 404,
    error: 'Booking not found.',
  });

  const valid = validateCreateReviewRequest({
    params: { id: '12' },
    body: { rating: 99, comment: 'Punctual and courteous.' },
  } as unknown as Request);
  assert.deepEqual(valid, {
    ok: true,
    data: { bookingId: 12, rating: 5, comment: 'Punctual and courteous.' },
  });

  let createdInput: unknown = null;
  const fakeRepo = {
    async findPublicReviews() {
      return [];
    },
    async findBookingById(bookingId: number) {
      if (bookingId === 10) {
        return {
          id: 10,
          customerId: 1,
          driverId: 2,
          vehicleId: null,
          status: 'PENDING',
        };
      }
      if (bookingId === 11 || bookingId === 12) {
        return {
          id: bookingId,
          customerId: 1,
          driverId: 2,
          vehicleId: 3,
          status: 'COMPLETED',
        };
      }
      return null;
    },
    async findExistingReviewIdByBookingId(bookingId: number) {
      return bookingId === 11 ? 99 : null;
    },
    async createReviewAndUpdateDriverRating(input: unknown) {
      createdInput = input;
      return { id: 101, ...(input as object) };
    },
  };

  const service = new ReviewService(fakeRepo as never);

  await assert.rejects(
    () =>
      service.createBookingReview({
        bookingId: 10,
        customerId: 999,
        rating: 5,
        comment: 'Great!',
      }),
    (err: unknown) =>
      err instanceof ReviewServiceError &&
      err.statusCode === 404 &&
      err.message === 'Booking not found.'
  );

  await assert.rejects(
    () =>
      service.createBookingReview({
        bookingId: 10,
        customerId: 1,
        rating: 5,
        comment: 'Great!',
      }),
    (err: unknown) =>
      err instanceof ReviewServiceError &&
      err.statusCode === 400 &&
      err.message === 'You can review a booking once it is completed.'
  );

  await assert.rejects(
    () =>
      service.createBookingReview({
        bookingId: 11,
        customerId: 1,
        rating: 5,
        comment: 'Great!',
      }),
    (err: unknown) =>
      err instanceof ReviewServiceError &&
      err.statusCode === 409 &&
      err.message === 'You have already reviewed this trip.'
  );

  const created = await service.createBookingReview({
    bookingId: 12,
    customerId: 1,
    rating: 5,
    comment: 'Excellent service.',
  });
  assert.ok(created.review);
  assert.ok(createdInput);

  await withServer(async (baseUrl) => {
    const publicRes = await fetch(`${baseUrl}/api/reviews/public`);
    assert.equal(publicRes.status, 200);
    const body = (await publicRes.json()) as { reviews: unknown[] };
    assert.ok(Array.isArray(body.reviews));
  });
});

test('6. Modular Paystack webhook route verifies raw-body HMAC-SHA512 signature before processing', async () => {
  const prevSecret = process.env.PAYSTACK_SECRET_KEY;
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_phase2_modular_webhook';

  try {
    await withServer(async (baseUrl) => {
      const payload = JSON.stringify({
        event: 'charge.success',
        data: { reference: 'nonexistent_ref_for_sig_check' },
      });

      const invalidSigRes = await fetch(
        `${baseUrl}/api/payments/webhook/paystack`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-paystack-signature': 'invalid-hmac',
          },
          body: payload,
        }
      );
      assert.equal(invalidSigRes.status, 401);

      const validSig = crypto
        .createHmac('sha512', process.env.PAYSTACK_SECRET_KEY!)
        .update(payload)
        .digest('hex');

      const validSigRes = await fetch(
        `${baseUrl}/api/payments/webhook/paystack`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-paystack-signature': validSig,
          },
          body: payload,
        }
      );
      assert.equal(validSigRes.status, 200);
      const validBody = (await validSigRes.json()) as { received: boolean };
      assert.equal(validBody.received, true);
    });
  } finally {
    if (prevSecret === undefined) {
      delete process.env.PAYSTACK_SECRET_KEY;
    } else {
      process.env.PAYSTACK_SECRET_KEY = prevSecret;
    }
  }
});
