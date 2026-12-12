import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  isDemoEmailAddress,
  isProductionRuntime,
  resolveRoleAssignment,
} from '../src/server/auth.ts';
import {
  assertSeedAllowed,
  evaluateSeedPolicy,
  isProductionDatabaseIdentifier,
  resolveSeedAdminEmail,
  runIdempotentSeed,
  SeedForbiddenError,
  type DemoUserSeedInput,
  type InsertOutcome,
  type SeedRepository,
} from '../src/server/seed.ts';
import { app, startServer } from '../server.ts';

class InMemorySeedRepository implements SeedRepository {
  settings = new Map<string, string>();
  users: Array<DemoUserSeedInput & { id: number; isDemo: boolean }> = [];
  driverProfiles: Array<{ id: number; userId: number; fullName: string; isDemo: boolean }> = [];
  driverDocuments: Array<{ id: number; driverId: number; docType: string; documentNumber: string }> = [];
  vehicleOwners: Array<{ id: number; userId: number; companyName: string }> = [];
  vehicles: Array<{ id: number; ownerId: number; plateNumber: string; isDemo: boolean }> = [];
  vehicleImages: Array<{ id: number; vehicleId: number; imageUrl: string; sortOrder: number }> = [];
  bookings: Array<{ id: number; bookingCode: string; customerId: number; isDemo: boolean }> = [];
  bookingStatusLogs: Array<{ id: number; bookingId: number; toStatus: string }> = [];
  payments: Array<{ id: number; bookingId: number; reference: string }> = [];
  transactions: Array<{ id: number; paymentId: number; bookingId: number; type: string; reference: string }> = [];
  reviews: Array<{ id: number; bookingId: number; isDemo: boolean }> = [];
  availabilityBlocks: Array<{ id: number; targetType: string; targetId: number; reason: string }> = [];

  private nextId = 1;
  failOnBookingInsertOnce = false;

  private cloneState() {
    return structuredClone({
      settings: Array.from(this.settings.entries()),
      users: this.users,
      driverProfiles: this.driverProfiles,
      driverDocuments: this.driverDocuments,
      vehicleOwners: this.vehicleOwners,
      vehicles: this.vehicles,
      vehicleImages: this.vehicleImages,
      bookings: this.bookings,
      bookingStatusLogs: this.bookingStatusLogs,
      payments: this.payments,
      transactions: this.transactions,
      reviews: this.reviews,
      availabilityBlocks: this.availabilityBlocks,
      nextId: this.nextId,
    });
  }

  private restoreState(snapshot: ReturnType<InMemorySeedRepository['cloneState']>) {
    this.settings = new Map(snapshot.settings);
    this.users = snapshot.users;
    this.driverProfiles = snapshot.driverProfiles;
    this.driverDocuments = snapshot.driverDocuments;
    this.vehicleOwners = snapshot.vehicleOwners;
    this.vehicles = snapshot.vehicles;
    this.vehicleImages = snapshot.vehicleImages;
    this.bookings = snapshot.bookings;
    this.bookingStatusLogs = snapshot.bookingStatusLogs;
    this.payments = snapshot.payments;
    this.transactions = snapshot.transactions;
    this.reviews = snapshot.reviews;
    this.availabilityBlocks = snapshot.availabilityBlocks;
    this.nextId = snapshot.nextId;
  }

  async runInTransaction<T>(fn: (txRepo: SeedRepository) => Promise<T>): Promise<T> {
    const snapshot = this.cloneState();
    try {
      return await fn(this);
    } catch (err) {
      this.restoreState(snapshot);
      throw err;
    }
  }

  async ensurePlatformSetting(key: string, value: string): Promise<'inserted' | 'skipped_existing'> {
    if (this.settings.has(key)) return 'skipped_existing';
    this.settings.set(key, value);
    return 'inserted';
  }

  async upsertDemoUserIfMissing(
    input: DemoUserSeedInput
  ): Promise<{ id: number | null; status: InsertOutcome }> {
    const email = input.email.trim().toLowerCase();
    const existing = this.users.find((u) => u.uid === input.uid || u.email === email);
    if (existing) {
      if (!existing.isDemo) {
        return { id: null, status: 'protected_real' };
      }
      return { id: existing.id, status: 'skipped_existing' };
    }
    const id = this.nextId++;
    this.users.push({ ...input, email, id, isDemo: true });
    return { id, status: 'inserted' };
  }

  async insertDemoDriverProfileIfMissing(input: {
    userId: number;
    fullName: string;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }> {
    const existing = this.driverProfiles.find((d) => d.userId === input.userId);
    if (existing) return { id: existing.id, status: 'skipped_existing' };
    const id = this.nextId++;
    this.driverProfiles.push({ id, userId: input.userId, fullName: input.fullName, isDemo: true });
    return { id, status: 'inserted' };
  }

  async insertDriverDocumentIfMissing(input: {
    driverId: number;
    docType: string;
    documentNumber: string;
  }): Promise<'inserted' | 'skipped_existing'> {
    const existing = this.driverDocuments.find(
      (d) =>
        d.driverId === input.driverId &&
        d.docType === input.docType &&
        d.documentNumber === input.documentNumber
    );
    if (existing) return 'skipped_existing';
    this.driverDocuments.push({ id: this.nextId++, ...input });
    return 'inserted';
  }

  async insertDemoVehicleOwnerIfMissing(input: {
    userId: number;
    companyName: string;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }> {
    const existing = this.vehicleOwners.find((o) => o.userId === input.userId);
    if (existing) return { id: existing.id, status: 'skipped_existing' };
    const id = this.nextId++;
    this.vehicleOwners.push({ id, userId: input.userId, companyName: input.companyName });
    return { id, status: 'inserted' };
  }

  async insertDemoVehicleIfMissing(input: {
    ownerId: number;
    plateNumber: string;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }> {
    const existing = this.vehicles.find(
      (v) => v.ownerId === input.ownerId && v.plateNumber === input.plateNumber
    );
    if (existing) return { id: existing.id, status: 'skipped_existing' };
    const id = this.nextId++;
    this.vehicles.push({ id, ownerId: input.ownerId, plateNumber: input.plateNumber, isDemo: true });
    return { id, status: 'inserted' };
  }

  async insertVehicleImageIfMissing(input: {
    vehicleId: number;
    imageUrl: string;
    sortOrder: number;
  }): Promise<'inserted' | 'skipped_existing'> {
    const existing = this.vehicleImages.find(
      (img) =>
        img.vehicleId === input.vehicleId &&
        img.sortOrder === input.sortOrder &&
        img.imageUrl === input.imageUrl
    );
    if (existing) return 'skipped_existing';
    this.vehicleImages.push({ id: this.nextId++, ...input });
    return 'inserted';
  }

  async insertDemoBookingIfMissing(input: {
    bookingCode: string;
    customerId: number;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }> {
    if (this.failOnBookingInsertOnce) {
      this.failOnBookingInsertOnce = false;
      throw new Error('Simulated transient PostgreSQL error mid-seed');
    }
    const existing = this.bookings.find((b) => b.bookingCode === input.bookingCode);
    if (existing) return { id: existing.id, status: 'skipped_existing' };
    const id = this.nextId++;
    this.bookings.push({ id, bookingCode: input.bookingCode, customerId: input.customerId, isDemo: true });
    return { id, status: 'inserted' };
  }

  async insertBookingStatusLogIfMissing(input: {
    bookingId: number;
    toStatus: string;
  }): Promise<'inserted' | 'skipped_existing'> {
    const existing = this.bookingStatusLogs.find(
      (l) => l.bookingId === input.bookingId && l.toStatus === input.toStatus
    );
    if (existing) return 'skipped_existing';
    this.bookingStatusLogs.push({ id: this.nextId++, ...input });
    return 'inserted';
  }

  async insertDemoPaymentIfMissing(input: {
    bookingId: number;
    reference: string;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }> {
    const existing = this.payments.find((p) => p.reference === input.reference);
    if (existing) return { id: existing.id, status: 'skipped_existing' };
    const id = this.nextId++;
    this.payments.push({ id, bookingId: input.bookingId, reference: input.reference });
    return { id, status: 'inserted' };
  }

  async insertDemoTransactionIfMissing(input: {
    paymentId: number;
    bookingId: number;
    type: string;
    reference: string;
  }): Promise<'inserted' | 'skipped_existing'> {
    const existing = this.transactions.find(
      (t) =>
        t.bookingId === input.bookingId &&
        t.type === input.type &&
        t.reference === input.reference
    );
    if (existing) return 'skipped_existing';
    this.transactions.push({ id: this.nextId++, ...input });
    return 'inserted';
  }

  async insertDemoReviewIfMissing(input: {
    bookingId: number;
  }): Promise<'inserted' | 'skipped_existing'> {
    const existing = this.reviews.find((r) => r.bookingId === input.bookingId);
    if (existing) return 'skipped_existing';
    this.reviews.push({ id: this.nextId++, bookingId: input.bookingId, isDemo: true });
    return 'inserted';
  }

  async insertAvailabilityBlockIfMissing(input: {
    targetType: string;
    targetId: number;
    reason: string;
  }): Promise<'inserted' | 'skipped_existing'> {
    const existing = this.availabilityBlocks.find(
      (b) =>
        b.targetType === input.targetType &&
        b.targetId === input.targetId &&
        b.reason === input.reason
    );
    if (existing) return 'skipped_existing';
    this.availabilityBlocks.push({ id: this.nextId++, ...input });
    return 'inserted';
  }
}

test('1. Production refuses seeding unconditionally', async () => {
  const repo = new InMemorySeedRepository();

  for (const env of [
    { NODE_ENV: 'production' },
    { NODE_ENV: 'production', ALLOW_PREVIEW_DEMO_SEED: 'true' },
    { NODE_ENV: 'production', SQL_HOST: '127.0.0.1', SQL_DB_NAME: 'prodrivers_dev' },
  ]) {
    const policy = evaluateSeedPolicy(env);
    assert.equal(policy.allowed, false);
    assert.equal(policy.environment, 'production');
    await assert.rejects(
      () => runIdempotentSeed({ env, repo }),
      (err: unknown) => err instanceof SeedForbiddenError && err.environment === 'production'
    );
  }

  assert.equal(repo.users.length, 0);
});

test('2. Vercel production refuses seeding regardless of NODE_ENV or opt-in flags', async () => {
  const repo = new InMemorySeedRepository();

  for (const env of [
    { VERCEL_ENV: 'production', NODE_ENV: 'production' },
    { VERCEL_ENV: 'production', NODE_ENV: 'development' },
    {
      VERCEL_ENV: 'production',
      NODE_ENV: 'development',
      ALLOW_PREVIEW_DEMO_SEED: 'true',
      SQL_DB_NAME: 'prodrivers_preview',
      SEED_TARGET_DB_NAME: 'prodrivers_preview',
    },
  ]) {
    const policy = evaluateSeedPolicy(env);
    assert.equal(policy.allowed, false);
    assert.equal(policy.environment, 'production');
    await assert.rejects(
      () => runIdempotentSeed({ env, target: 'preview', repo }),
      (err: unknown) => err instanceof SeedForbiddenError
    );
  }

  assert.equal(repo.users.length, 0);
});

test('3. Preview refuses seeding without explicit opt-in or approved database target', async () => {
  const repo = new InMemorySeedRepository();

  for (const env of [
    { VERCEL_ENV: 'preview', NODE_ENV: 'production' },
    { VERCEL_ENV: 'preview', ALLOW_PREVIEW_DEMO_SEED: 'false' },
    { VERCEL_ENV: 'preview', ALLOW_PREVIEW_DEMO_SEED: '1' },
    {
      VERCEL_ENV: 'preview',
      ALLOW_PREVIEW_DEMO_SEED: 'true',
      SQL_HOST: 'preview-db.example.com',
      SQL_DB_NAME: 'prodrivers_preview',
    },
    {
      VERCEL_ENV: 'preview',
      ALLOW_PREVIEW_DEMO_SEED: 'true',
      SQL_HOST: 'preview-db.example.com',
      SQL_DB_NAME: 'prodrivers_preview',
      SEED_TARGET_DB_NAME: 'wrong_db',
    },
  ]) {
    const policy = evaluateSeedPolicy(env, { target: 'preview' });
    assert.equal(policy.allowed, false);
    await assert.rejects(
      () => runIdempotentSeed({ env, target: 'preview', repo }),
      (err: unknown) => err instanceof SeedForbiddenError
    );
  }

  // seed:development must also refuse in VERCEL_ENV=preview even with opt-in
  await assert.rejects(
    () =>
      runIdempotentSeed({
        env: {
          VERCEL_ENV: 'preview',
          ALLOW_PREVIEW_DEMO_SEED: 'true',
          SQL_DB_NAME: 'prodrivers_preview',
          SEED_TARGET_DB_NAME: 'prodrivers_preview',
        },
        target: 'development',
        repo,
      }),
    (err: unknown) => err instanceof SeedForbiddenError
  );

  assert.equal(repo.users.length, 0);
});

test('4. Preview allows seeding only with explicit opt-in and non-production database approval', async () => {
  const repo = new InMemorySeedRepository();
  const previewEnv = {
    VERCEL_ENV: 'preview',
    NODE_ENV: 'production',
    ALLOW_PREVIEW_DEMO_SEED: 'true',
    SQL_HOST: 'preview-pg.internal',
    SQL_DB_NAME: 'prodrivers_preview',
    SEED_TARGET_DB_NAME: 'prodrivers_preview',
  };

  const policy = assertSeedAllowed(previewEnv, { target: 'preview', requireDatabaseConfig: true });
  assert.equal(policy.allowed, true);
  assert.equal(policy.environment, 'preview');

  const summary = await runIdempotentSeed({
    env: previewEnv,
    target: 'preview',
    repo,
    requireDatabaseConfig: true,
  });
  assert.equal(summary.environment, 'preview');
  assert.equal(repo.users.length, 10);
  assert.ok(repo.users.every((u) => u.isDemo));
});

test('5. Development allows explicit seed operation and still blocks production DB names', async () => {
  const repo = new InMemorySeedRepository();
  const devEnv = {
    NODE_ENV: 'development',
    SQL_HOST: '127.0.0.1',
    SQL_DB_NAME: 'prodrivers_dev',
  };

  const summary = await runIdempotentSeed({
    env: devEnv,
    target: 'development',
    repo,
    requireDatabaseConfig: true,
  });
  assert.equal(summary.environment, 'development');
  assert.equal(repo.users.length, 10);
  assert.equal(repo.driverProfiles.length, 5);
  assert.equal(repo.vehicles.length, 7);
  assert.equal(repo.bookings.length, 4);

  // Even in NODE_ENV=development, a DB named prodrivers_prod or live host is blocked
  assert.equal(isProductionDatabaseIdentifier('prodrivers_prod'), true);
  assert.equal(isProductionDatabaseIdentifier('db.production.internal'), true);
  assert.equal(
    evaluateSeedPolicy(
      {
        NODE_ENV: 'development',
        SQL_HOST: '127.0.0.1',
        SQL_DB_NAME: 'prodrivers_prod',
        SEED_TARGET_DB_NAME: 'prodrivers_prod',
      },
      { target: 'development' }
    ).allowed,
    false
  );
});

test('6. Unknown, missing, or conflicting environments fail closed and refuse seeding', async () => {
  const repo = new InMemorySeedRepository();

  for (const env of [
    {},
    { NODE_ENV: '' },
    { NODE_ENV: 'staging' },
    { NODE_ENV: 'test' },
    { VERCEL_ENV: 'staging' },
    { VERCEL: '1' },
    { VERCEL_ENV: 'development', NODE_ENV: 'staging' },
  ]) {
    const policy = evaluateSeedPolicy(env);
    assert.equal(policy.allowed, false);
    assert.equal(policy.environment, 'unknown');
    await assert.rejects(
      () => runIdempotentSeed({ env, repo }),
      (err: unknown) => err instanceof SeedForbiddenError
    );
  }

  // Conflicting VERCEL_ENV=development with NODE_ENV=production also fails closed
  const conflictingProd = evaluateSeedPolicy({
    VERCEL_ENV: 'development',
    NODE_ENV: 'production',
  });
  assert.equal(conflictingProd.allowed, false);
  assert.equal(conflictingProd.environment, 'production');

  assert.equal(repo.users.length, 0);
});

test('7 & 8. Server health and normal API requests never invoke seed logic and expose no public seed route', async () => {
  const serverSource = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
  assert.equal(/ensureSeeded/.test(serverSource), false);
  assert.equal(/server\/seed/.test(serverSource), false);
  assert.equal(/\/api\/seed/.test(serverSource), false);

  const packageJson = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
  ) as { scripts: Record<string, string> };
  assert.equal(packageJson.scripts.build, 'vite build');
  assert.equal(packageJson.scripts.start.includes('seed'), false);
  assert.equal(typeof packageJson.scripts['seed:development'], 'string');
  assert.equal(typeof packageJson.scripts['seed:preview'], 'string');

  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => srv.once('listening', resolve));
  try {
    const address = srv.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    // Health check
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { status: 'ok', service: 'prodrivers-api' });

    // No public seed endpoint
    const seedPostRes = await fetch(`${baseUrl}/api/seed`, { method: 'POST' });
    assert.equal(seedPostRes.status, 404);

    // Registration attempt requesting ADMIN is explicitly rejected with 403
    const regAdminRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'attacker@example.com',
        password: 'StrongPassword!123',
        confirmPassword: 'StrongPassword!123',
        fullName: 'Attacker User',
        role: 'ADMIN',
      }),
    });
    assert.equal(regAdminRes.status, 403);
    const regAdminBody = (await regAdminRes.json()) as {
      success: boolean;
      error: { code: string };
    };
    assert.equal(regAdminBody.success, false);
    assert.equal(regAdminBody.error.code, 'FORBIDDEN');

    // Unauthenticated booking request returns 401 cleanly without seeding
    const bookingRes = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(bookingRes.status, 401);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('9. Production application startup never invokes seed logic', async () => {
  const prevEnv = { ...process.env };
  let srv: import('node:http').Server | null = null;
  try {
    process.env.NODE_ENV = 'production';
    process.env.VERCEL_ENV = 'production';
    process.env.AUTH_SESSION_SECRET = 'prod_verification_session_secret_32_chars_min';

    srv = await startServer({ port: 0, host: '127.0.0.1' });
    const address = srv.address() as AddressInfo;
    const healthRes = await fetch(`http://127.0.0.1:${address.port}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { status: 'ok', service: 'prodrivers-api' });

    // Confirm production runtime still refuses seed invocations even while server is running
    await assert.rejects(
      () => runIdempotentSeed({ env: process.env, repo: new InMemorySeedRepository() }),
      (err: unknown) => err instanceof SeedForbiddenError && err.environment === 'production'
    );
  } finally {
    const serverToClose = srv;
    if (serverToClose) {
      await new Promise<void>((resolve) => serverToClose.close(() => resolve()));
    }
    process.env = prevEnv;
  }
});

test('10. Repeated authorized seed execution is idempotent, protects real users, and rolls back partial failures', async () => {
  const repo = new InMemorySeedRepository();
  const devEnv = {
    NODE_ENV: 'development',
    SQL_HOST: '127.0.0.1',
    SQL_DB_NAME: 'prodrivers_dev',
  };

  // Pre-seed a real user & real commission setting before demo seed runs
  repo.settings.set('commission_rate_pct', '12');
  repo.users.push({
    id: 999,
    uid: 'real-firebase-uid-1',
    email: 'adaeze.eze@demo.prodrivers.ng',
    fullName: 'Real Customer Account',
    phone: '+234 800 111 2222',
    role: 'CUSTOMER',
    isDemo: false,
  });

  // Simulate partial failure mid-seed -> transaction rolls back completely
  repo.failOnBookingInsertOnce = true;
  await assert.rejects(
    () => runIdempotentSeed({ env: devEnv, target: 'development', repo }),
    /Simulated transient PostgreSQL error/
  );
  // Real user & custom setting remain untouched and zero partial demo records remain
  assert.equal(repo.users.length, 1);
  assert.equal(repo.users[0].fullName, 'Real Customer Account');
  assert.equal(repo.settings.get('commission_rate_pct'), '12');
  assert.equal(repo.driverProfiles.length, 0);

  // First clean run inserts demo records without overwriting real user or real commission
  const firstRun = await runIdempotentSeed({ env: devEnv, target: 'development', repo });
  assert.equal(firstRun.protectedRealUsers, 1);
  assert.equal(repo.settings.get('commission_rate_pct'), '12');
  assert.equal(repo.users.find((u) => u.id === 999)?.fullName, 'Real Customer Account');
  assert.equal(repo.users.find((u) => u.id === 999)?.isDemo, false);

  const countAfterFirst = {
    users: repo.users.length,
    drivers: repo.driverProfiles.length,
    docs: repo.driverDocuments.length,
    owners: repo.vehicleOwners.length,
    vehicles: repo.vehicles.length,
    images: repo.vehicleImages.length,
    bookings: repo.bookings.length,
    payments: repo.payments.length,
    txs: repo.transactions.length,
    reviews: repo.reviews.length,
  };

  // Repeated execution inserts 0 duplicates and preserves exact counts
  const secondRun = await runIdempotentSeed({ env: devEnv, target: 'development', repo });
  assert.deepEqual(secondRun.insertedCounts, {});
  assert.equal(repo.users.length, countAfterFirst.users);
  assert.equal(repo.driverProfiles.length, countAfterFirst.drivers);
  assert.equal(repo.driverDocuments.length, countAfterFirst.docs);
  assert.equal(repo.vehicleOwners.length, countAfterFirst.owners);
  assert.equal(repo.vehicles.length, countAfterFirst.vehicles);
  assert.equal(repo.vehicleImages.length, countAfterFirst.images);
  assert.equal(repo.bookings.length, countAfterFirst.bookings);
  assert.equal(repo.payments.length, countAfterFirst.payments);
  assert.equal(repo.transactions.length, countAfterFirst.txs);
  assert.equal(repo.reviews.length, countAfterFirst.reviews);
});

test('11. Administrator provisioning protections reject non-demo SEED_ADMIN_EMAIL and block demo admins in production', () => {
  // Non-demo SEED_ADMIN_EMAIL cannot be seeded as a demo admin
  assert.throws(
    () => resolveSeedAdminEmail({ SEED_ADMIN_EMAIL: 'ceo@prodrivers.ng' }),
    SeedForbiddenError
  );
  assert.equal(
    resolveSeedAdminEmail({ SEED_ADMIN_EMAIL: 'ops@demo.prodrivers.ng' }),
    'ops@demo.prodrivers.ng'
  );
  assert.equal(resolveSeedAdminEmail({}), 'admin@demo.prodrivers.ng');

  assert.equal(isDemoEmailAddress('admin@demo.prodrivers.ng'), true);
  assert.equal(isDemoEmailAddress('real.admin@prodrivers.ng'), false);
  assert.equal(isProductionRuntime({ VERCEL_ENV: 'production' }), true);

  // Even if ADMIN_EMAILS contains a demo email or isDemo=true, production strips ADMIN role
  assert.equal(
    resolveRoleAssignment({
      email: 'admin@demo.prodrivers.ng',
      emailVerified: true,
      existingRole: 'ADMIN',
      adminEmailsEnv: 'admin@demo.prodrivers.ng',
      isDemo: true,
      env: { VERCEL_ENV: 'production', NODE_ENV: 'production' },
    }),
    'CUSTOMER'
  );
});
