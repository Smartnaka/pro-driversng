import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { app } from '../src/server/app.ts';
import { BookingServiceError } from '../src/server/bookings.ts';
import { collectExpressRoutes } from '../src/server/docs/openapi.ts';
import {
  AdminHttpError,
  AdminService,
} from '../src/server/services/admin.service.ts';
import {
  validateAdminApproveVehicleRequest,
  validateAdminRefundBookingRequest,
  validateAdminUpdateBookingRequest,
  validateAdminUpdateUserRequest,
  validateAdminVerifyEntityRequest,
  validateCommissionRateBody,
  validateDeactivateBootstrapBody,
} from '../src/server/validators/admin.validator.ts';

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

test('1. All /api/admin/* routes are extracted from legacy-api.ts, server.ts < 120 lines, and all API routes are registered exactly once', () => {
  const legacySource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/server/routes/legacy-api.ts'),
    'utf8'
  );
  assert.equal(/\bapp\.(use|get|post|patch|put|delete)\s*\(/.test(legacySource), false);
  assert.equal(legacySource.includes('/api/admin'), false);

  const routesIndexSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/server/routes/index.ts'),
    'utf8'
  );
  assert.equal(routesIndexSource.includes("app.use('/api/admin', createAdminRouter())"), true);
  assert.equal(routesIndexSource.includes('registerLegacyApiRoutes'), false);

  const serverSource = fs.readFileSync(
    path.resolve(process.cwd(), 'server.ts'),
    'utf8'
  );
  const serverLineCount = serverSource.trimEnd().split('\n').length;
  assert.ok(
    serverLineCount < 120,
    `Expected server.ts to be under 120 lines, found ${serverLineCount}`
  );

  const discovered = collectExpressRoutes(app).map(
    (r) => `${r.method.toUpperCase()} ${r.openApiPath}`
  );
  const counts = new Map<string, number>();
  for (const route of discovered) {
    counts.set(route, (counts.get(route) ?? 0) + 1);
  }
  const duplicates = [...counts.entries()].filter(([, n]) => n > 1);
  assert.deepEqual(
    duplicates,
    [],
    `Duplicate API routes detected: ${JSON.stringify(duplicates)}`
  );

  const expectedAdminRoutes = [
    'GET /api/admin/overview',
    'POST /api/admin/drivers/{id}/verify',
    'POST /api/admin/owners/{id}/verify',
    'POST /api/admin/vehicles/{id}/approve',
    'PATCH /api/admin/bookings/{id}',
    'POST /api/admin/bookings/{id}/refund',
    'PATCH /api/admin/users/{id}',
    'GET /api/admin/bootstrap/status',
    'POST /api/admin/bootstrap/deactivate',
    'GET /api/admin/audit-logs',
    'PATCH /api/admin/settings/commission',
  ];

  for (const route of expectedAdminRoutes) {
    assert.ok(discovered.includes(route), `Missing modular admin route: ${route}`);
  }
});

test('2. Admin validators enforce IDs, status transitions/codes, commission bounds, and body sanitization', () => {
  assert.deepEqual(validateAdminVerifyEntityRequest('abc', { status: 'VERIFIED' }, 'driver'), {
    ok: false,
    status: 400,
    error: 'Invalid driver ID.',
  });
  assert.deepEqual(validateAdminVerifyEntityRequest('3', { status: 'BOGUS' }, 'owner'), {
    ok: false,
    status: 400,
    error: 'Invalid verification status.',
  });
  assert.deepEqual(validateAdminVerifyEntityRequest('3', { status: 'verified' }, 'driver'), {
    ok: true,
    id: 3,
    status: 'VERIFIED',
  });

  assert.deepEqual(validateAdminApproveVehicleRequest('0', { status: 'APPROVED' }), {
    ok: false,
    status: 400,
    error: 'Invalid vehicle ID.',
  });
  assert.deepEqual(validateAdminApproveVehicleRequest('5', { status: 'VERIFIED' }), {
    ok: false,
    status: 400,
    error: 'Invalid approval status.',
  });
  assert.deepEqual(validateAdminApproveVehicleRequest('5', { status: 'approved' }), {
    ok: true,
    id: 5,
    status: 'APPROVED',
  });

  assert.deepEqual(validateAdminUpdateBookingRequest('bad', {}), {
    ok: false,
    status: 400,
    error: 'Invalid booking ID.',
  });
  assert.deepEqual(
    validateAdminUpdateBookingRequest('12', { status: 'UNKNOWN' }),
    {
      ok: false,
      status: 400,
      error: 'Invalid booking status "UNKNOWN".',
      code: 'INVALID_BOOKING_STATUS',
    }
  );
  assert.deepEqual(
    validateAdminUpdateBookingRequest('12', { disputeStatus: 'INVALID' }),
    {
      ok: false,
      status: 400,
      error: 'Invalid dispute status "INVALID".',
      code: 'INVALID_DISPUTE_STATUS',
    }
  );
  assert.deepEqual(
    validateAdminUpdateBookingRequest('12', {
      status: 'confirmed',
      disputeStatus: 'resolved',
      note: '  Cleared by support  ',
    }),
    {
      ok: true,
      bookingId: 12,
      normalizedStatus: 'CONFIRMED',
      normalizedDispute: 'RESOLVED',
      note: 'Cleared by support',
    }
  );

  assert.deepEqual(validateAdminRefundBookingRequest('9', { resolveDispute: true }), {
    ok: true,
    bookingId: 9,
    reason: 'Admin refund',
    resolveDispute: true,
  });

  assert.deepEqual(
    validateAdminUpdateUserRequest('4', { isActive: false, role: 'INVALID_ROLE' }),
    {
      ok: true,
      userId: 4,
      isActive: false,
      role: undefined,
    }
  );
  assert.deepEqual(validateDeactivateBootstrapBody({ reason: 'Completed setup' }), {
    reason: 'Completed setup',
  });

  assert.deepEqual(validateCommissionRateBody({ commissionRatePct: '' }), {
    ok: false,
    status: 400,
    error: 'Commission rate must be between 0% and 40%.',
  });
  assert.deepEqual(validateCommissionRateBody({ commissionRatePct: 45 }), {
    ok: false,
    status: 400,
    error: 'Commission rate must be between 0% and 40%.',
  });
  assert.deepEqual(validateCommissionRateBody({ commissionRatePct: -1 }), {
    ok: false,
    status: 400,
    error: 'Commission rate must be between 0% and 40%.',
  });
  assert.deepEqual(validateCommissionRateBody({ commissionRatePct: 12.5 }), {
    ok: true,
    commissionRatePct: 12.5,
  });
});

test('3. AdminService preserves overview sanitization, verification gates, booking/refund flows, session revocation, and audit logging', async () => {
  const revokedCalls: Array<{ userId: number; reason: string }> = [];
  const auditRoleChanges: Array<{
    fromRole: string;
    toRole: string;
    targetUserId: number;
  }> = [];
  let savedCommission: number | null = null;
  let refundShouldSucceed = false;

  const fakeRepo = {
    async getOverviewSnapshot() {
      return {
        totalCustomers: 10,
        registeredDrivers: 2,
        registeredVehicles: 3,
        totalBookings: 4,
        grossRevenueNgn: 250000,
        pendingDrivers: [{ id: 1, fullName: 'Pending Driver' }],
        allDrivers: [{ id: 1, fullName: 'Pending Driver' }],
        driverDocRows: [
          {
            id: 99,
            driverId: 1,
            docType: 'DRIVERS_LICENSE',
            documentNumber: 'DL-99887766',
            fileUrl: `data:image/png;base64,${Buffer.from([
              0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00,
              0x0d,
            ]).toString('base64')}`,
            status: 'PENDING',
            verifiedAt: null,
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
          },
        ],
        allOwners: [
          { id: 7, verificationStatus: 'PENDING', companyName: 'Lagos Fleet' },
          { id: 8, verificationStatus: 'VERIFIED', companyName: 'Ikoyi Motors' },
        ],
        pendingVehicles: [],
        allVehicles: [],
        recentBookings: [],
        allUsers: [],
      };
    },
    async verifyDriverTransactional(id: number, status: string) {
      return id === 1 ? { id: 1, verificationStatus: status } : null;
    },
    async verifyOwnerTransactional(id: number, status: string) {
      return id === 7 ? { id: 7, verificationStatus: status } : null;
    },
    async findVehicleById(id: number) {
      if (id === 10) return { id: 10, ownerId: 7 };
      if (id === 11) return { id: 11, ownerId: 8 };
      return null;
    },
    async findOwnerById(id: number) {
      if (id === 7) return { id: 7, userId: 70, verificationStatus: 'PENDING' };
      if (id === 8) return { id: 8, userId: 80, verificationStatus: 'VERIFIED' };
      return null;
    },
    async approveVehicleTransactional(params: {
      vehicleId: number;
      status: string;
    }) {
      return { id: params.vehicleId, approvalStatus: params.status };
    },
    async findBookingById(id: number) {
      if (id === 20) {
        return {
          id: 20,
          status: 'CONFIRMED',
          disputeStatus: 'NONE',
          driverId: 1,
          vehicleId: 11,
        };
      }
      return null;
    },
    async updateBookingTransactional(params: {
      bookingId: number;
      normalizedStatus?: string;
      normalizedDispute?: string;
    }) {
      return {
        id: params.bookingId,
        status: params.normalizedStatus ?? 'CONFIRMED',
        disputeStatus: params.normalizedDispute ?? 'NONE',
      };
    },
    async findUserById(id: number) {
      if (id === 40) {
        return {
          id: 40,
          email: 'user40@example.com',
          fullName: 'User 40',
          role: 'CUSTOMER',
          isActive: true,
        };
      }
      return null;
    },
    async updateUser(
      id: number,
      values: { isActive: boolean; role: string }
    ) {
      return {
        id,
        email: 'user40@example.com',
        fullName: 'User 40',
        role: values.role,
        isActive: values.isActive,
      };
    },
    async upsertCommissionRate(rate: number) {
      savedCommission = rate;
    },
  };

  const service = new AdminService(fakeRepo as never, {
    getCommissionRatePct: async () => 18,
    paymentLifecycle: {
      async refundPaidBooking(params: { bookingId: number; overrides?: unknown }) {
        if (!refundShouldSucceed) {
          return { refunded: false };
        }
        return {
          refunded: true,
          alreadyRefunded: false,
          booking: {
            id: params.bookingId,
            status: 'REFUNDED',
            overrides: params.overrides,
          },
        };
      },
    } as never,
    sessionService: {
      async revokeAllUserSessions(userId: number, reason: string) {
        revokedCalls.push({ userId, reason });
        return 1;
      },
    },
    adminBootstrapService: {
      async getStatus() {
        return {
          bootstrapEnabled: false,
          recentAuditLogs: [{ id: 1, action: 'ROLE_CHANGED' }],
        } as never;
      },
      async deactivateBootstrap(params: { reason?: string }) {
        return { deactivated: true, reason: params.reason ?? null } as never;
      },
      async recordAdminRoleChange(params: {
        fromRole: string;
        toRole: string;
        targetUserId: number;
      }) {
        auditRoleChanges.push({
          fromRole: params.fromRole,
          toRole: params.toRole,
          targetUserId: params.targetUserId,
        });
      },
    },
  });

  const overview = await service.getOverview();
  assert.equal(overview.stats.registeredOwners, 2);
  assert.equal(overview.stats.commissionRatePct, 18);
  assert.equal(overview.pendingOwners.length, 1);
  assert.equal(overview.pendingDrivers[0].documents[0].hasFile, true);
  assert.equal('fileUrl' in overview.pendingDrivers[0].documents[0], false);

  await assert.rejects(
    () => service.verifyDriver(999, 'VERIFIED'),
    (err: unknown) =>
      err instanceof AdminHttpError &&
      err.statusCode === 404 &&
      err.message === 'Driver not found.'
  );
  assert.deepEqual(await service.verifyOwner(7, 'VERIFIED'), {
    owner: { id: 7, verificationStatus: 'VERIFIED' },
  });

  await assert.rejects(
    () => service.approveVehicle(10, 'APPROVED'),
    (err: unknown) =>
      err instanceof AdminHttpError &&
      err.statusCode === 400 &&
      err.message.includes('Fleet owner must be verified')
  );
  assert.deepEqual(await service.approveVehicle(11, 'APPROVED'), {
    vehicle: { id: 11, approvalStatus: 'APPROVED' },
  });

  await assert.rejects(
    () =>
      service.updateBooking({
        bookingId: 20,
        actorUserId: 1,
        normalizedStatus: 'PENDING',
      }),
    (err: unknown) => err instanceof BookingServiceError
  );

  await assert.rejects(
    () =>
      service.updateBooking({
        bookingId: 20,
        actorUserId: 1,
        normalizedStatus: 'REFUNDED',
      }),
    (err: unknown) =>
      err instanceof AdminHttpError &&
      err.statusCode === 400 &&
      err.message.includes('Booking has no paid transaction')
  );

  refundShouldSucceed = true;
  const refundedViaPatch = await service.updateBooking({
    bookingId: 20,
    actorUserId: 1,
    normalizedStatus: 'REFUNDED',
    normalizedDispute: 'RESOLVED',
    note: 'Customer refund approved',
  });
  assert.equal((refundedViaPatch.booking as { status: string }).status, 'REFUNDED');

  const updatedUser = await service.updateUser({
    userId: 40,
    role: 'ADMIN',
    isActive: true,
    actorUserId: 1,
    actorEmail: 'root@example.com',
    ipAddress: '127.0.0.1',
    userAgent: 'TestAgent/1.0',
  });
  assert.equal(updatedUser.user.role, 'ADMIN');
  assert.deepEqual(revokedCalls, [{ userId: 40, reason: 'ADMIN_ROLE_CHANGED' }]);
  assert.deepEqual(auditRoleChanges, [
    { fromRole: 'CUSTOMER', toRole: 'ADMIN', targetUserId: 40 },
  ]);

  assert.deepEqual(await service.getAuditLogs(), {
    logs: [{ id: 1, action: 'ROLE_CHANGED' }],
  });
  assert.deepEqual(await service.updateCommissionRate(14), {
    commissionRatePct: 14,
  });
  assert.equal(savedCommission, 14);
});

test('4. Live HTTP admin endpoints reject unauthenticated callers with 401 and appear in OpenAPI spec', async () => {
  await withServer(async (baseUrl) => {
    const adminEndpoints: Array<{
      method: string;
      path: string;
      body?: unknown;
    }> = [
      { method: 'GET', path: '/api/admin/overview' },
      {
        method: 'POST',
        path: '/api/admin/drivers/1/verify',
        body: { status: 'VERIFIED' },
      },
      {
        method: 'POST',
        path: '/api/admin/owners/1/verify',
        body: { status: 'VERIFIED' },
      },
      {
        method: 'POST',
        path: '/api/admin/vehicles/1/approve',
        body: { status: 'APPROVED' },
      },
      {
        method: 'PATCH',
        path: '/api/admin/bookings/1',
        body: { status: 'CONFIRMED' },
      },
      {
        method: 'POST',
        path: '/api/admin/bookings/1/refund',
        body: { reason: 'Test' },
      },
      {
        method: 'PATCH',
        path: '/api/admin/users/1',
        body: { isActive: false },
      },
      { method: 'GET', path: '/api/admin/bootstrap/status' },
      {
        method: 'POST',
        path: '/api/admin/bootstrap/deactivate',
        body: { reason: 'Done' },
      },
      { method: 'GET', path: '/api/admin/audit-logs' },
      {
        method: 'PATCH',
        path: '/api/admin/settings/commission',
        body: { commissionRatePct: 15 },
      },
    ];

    for (const endpoint of adminEndpoints) {
      const res = await fetch(`${baseUrl}${endpoint.path}`, {
        method: endpoint.method,
        headers: endpoint.body
          ? { 'content-type': 'application/json' }
          : undefined,
        body: endpoint.body ? JSON.stringify(endpoint.body) : undefined,
      });
      assert.equal(
        res.status,
        401,
        `Expected 401 for unauthenticated ${endpoint.method} ${endpoint.path}, got ${res.status}`
      );
    }

    const openApiRes = await fetch(`${baseUrl}/api/openapi.json`);
    assert.equal(openApiRes.status, 200);
    const spec = (await openApiRes.json()) as {
      paths: Record<string, Record<string, unknown>>;
    };
    assert.ok(spec.paths['/api/admin/overview']?.get);
    assert.ok(spec.paths['/api/admin/bookings/{id}/refund']?.post);
    assert.ok(spec.paths['/api/admin/settings/commission']?.patch);
  });
});
