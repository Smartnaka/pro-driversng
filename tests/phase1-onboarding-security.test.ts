import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type { Response } from 'express';
import { app } from '../src/server/app.ts';
import type { AuthUser } from '../src/server/auth.ts';
import { AUTH_ERROR_CODES, AuthAppError } from '../src/server/auth-errors.ts';
import { completeOnboarding } from '../src/server/controllers/auth.controller.ts';
import { collectExpressRoutes, generateOpenApiSpec } from '../src/server/docs/openapi.ts';
import type { AuthRequest } from '../src/server/middleware/auth.middleware.ts';
import type {
  AuthRepository,
  UpdateUserProfileInput,
} from '../src/server/repositories/auth.repository.ts';
import { AuthService } from '../src/server/services/auth.service.ts';
import {
  hasValidOnboardingPhone,
  validateOnboardingRequirements,
  validateProfileUpdateBody,
} from '../src/server/validators/auth.validator.ts';

const ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function makeAuthUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: overrides.id ?? 101,
    email: overrides.email ?? 'ada@example.com',
    emailVerified: overrides.emailVerified ?? true,
    fullName: overrides.fullName ?? 'Adaeze Obi',
    phone: overrides.phone === undefined ? '+234 803 111 2222' : overrides.phone,
    role: overrides.role ?? 'CUSTOMER',
    avatarUrl: overrides.avatarUrl ?? null,
    defaultPickupLocation:
      overrides.defaultPickupLocation === undefined
        ? null
        : overrides.defaultPickupLocation,
    onboardingCompleted: overrides.onboardingCompleted ?? false,
    notificationPrefs: overrides.notificationPrefs ?? {
      bookingAlerts: true,
      paymentAlerts: true,
      marketingEmails: false,
    },
    hasPassword: overrides.hasPassword ?? true,
    isActive: overrides.isActive ?? true,
  };
}

function makeDriverProfile(overrides: Record<string, unknown> = {}) {
  return {
    id: 10,
    userId: 101,
    fullName: 'Tunde Adeyemi',
    photoUrl: '/src/assets/images/driver_chinedu_okafor_1795309128141.jpg',
    location: 'Victoria Island, Lagos',
    serviceAreas: ['Victoria Island'],
    yearsExperience: 6,
    bio: 'Defensive-trained corporate chauffeur with six years of Lagos executive route experience.',
    categories: ['Executive Chauffeur'],
    languages: ['English', 'Yoruba'],
    hourlyRateNgn: 4000,
    dailyRateNgn: 25000,
    weeklyRateNgn: 140000,
    monthlyRateNgn: 500000,
    ratingAvg: '4.90',
    totalTrips: 0,
    verificationStatus: 'PENDING',
    availabilityStatus: 'AVAILABLE',
    isDemo: false,
    createdAt: new Date(),
    ...overrides,
  };
}

function makeOwnerProfile(overrides: Record<string, unknown> = {}) {
  return {
    id: 20,
    userId: 102,
    companyName: 'Lagos Executive Fleet Ltd',
    location: 'Lekki Phase 1, Lagos',
    contactPhone: '+234 803 111 2222',
    verificationStatus: 'PENDING',
    createdAt: new Date(),
    ...overrides,
  };
}

test('1. validateProfileUpdateBody rejects onboardingCompleted, role, and other protected fields with 403', () => {
  const user = makeAuthUser({ role: 'CUSTOMER', onboardingCompleted: false });
  const forbiddenPayloads: Record<string, unknown>[] = [
    { onboardingCompleted: true },
    { onboardingCompleted: false },
    { onboarding_completed: true },
    { role: 'ADMIN' },
    { role: 'DRIVER' },
    { role: 'VEHICLE_OWNER' },
    { role: 'CUSTOMER' },
    { isActive: false },
    { is_active: false },
    { isDemo: true },
    { is_demo: true },
    { emailVerified: true },
    { email_verified: true },
    { fullName: 'Legit Name', onboardingCompleted: true },
    { fullName: 'Legit Name', role: 'ADMIN' },
  ];

  for (const payload of forbiddenPayloads) {
    assert.throws(
      () => validateProfileUpdateBody(payload, user),
      (err: unknown) =>
        err instanceof AuthAppError &&
        err.code === AUTH_ERROR_CODES.FORBIDDEN &&
        err.statusCode === 403,
      `Expected 403 FORBIDDEN for payload ${JSON.stringify(payload)}`
    );
  }

  // Non-object payloads are rejected with 400
  for (const invalid of ['string', 123, true, ['array']]) {
    assert.throws(
      () => validateProfileUpdateBody(invalid, user),
      (err: unknown) =>
        err instanceof AuthAppError &&
        err.code === AUTH_ERROR_CODES.VALIDATION_ERROR &&
        err.statusCode === 400
    );
  }

  // Legitimate profile update succeeds and exposes neither onboardingCompleted nor role
  const valid = validateProfileUpdateBody(
    {
      fullName: '  Adaeze N. Obi  ',
      phone: '+234 809 555 0101',
      defaultPickupLocation: 'Ikoyi, Lagos',
      notificationPrefs: { marketingEmails: true },
      role: undefined,
      onboardingCompleted: undefined,
    },
    user
  );
  assert.equal(valid.fullName, 'Adaeze N. Obi');
  assert.equal(valid.phone, '+234 809 555 0101');
  assert.equal(valid.defaultPickupLocation, 'Ikoyi, Lagos');
  assert.equal(valid.notificationPrefs.marketingEmails, true);
  assert.equal('onboardingCompleted' in valid, false);
  assert.equal('role' in valid, false);
});

test('2. AuthService.updateMe blocks protected fields before hitting repository and preserves legitimate updates', async () => {
  const user = makeAuthUser({ onboardingCompleted: false });
  const updateCalls: UpdateUserProfileInput[] = [];

  const stubRepo = {
    findUserIdByEmail: async () => null,
    updateUserProfile: async (input: UpdateUserProfileInput) => {
      updateCalls.push(input);
      return {
        ...user,
        fullName: input.fullName,
        email: input.email,
        phone: input.phone,
        avatarUrl: input.avatarUrl,
        defaultPickupLocation: input.defaultPickupLocation,
        notificationPrefs: input.notificationPrefs,
        onboardingCompleted: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    },
  } as unknown as AuthRepository;

  const service = new AuthService(stubRepo);

  await assert.rejects(
    () => service.updateMe(user, { onboardingCompleted: true }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === AUTH_ERROR_CODES.FORBIDDEN &&
      err.statusCode === 403
  );
  await assert.rejects(
    () => service.updateMe(user, { role: 'ADMIN' }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.code === AUTH_ERROR_CODES.FORBIDDEN &&
      err.statusCode === 403
  );
  assert.equal(updateCalls.length, 0);

  const result = await service.updateMe(user, {
    fullName: 'Adaeze Updated',
    defaultPickupLocation: 'Victoria Island, Lagos',
  });
  assert.equal(updateCalls.length, 1);
  assert.equal('onboardingCompleted' in updateCalls[0], false);
  assert.equal(result.user.fullName, 'Adaeze Updated');
  assert.equal(result.user.defaultPickupLocation, 'Victoria Island, Lagos');
  assert.equal(result.user.onboardingCompleted, false);
});

test('3. validateOnboardingRequirements enforces role-specific prerequisites', () => {
  assert.equal(hasValidOnboardingPhone('+234 '), false);
  assert.equal(hasValidOnboardingPhone(''), false);
  assert.equal(hasValidOnboardingPhone(null), false);
  assert.equal(hasValidOnboardingPhone('+234 803 111 2222'), true);
  assert.equal(hasValidOnboardingPhone('08031112222'), true);

  // Customer missing pickup location or valid phone or name
  assert.throws(
    () =>
      validateOnboardingRequirements({
        user: {
          role: 'CUSTOMER',
          fullName: 'Adaeze Obi',
          phone: '+234 803 111 2222',
          defaultPickupLocation: null,
        },
        driverProfile: null,
        vehicleOwner: null,
        driverDocsCount: 0,
        ownerVehiclesCount: 0,
      }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.statusCode === 400 &&
      Boolean(err.fieldErrors?.defaultPickupLocation)
  );
  assert.throws(
    () =>
      validateOnboardingRequirements({
        user: {
          role: 'CUSTOMER',
          fullName: 'A',
          phone: '+234 ',
          defaultPickupLocation: 'Ikoyi',
        },
        driverProfile: null,
        vehicleOwner: null,
        driverDocsCount: 0,
        ownerVehiclesCount: 0,
      }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.statusCode === 400 &&
      Boolean(err.fieldErrors?.fullName) &&
      Boolean(err.fieldErrors?.phone)
  );
  assert.doesNotThrow(() =>
    validateOnboardingRequirements({
      user: {
        role: 'CUSTOMER',
        fullName: 'Adaeze Obi',
        phone: '+234 803 111 2222',
        defaultPickupLocation: 'Victoria Island, Lagos',
      },
      driverProfile: null,
      vehicleOwner: null,
      driverDocsCount: 0,
      ownerVehiclesCount: 0,
    })
  );

  // Driver with default placeholder bio and 0 docs is rejected
  assert.throws(
    () =>
      validateOnboardingRequirements({
        user: {
          role: 'DRIVER',
          fullName: 'Tunde Adeyemi',
          phone: '+234 803 222 3333',
          defaultPickupLocation: null,
        },
        driverProfile: makeDriverProfile({
          bio: 'Newly registered professional driver on ProDrivers. Update your biography and upload verification documents to start receiving confirmed bookings.',
        }),
        vehicleOwner: null,
        driverDocsCount: 0,
        ownerVehiclesCount: 0,
      }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.statusCode === 400 &&
      Boolean(err.fieldErrors?.bio) &&
      Boolean(err.fieldErrors?.documents)
  );
  assert.doesNotThrow(() =>
    validateOnboardingRequirements({
      user: {
        role: 'DRIVER',
        fullName: 'Tunde Adeyemi',
        phone: '+234 803 222 3333',
        defaultPickupLocation: null,
      },
      driverProfile: makeDriverProfile(),
      vehicleOwner: null,
      driverDocsCount: 1,
      ownerVehiclesCount: 0,
    })
  );

  // Vehicle owner missing Step 1 location or Step 2 vehicle is rejected
  assert.throws(
    () =>
      validateOnboardingRequirements({
        user: {
          role: 'VEHICLE_OWNER',
          fullName: 'Chidi Okonkwo',
          phone: '+234 803 444 5555',
          defaultPickupLocation: null,
        },
        driverProfile: null,
        vehicleOwner: makeOwnerProfile(),
        driverDocsCount: 0,
        ownerVehiclesCount: 0,
      }),
    (err: unknown) =>
      err instanceof AuthAppError &&
      err.statusCode === 400 &&
      Boolean(err.fieldErrors?.defaultPickupLocation) &&
      Boolean(err.fieldErrors?.vehicles)
  );
  assert.doesNotThrow(() =>
    validateOnboardingRequirements({
      user: {
        role: 'VEHICLE_OWNER',
        fullName: 'Chidi Okonkwo',
        phone: '+234 803 444 5555',
        defaultPickupLocation: 'Lekki Phase 1, Lagos',
      },
      driverProfile: null,
      vehicleOwner: makeOwnerProfile(),
      driverDocsCount: 0,
      ownerVehiclesCount: 1,
    })
  );

  // Admin never requires onboarding fields
  assert.doesNotThrow(() =>
    validateOnboardingRequirements({
      user: {
        role: 'ADMIN',
        fullName: 'Ops',
        phone: null,
        defaultPickupLocation: null,
      },
      driverProfile: null,
      vehicleOwner: null,
      driverDocsCount: 0,
      ownerVehiclesCount: 0,
    })
  );
});

test('4. AuthService.completeOnboarding validates fresh DB state, rejects incomplete users, and marks complete once valid', async () => {
  const uniqueBase = Date.now() % 1_000_000;
  let storedUser = {
    ...makeAuthUser({
      id: 900000 + uniqueBase,
      role: 'CUSTOMER',
      defaultPickupLocation: null,
      onboardingCompleted: false,
    }),
    isDemo: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  let markCalls = 0;

  const stubRepo = {
    findUserById: async () => storedUser,
    loadProfileSummary: async () => ({
      driverProfile: null,
      vehicleOwner: null,
      driverDocsCount: 0,
      ownerVehiclesCount: 0,
    }),
    markOnboardingCompleted: async () => {
      markCalls += 1;
      storedUser = { ...storedUser, onboardingCompleted: true };
      return storedUser;
    },
  } as unknown as AuthRepository;

  const service = new AuthService(stubRepo);
  const ctx = { clientIp: '127.0.0.1', userAgent: 'node-test' };

  // Incomplete customer fails with 400 and does not flip flag
  await assert.rejects(
    () => service.completeOnboarding(makeAuthUser({ id: storedUser.id }), ctx),
    (err: unknown) => err instanceof AuthAppError && err.statusCode === 400
  );
  assert.equal(markCalls, 0);
  assert.equal(storedUser.onboardingCompleted, false);

  // Once required fields are saved, completion succeeds
  storedUser = { ...storedUser, defaultPickupLocation: 'Victoria Island, Lagos' };
  const completed = await service.completeOnboarding(
    makeAuthUser({ id: storedUser.id }),
    ctx
  );
  assert.equal(markCalls, 1);
  assert.equal(completed.user.onboardingCompleted, true);

  // Already-completed user returns idempotently without writing again
  const repeat = await service.completeOnboarding(
    makeAuthUser({ id: storedUser.id, onboardingCompleted: true }),
    ctx
  );
  assert.equal(markCalls, 1);
  assert.equal(repeat.user.onboardingCompleted, true);
});

test('5. HTTP route registration, OpenAPI schema, unauthenticated 401, and cross-origin guard', async () => {
  const discovered = collectExpressRoutes(app).map(
    (r) => `${r.method.toUpperCase()} ${r.openApiPath}`
  );
  assert.ok(discovered.includes('POST /api/account/onboarding/complete'));

  const spec = generateOpenApiSpec(app);
  assert.ok(spec.paths['/api/account/onboarding/complete']?.post);
  const patchBodySchema = (
    spec.paths['/api/account/me']?.patch as {
      requestBody?: {
        content?: { 'application/json'?: { schema?: { properties?: Record<string, unknown> } } };
      };
    }
  )?.requestBody?.content?.['application/json']?.schema?.properties;
  assert.equal(patchBodySchema?.onboardingCompleted, undefined);
  assert.equal(patchBodySchema?.role, undefined);

  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const addr = srv.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const completeRes = await fetch(`${baseUrl}/api/account/onboarding/complete`, {
      method: 'POST',
    });
    assert.equal(completeRes.status, 401);

    const patchRes = await fetch(`${baseUrl}/api/account/me`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ onboardingCompleted: true }),
    });
    assert.equal(patchRes.status, 401);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  // Disallowed cross-origin POST to completeOnboarding returns 403
  let statusCode = 0;
  let jsonBody: unknown = null;
  const mockReq = {
    headers: {
      origin: 'https://evil.example',
      host: 'pro-driversng.vercel.app',
    },
    authUser: makeAuthUser(),
  } as unknown as AuthRequest;
  const mockRes = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(body: unknown) {
      jsonBody = body;
      return this;
    },
    setHeader() {
      return this;
    },
  } as unknown as Response;

  await completeOnboarding(mockReq, mockRes);
  assert.equal(statusCode, 403);
  assert.equal(
    (jsonBody as { error?: { code?: string } })?.error?.code,
    AUTH_ERROR_CODES.FORBIDDEN
  );
});

test('6. OnboardingPage and AuthRepository enforce dedicated completion and non-completing skip/finish-later flows', () => {
  const repoSrc = readRepoFile('src/server/repositories/auth.repository.ts');
  const updateProfileMatch = repoSrc.match(
    /async updateUserProfile[\s\S]*?return row;\s*\}\);\s*\}/
  );
  assert.ok(updateProfileMatch, 'updateUserProfile method should exist');
  assert.doesNotMatch(
    updateProfileMatch[0],
    /onboardingCompleted\s*:/,
    'updateUserProfile must never write onboardingCompleted'
  );
  assert.doesNotMatch(
    updateProfileMatch[0],
    /\.set\(\{[\s\S]*?\brole\s*:/,
    'updateUserProfile must never write role'
  );

  const onboardingSrc = readRepoFile('src/pages/OnboardingPage.tsx');
  assert.doesNotMatch(
    onboardingSrc,
    /onboardingCompleted\s*:\s*true/,
    'OnboardingPage must never send onboardingCompleted: true to profile updates'
  );
  assert.match(
    onboardingSrc,
    /apiRequest\('\/api\/account\/onboarding\/complete',\s*\{\s*method:\s*'POST'/
  );
  assert.match(
    onboardingSrc,
    /onClick=\{\(\)\s*=>\s*void handleDeferOnboarding\('finish-later'\)\}[\s\S]{0,120}Finish Later/
  );
  assert.match(
    onboardingSrc,
    /onClick=\{\(\)\s*=>\s*void handleDeferOnboarding\('skip-vehicle'\)\}[\s\S]{0,120}Skip for Now/
  );

  const deferMatch = onboardingSrc.match(
    /async function handleDeferOnboarding[\s\S]*?navigate\('\/',\s*\{\s*replace:\s*true\s*\}\);\s*\}/
  );
  assert.ok(deferMatch, 'handleDeferOnboarding must navigate to / with replace: true');
  assert.doesNotMatch(
    deferMatch[0],
    /\/api\/account\/onboarding\/complete/,
    'handleDeferOnboarding must never call onboarding completion endpoint'
  );
  assert.doesNotMatch(
    deferMatch[0],
    /\/dashboard|\/admin/,
    'handleDeferOnboarding must never navigate to a protected workspace route'
  );
});
