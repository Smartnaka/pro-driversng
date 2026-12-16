import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { app } from '../src/server/app.ts';
import type { AuthUser } from '../src/server/auth.ts';
import { collectExpressRoutes } from '../src/server/docs/openapi.ts';
import {
  DriverHttpError,
  DriverService,
} from '../src/server/services/driver.service.ts';
import {
  OwnerHttpError,
  OwnerService,
} from '../src/server/services/owner.service.ts';
import {
  VehicleHttpError,
  VehicleService,
} from '../src/server/services/vehicle.service.ts';
import {
  parseDriverAvailabilityBlockIdParam,
  parseDriverDocumentIdParam,
  parseDriverIdParam,
  parsePublicDriverFilters,
  validateDriverBookingDecisionRequest,
  validateDriverProfileUpdateBody,
  validateDriverTripStatusRequest,
  validateUploadDriverDocumentBody,
} from '../src/server/validators/driver.validator.ts';
import {
  validateOwnerAvailabilityBody,
  validateOwnerBookingDecisionRequest,
  validateOwnerProfileUpdateBody,
} from '../src/server/validators/owner.validator.ts';
import {
  DEFAULT_VEHICLE_IMAGE_URL,
  parsePublicVehicleFilters,
  parseVehicleIdParam,
  parseVehicleImageIdParam,
  validateAddVehicleImageBody,
  validateCreateVehicleBody,
  validateUpdateVehicleBody,
} from '../src/server/validators/vehicle.validator.ts';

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

const VALID_PNG_DATA_URL = `data:image/png;base64,${Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]).toString('base64')}`;

const sampleDriverUser: AuthUser = {
  id: 21,
  email: 'driver@example.com',
  emailVerified: true,
  fullName: 'Tunde Bakare',
  phone: '+2348000000021',
  role: 'DRIVER',
  hasPassword: true,
  isActive: true,
  avatarUrl: null,
  defaultPickupLocation: 'Victoria Island',
  onboardingCompleted: true,
  notificationPrefs: {
    bookingAlerts: true,
    paymentAlerts: true,
    marketingEmails: false,
  },
};

const sampleOwnerUser: AuthUser = {
  id: 31,
  email: 'owner@example.com',
  emailVerified: true,
  fullName: 'Chidi Nwosu',
  phone: '+2348000000031',
  role: 'VEHICLE_OWNER',
  hasPassword: true,
  isActive: true,
  avatarUrl: null,
  defaultPickupLocation: 'Ikoyi',
  onboardingCompleted: true,
  notificationPrefs: {
    bookingAlerts: true,
    paymentAlerts: true,
    marketingEmails: false,
  },
};

test('1. Extracted Phase 4 Drivers, Owners, and Vehicles routes are removed from legacy-api.ts and registered once', () => {
  const legacyPath = path.resolve(
    process.cwd(),
    'src/server/routes/legacy-api.ts'
  );
  const legacySource = fs.readFileSync(legacyPath, 'utf8');

  const extractedSnippets = [
    "app.get('/api/drivers'",
    "app.get('/api/drivers/:id'",
    "app.get('/api/cars'",
    "app.get('/api/cars/:id'",
    "'/api/driver/me'",
    "'/api/driver/profile'",
    "'/api/driver/documents'",
    "'/api/driver-documents/:id/file'",
    "'/api/driver/availability'",
    "'/api/driver/availability/:id'",
    "'/api/driver/bookings/:id/decision'",
    "'/api/driver/bookings/:id/status'",
    "'/api/owner/me'",
    "'/api/owner/profile'",
    "'/api/owner/vehicles'",
    "'/api/owner/vehicles/:id'",
    "'/api/owner/vehicles/:id/images'",
    "'/api/owner/vehicles/:id/images/:imageId'",
    "'/api/owner/availability'",
    "'/api/owner/bookings/:id/decision'",
  ];

  for (const snippet of extractedSnippets) {
    assert.equal(
      legacySource.includes(snippet),
      false,
      `legacy-api.ts still contains extracted handler: ${snippet}`
    );
  }

  const discovered = collectExpressRoutes(app).map(
    (r) => `${r.method.toUpperCase()} ${r.openApiPath}`
  );
  const expected = [
    'GET /api/drivers',
    'GET /api/drivers/{id}',
    'GET /api/driver/me',
    'PATCH /api/driver/profile',
    'POST /api/driver/documents',
    'GET /api/driver-documents/{id}/file',
    'POST /api/driver/availability',
    'DELETE /api/driver/availability/{id}',
    'POST /api/driver/bookings/{id}/decision',
    'POST /api/driver/bookings/{id}/status',
    'GET /api/cars',
    'GET /api/cars/{id}',
    'GET /api/owner/me',
    'PATCH /api/owner/profile',
    'POST /api/owner/vehicles',
    'PATCH /api/owner/vehicles/{id}',
    'POST /api/owner/vehicles/{id}/images',
    'DELETE /api/owner/vehicles/{id}/images/{imageId}',
    'DELETE /api/owner/vehicles/{id}',
    'POST /api/owner/availability',
    'POST /api/owner/bookings/{id}/decision',
  ];

  for (const route of expected) {
    assert.ok(discovered.includes(route), `Missing modular route: ${route}`);
  }
});

test('2. Driver, Owner, and Vehicle validators enforce input bounds, safe image/document payloads, and ID checks', () => {
  assert.deepEqual(parsePublicDriverFilters({ q: ' lagos ', minExp: '3' }), {
    q: 'lagos',
    location: '',
    availability: '',
    minExp: 3,
    maxPrice: 0,
    category: '',
  });
  assert.equal(parseDriverIdParam('0').ok, false);
  assert.equal(parseDriverDocumentIdParam('bad').ok, false);
  assert.equal(parseDriverAvailabilityBlockIdParam('-2').ok, false);

  const badPhoto = validateDriverProfileUpdateBody({
    photoUrl: 'javascript:alert(1)',
  });
  assert.equal(badPhoto.ok, false);

  const goodPhoto = validateDriverProfileUpdateBody({
    photoUrl: 'https://cdn.example.com/driver.jpg',
    fullName: 'Tunde Bakare',
  });
  assert.equal(goodPhoto.ok, true);
  if (goodPhoto.ok) {
    assert.equal(
      goodPhoto.data.validatedPhotoUrl,
      'https://cdn.example.com/driver.jpg'
    );
  }

  assert.equal(
    validateUploadDriverDocumentBody({
      docType: 'UNKNOWN_DOC',
      documentNumber: '123456',
    }).ok,
    false
  );
  assert.equal(
    validateUploadDriverDocumentBody({
      docType: 'DRIVERS_LICENSE',
      documentNumber: 'LIC-998877',
      fileUrl: 'https://evil.example/license.png',
    }).ok,
    false
  );
  const validDoc = validateUploadDriverDocumentBody({
    docType: 'DRIVERS_LICENSE',
    documentNumber: '  LIC-998877 ',
    fileUrl: VALID_PNG_DATA_URL,
  });
  assert.equal(validDoc.ok, true);
  if (validDoc.ok) {
    assert.equal(validDoc.data.documentNumber, 'LIC-998877');
    assert.ok(validDoc.data.fileUrl?.startsWith('data:image/png;base64,'));
  }

  assert.equal(
    validateDriverBookingDecisionRequest('12', { decision: 'accepted' }).ok,
    true
  );
  assert.equal(
    validateDriverBookingDecisionRequest('12', { decision: 'MAYBE' }).ok,
    false
  );
  assert.equal(
    validateDriverTripStatusRequest('12', { status: 'in_progress' }).ok,
    true
  );
  assert.equal(
    validateDriverTripStatusRequest('12', { status: 'CANCELLED' }).ok,
    false
  );

  assert.deepEqual(
    validateOwnerProfileUpdateBody({
      companyName: 'Lagos Fleet',
      location: 'Ikoyi',
    }),
    {
      companyName: 'Lagos Fleet',
      location: 'Ikoyi',
      contactPhone: undefined,
    }
  );
  assert.equal(
    validateOwnerAvailabilityBody({ vehicleId: '7', startDate: '2027-01-01' })
      .vehicleId,
    7
  );
  assert.equal(
    validateOwnerBookingDecisionRequest('9', { decision: 'REJECTED' }).ok,
    true
  );

  assert.equal(parsePublicVehicleFilters({ minSeats: '5' }).minSeats, 5);
  assert.equal(parseVehicleIdParam('abc').ok, false);
  assert.equal(parseVehicleImageIdParam('0').ok, false);

  assert.equal(validateCreateVehicleBody({ make: 'Toyota' }).ok, false);
  const createdVehicle = validateCreateVehicleBody({
    make: 'Toyota',
    model: 'Prado',
    location: 'Lekki',
    plateNumber: 'kja-123xy',
    dailyRateNgn: 85000,
    primaryImageUrl: 'javascript:alert(1)',
  });
  assert.equal(createdVehicle.ok, true);
  if (createdVehicle.ok) {
    assert.equal(createdVehicle.data.plateNumber, 'KJA-123XY');
    assert.equal(
      createdVehicle.data.primaryImageUrl,
      DEFAULT_VEHICLE_IMAGE_URL
    );
  }

  assert.equal(
    validateUpdateVehicleBody({ primaryImageUrl: 'http://insecure.test/car.jpg' })
      .ok,
    false
  );
  assert.equal(
    validateAddVehicleImageBody({ imageUrl: 'javascript:alert(1)' }).ok,
    false
  );
});

test('3. DriverService enforces verification, document privacy, PII redaction, earnings, and booking decision guards', async () => {
  const fakeRepo = {
    async findPublicDrivers() {
      return [];
    },
    async findById(id: number) {
      if (id === 1) {
        return {
          id: 1,
          userId: 21,
          fullName: 'Tunde Bakare',
          verificationStatus: 'PENDING',
        };
      }
      return null;
    },
    async findByUserId(userId: number) {
      if (userId === 21) {
        return {
          id: 5,
          userId: 21,
          fullName: 'Tunde Bakare',
          verificationStatus: 'PENDING',
          hourlyRateNgn: 5000,
          dailyRateNgn: 25000,
          weeklyRateNgn: 140000,
          monthlyRateNgn: 500000,
        };
      }
      if (userId === 22) {
        return {
          id: 6,
          userId: 22,
          fullName: 'Verified Driver',
          verificationStatus: 'VERIFIED',
          hourlyRateNgn: 5000,
          dailyRateNgn: 25000,
          weeklyRateNgn: 140000,
          monthlyRateNgn: 500000,
        };
      }
      return null;
    },
    async findDriverDashboardData() {
      return {
        docs: [
          {
            id: 90,
            driverId: 5,
            docType: 'DRIVERS_LICENSE',
            documentNumber: 'DL-99887766',
            fileUrl: VALID_PNG_DATA_URL,
            status: 'PENDING',
            verifiedAt: null,
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ],
        bookingRows: [
          {
            booking: {
              id: 100,
              bookingCode: 'PD-100',
              status: 'AWAITING_PAYMENT',
              customerEmail: 'secret@example.com',
              customerPhone: '+2348011111111',
              vehicleId: null,
              durationUnit: 'DAILY',
              durationCount: 2,
              subtotalNgn: 50000,
              platformFeeNgn: 5000,
              serviceType: 'DRIVER_HIRE',
              createdAt: new Date('2026-01-02T00:00:00Z'),
            },
            vehicleMake: null,
            vehicleModel: null,
            vehicleYear: null,
          },
          {
            booking: {
              id: 101,
              bookingCode: 'PD-101',
              status: 'COMPLETED',
              customerEmail: 'secret2@example.com',
              customerPhone: '+2348022222222',
              vehicleId: 3,
              durationUnit: 'DAILY',
              durationCount: 2,
              subtotalNgn: 180000,
              platformFeeNgn: 18000,
              serviceType: 'CHAUFFEUR_CAR',
              createdAt: new Date('2026-01-03T00:00:00Z'),
            },
            vehicleMake: 'Toyota',
            vehicleModel: 'Camry',
            vehicleYear: 2023,
          },
        ],
        paidPayments: [
          {
            bookingId: 101,
            reference: 'PAY-101',
            status: 'PAID',
            paidAt: new Date('2026-01-03T01:00:00Z'),
          },
        ],
        blocks: [],
      };
    },
    async findDocumentWithOwner(docId: number) {
      if (docId === 90) {
        return {
          doc: { id: 90, fileUrl: VALID_PNG_DATA_URL },
          ownerUserId: 21,
        };
      }
      return null;
    },
    async findBookingById(bookingId: number) {
      if (bookingId === 200) {
        return {
          id: 200,
          driverId: 6,
          status: 'CONFIRMED',
          driverDecision: 'ACCEPTED',
        };
      }
      return null;
    },
  };

  const service = new DriverService(fakeRepo as never);

  await assert.rejects(
    () => service.getPublicDriverProfile(1),
    (err: unknown) =>
      err instanceof DriverHttpError &&
      err.statusCode === 404 &&
      err.message === 'Driver profile not found.'
  );

  const dashboard = await service.getDriverDashboard(sampleDriverUser);
  assert.equal(dashboard.documents[0].maskedDocumentNumber, '•••••••7766');
  assert.equal((dashboard.documents[0] as { fileUrl?: unknown }).fileUrl, undefined);
  assert.equal(dashboard.bookings[0].customerEmail, '');
  assert.equal(dashboard.bookings[0].customerPhone, 'Shared on confirmation');
  assert.equal(dashboard.bookings[1].customerEmail, '');
  assert.equal(dashboard.bookings[1].customerPhone, '+2348022222222');
  assert.equal(dashboard.bookings[1].vehicleName, '2023 Toyota Camry');
  assert.equal(dashboard.completedEarningsNgn, 50000);
  assert.equal(dashboard.completedJobsCount, 1);

  await assert.rejects(
    () =>
      service.getDriverDocumentFile(90, {
        ...sampleDriverUser,
        id: 999,
        role: 'CUSTOMER',
      }),
    (err: unknown) =>
      err instanceof DriverHttpError && err.statusCode === 403
  );

  const ownDocFile = await service.getDriverDocumentFile(90, sampleDriverUser);
  assert.equal(ownDocFile.mimeType, 'image/png');

  const adminDocFile = await service.getDriverDocumentFile(90, {
    ...sampleDriverUser,
    id: 1,
    role: 'ADMIN',
  });
  assert.equal(adminDocFile.mimeType, 'image/png');

  await assert.rejects(
    () =>
      service.decideBookingAssignment({
        userId: 21,
        bookingId: 200,
        decision: 'ACCEPTED',
      }),
    (err: unknown) =>
      err instanceof DriverHttpError &&
      err.statusCode === 403 &&
      err.message === 'Only verified drivers can accept confirmed bookings.'
  );

  await assert.rejects(
    () =>
      service.decideBookingAssignment({
        userId: 22,
        bookingId: 200,
        decision: 'ACCEPTED',
      }),
    (err: unknown) => err instanceof DriverHttpError && err.statusCode === 409
  );
});

test('4. OwnerService and VehicleService preserve dashboard calculations, ownership checks, and delete protections', async () => {
  const fakeOwnerRepo = {
    async findByUserId(userId: number) {
      if (userId === 31) {
        return {
          id: 8,
          userId: 31,
          companyName: 'Lagos Fleet',
          verificationStatus: 'PENDING',
        };
      }
      return null;
    },
    async findOwnerDashboardData() {
      return {
        ownerVehicles: [
          {
            id: 50,
            ownerId: 8,
            make: 'Mercedes',
            model: 'E350',
            year: 2022,
            dailyRateNgn: 90000,
            weeklyRateNgn: 500000,
            monthlyRateNgn: 1800000,
          },
        ],
        galleryRows: [{ id: 1, vehicleId: 50, sortOrder: 0, imageUrl: 'x' }],
        bookingRows: [
          {
            booking: {
              id: 300,
              bookingCode: 'PD-300',
              vehicleId: 50,
              driverId: 6,
              status: 'CONFIRMED',
              customerEmail: 'cust@example.com',
              customerPhone: '+2348099999999',
              durationUnit: 'DAILY',
              durationCount: 2,
              subtotalNgn: 230000,
              platformFeeNgn: 23000,
              serviceType: 'CHAUFFEUR_CAR',
              createdAt: new Date('2026-01-05T00:00:00Z'),
            },
            driverName: 'Tunde Bakare',
          },
        ],
        paidPayments: [
          {
            bookingId: 300,
            reference: 'PAY-300',
            status: 'PAID',
            paidAt: new Date('2026-01-05T01:00:00Z'),
          },
        ],
      };
    },
    async findBookingById(bookingId: number) {
      return bookingId === 300
        ? {
            id: 300,
            vehicleId: 50,
            status: 'CONFIRMED',
            ownerDecision: 'PENDING',
          }
        : null;
    },
    async findVehicleById(vehicleId: number) {
      return vehicleId === 50 ? { id: 50, ownerId: 999 } : null;
    },
  };

  const ownerService = new OwnerService(fakeOwnerRepo as never);
  const ownerDashboard = await ownerService.getOwnerDashboard(31);
  assert.equal(ownerDashboard.vehicles[0].images.length, 1);
  assert.equal(ownerDashboard.bookings[0].customerEmail, '');
  assert.equal(ownerDashboard.bookings[0].customerPhone, '+2348099999999');
  assert.equal(ownerDashboard.pendingEarningsNgn, 180000);

  await assert.rejects(
    () =>
      ownerService.decideBookingRental({
        userId: 31,
        bookingId: 300,
        decision: 'ACCEPTED',
      }),
    (err: unknown) => err instanceof OwnerHttpError && err.statusCode === 403
  );

  await assert.rejects(
    () =>
      ownerService.decideBookingRental({
        userId: 31,
        bookingId: 300,
        decision: 'REJECTED',
      }),
    (err: unknown) =>
      err instanceof OwnerHttpError &&
      err.statusCode === 403 &&
      err.message === 'Unauthorized.'
  );

  let deletedVehicleId: number | null = null;
  const fakeVehicleRepo = {
    async findPublicVehicleById(id: number) {
      if (id === 10) {
        return {
          vehicle: { id: 10, approvalStatus: 'PENDING' },
          ownerCompany: 'Lagos Fleet',
          ownerLocation: 'Ikoyi',
          ownerVerificationStatus: 'VERIFIED',
        };
      }
      return null;
    },
    async findOwnerByUserId(userId: number) {
      return userId === 31 ? { id: 8, userId: 31 } : null;
    },
    async findVehicleById(vehicleId: number) {
      if (vehicleId === 50) return { id: 50, ownerId: 8 };
      if (vehicleId === 51) return { id: 51, ownerId: 8 };
      if (vehicleId === 52) return { id: 52, ownerId: 999 };
      return null;
    },
    async hasActiveBookings(vehicleId: number) {
      return vehicleId === 50;
    },
    async deleteVehicle(vehicleId: number) {
      deletedVehicleId = vehicleId;
    },
  };

  const vehicleService = new VehicleService(fakeVehicleRepo as never);
  await assert.rejects(
    () => vehicleService.getPublicVehicleDetails(10),
    (err: unknown) => err instanceof VehicleHttpError && err.statusCode === 404
  );

  await assert.rejects(
    () => vehicleService.deleteOwnerVehicle(52, sampleOwnerUser),
    (err: unknown) => err instanceof VehicleHttpError && err.statusCode === 404
  );

  await assert.rejects(
    () => vehicleService.deleteOwnerVehicle(50, sampleOwnerUser),
    (err: unknown) => err instanceof VehicleHttpError && err.statusCode === 409
  );

  const deleted = await vehicleService.deleteOwnerVehicle(51, sampleOwnerUser);
  assert.deepEqual(deleted, { deleted: true });
  assert.equal(deletedVehicleId, 51);

  const adminDeleted = await vehicleService.deleteOwnerVehicle(52, {
    ...sampleOwnerUser,
    id: 1,
    role: 'ADMIN',
  });
  assert.deepEqual(adminDeleted, { deleted: true });
  assert.equal(deletedVehicleId, 52);
});

test('5. Live HTTP routes enforce authentication, input validation, and public catalog endpoints', async () => {
  await withServer(async (baseUrl) => {
    const protectedEndpoints: Array<{
      method: string;
      path: string;
      body?: unknown;
    }> = [
      { method: 'GET', path: '/api/driver/me' },
      { method: 'PATCH', path: '/api/driver/profile', body: {} },
      { method: 'POST', path: '/api/driver/documents', body: {} },
      { method: 'GET', path: '/api/driver-documents/1/file' },
      { method: 'POST', path: '/api/driver/availability', body: {} },
      { method: 'DELETE', path: '/api/driver/availability/1' },
      { method: 'POST', path: '/api/driver/bookings/1/decision', body: {} },
      { method: 'POST', path: '/api/driver/bookings/1/status', body: {} },
      { method: 'GET', path: '/api/owner/me' },
      { method: 'PATCH', path: '/api/owner/profile', body: {} },
      { method: 'POST', path: '/api/owner/vehicles', body: {} },
      { method: 'PATCH', path: '/api/owner/vehicles/1', body: {} },
      { method: 'POST', path: '/api/owner/vehicles/1/images', body: {} },
      { method: 'DELETE', path: '/api/owner/vehicles/1/images/1' },
      { method: 'DELETE', path: '/api/owner/vehicles/1' },
      { method: 'POST', path: '/api/owner/availability', body: {} },
      { method: 'POST', path: '/api/owner/bookings/1/decision', body: {} },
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

    const badDriverRes = await fetch(`${baseUrl}/api/drivers/not-an-id`);
    assert.equal(badDriverRes.status, 400);

    const badCarRes = await fetch(`${baseUrl}/api/cars/not-an-id`);
    assert.equal(badCarRes.status, 400);

    const driversListRes = await fetch(`${baseUrl}/api/drivers`);
    assert.equal(driversListRes.status, 200);
    const driversPayload = (await driversListRes.json()) as {
      drivers: unknown[];
    };
    assert.ok(Array.isArray(driversPayload.drivers));

    const carsListRes = await fetch(`${baseUrl}/api/cars`);
    assert.equal(carsListRes.status, 200);
    const carsPayload = (await carsListRes.json()) as { cars: unknown[] };
    assert.ok(Array.isArray(carsPayload.cars));
  });
});
