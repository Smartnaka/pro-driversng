import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { and, eq, or } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  availabilityBlocks,
  bookings,
  bookingStatusLogs,
  driverDocuments,
  driverProfiles,
  payments,
  platformSettings,
  reviews,
  transactions,
  users,
  vehicleImages,
  vehicleOwners,
  vehicles,
} from '../db/schema.ts';
import { isDemoEmailAddress } from './auth.ts';

export type SeedTargetMode = 'development' | 'preview';
export type SeedEnvironmentKind = 'production' | 'preview' | 'development' | 'unknown';

export class SeedForbiddenError extends Error {
  readonly code = 'SEED_FORBIDDEN';
  readonly environment: SeedEnvironmentKind;

  constructor(message: string, environment: SeedEnvironmentKind = 'unknown') {
    super(message);
    this.name = 'SeedForbiddenError';
    this.environment = environment;
  }
}

export interface SeedPolicyOptions {
  target?: SeedTargetMode;
  requireDatabaseConfig?: boolean;
}

export interface SeedPolicyResult {
  allowed: boolean;
  environment: SeedEnvironmentKind;
  reason: string;
  approvedDatabase?: string;
}

function normalizeEnvValue(value: string | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isLocalHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1'
  );
}

export function isProductionDatabaseIdentifier(value: string | undefined): boolean {
  if (!value || typeof value !== 'string') return false;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return false;
  return /(^|[-_.:/])(prod|production|live)([-_.:/]|$)/i.test(trimmed);
}

function extractDatabaseTarget(env: NodeJS.ProcessEnv): {
  dbName: string;
  dbHost: string;
} {
  let dbName = typeof env.SQL_DB_NAME === 'string' ? env.SQL_DB_NAME.trim() : '';
  let dbHost = typeof env.SQL_HOST === 'string' ? env.SQL_HOST.trim() : '';

  if ((!dbName || !dbHost) && typeof env.DATABASE_URL === 'string' && env.DATABASE_URL.trim()) {
    try {
      const parsed = new URL(env.DATABASE_URL.trim());
      if (!dbHost && parsed.hostname) {
        dbHost = parsed.hostname;
      }
      if (!dbName && parsed.pathname && parsed.pathname !== '/') {
        dbName = parsed.pathname.replace(/^\/+/, '');
      }
    } catch {
      // Malformed DATABASE_URL will fail database configuration checks if required
    }
  }

  return { dbName, dbHost };
}

export function resolveSeedAdminEmail(env: NodeJS.ProcessEnv = process.env): string {
  const raw = typeof env.SEED_ADMIN_EMAIL === 'string' ? env.SEED_ADMIN_EMAIL.trim().toLowerCase() : '';
  if (!raw) {
    return 'admin@demo.prodrivers.ng';
  }
  if (!raw.includes('@') || !isDemoEmailAddress(raw)) {
    throw new SeedForbiddenError(
      'SEED_ADMIN_EMAIL must use a dedicated demo domain (@demo.prodrivers.ng or .demo.ng). Real or production email addresses cannot be seeded as demo admins.',
      'unknown'
    );
  }
  return raw;
}

/**
 * Fail-closed environment and database safety gate for demo seeding.
 * Production and unrecognized environments are always refused.
 */
export function evaluateSeedPolicy(
  env: NodeJS.ProcessEnv = process.env,
  options: SeedPolicyOptions = {}
): SeedPolicyResult {
  const vercelEnv = normalizeEnvValue(env.VERCEL_ENV);
  const nodeEnv = normalizeEnvValue(env.NODE_ENV);
  const isVercelRuntime =
    normalizeEnvValue(env.VERCEL) === '1' || normalizeEnvValue(env.VERCEL) === 'true';
  const previewOptIn = normalizeEnvValue(env.ALLOW_PREVIEW_DEMO_SEED) === 'true';
  const target = options.target;

  // 1. Absolute production refusal (cannot be bypassed by any flag or target)
  if (vercelEnv === 'production') {
    return {
      allowed: false,
      environment: 'production',
      reason: 'Demo seeding is strictly forbidden in Vercel production deployments (VERCEL_ENV=production).',
    };
  }

  if (nodeEnv === 'production' && vercelEnv !== 'preview') {
    return {
      allowed: false,
      environment: 'production',
      reason: 'Demo seeding is strictly forbidden in production (NODE_ENV=production).',
    };
  }

  // 2. Validate VERCEL_ENV when present or implied by VERCEL=1
  if (vercelEnv && vercelEnv !== 'preview' && vercelEnv !== 'development') {
    return {
      allowed: false,
      environment: 'unknown',
      reason: `Demo seeding refused: unrecognized VERCEL_ENV="${vercelEnv}".`,
    };
  }

  if (isVercelRuntime && !vercelEnv) {
    return {
      allowed: false,
      environment: 'unknown',
      reason: 'Demo seeding refused: VERCEL runtime detected without explicit VERCEL_ENV.',
    };
  }

  // 3. Determine logical environment & enforce explicit opt-in rules
  let resolvedEnv: 'preview' | 'development';

  if (vercelEnv === 'preview') {
    if (target === 'development') {
      return {
        allowed: false,
        environment: 'preview',
        reason: 'seed:development cannot execute in a Vercel preview environment (VERCEL_ENV=preview).',
      };
    }
    if (!previewOptIn) {
      return {
        allowed: false,
        environment: 'preview',
        reason:
          'Demo seeding in Vercel preview requires explicit opt-in (ALLOW_PREVIEW_DEMO_SEED=true).',
      };
    }
    resolvedEnv = 'preview';
  } else if (vercelEnv === 'development') {
    if (target === 'preview') {
      return {
        allowed: false,
        environment: 'development',
        reason: 'seed:preview requires VERCEL_ENV=preview.',
      };
    }
    if (nodeEnv && nodeEnv !== 'development') {
      return {
        allowed: false,
        environment: 'unknown',
        reason: `Demo seeding refused: conflicting VERCEL_ENV=development and NODE_ENV=${nodeEnv}.`,
      };
    }
    resolvedEnv = 'development';
  } else {
    // Non-Vercel runtime: fail closed unless NODE_ENV is explicitly 'development'
    if (target === 'preview') {
      return {
        allowed: false,
        environment: 'unknown',
        reason: 'seed:preview requires VERCEL_ENV=preview and ALLOW_PREVIEW_DEMO_SEED=true.',
      };
    }
    if (nodeEnv !== 'development') {
      return {
        allowed: false,
        environment: 'unknown',
        reason: `Demo seeding refused: environment is not explicitly "development" (NODE_ENV=${nodeEnv || 'unset'}).`,
      };
    }
    resolvedEnv = 'development';
  }

  // 4. Non-production database target enforcement
  const { dbName, dbHost } = extractDatabaseTarget(env);
  const approvedDb = typeof env.SEED_TARGET_DB_NAME === 'string' ? env.SEED_TARGET_DB_NAME.trim() : '';

  if (isProductionDatabaseIdentifier(dbName) || isProductionDatabaseIdentifier(dbHost)) {
    return {
      allowed: false,
      environment: resolvedEnv,
      reason:
        'Demo seeding refused: configured database host or name appears to be a production database.',
    };
  }

  if (options.requireDatabaseConfig && (!dbName || !dbHost)) {
    return {
      allowed: false,
      environment: resolvedEnv,
      reason: 'Demo seeding refused: SQL_HOST and SQL_DB_NAME must be configured.',
    };
  }

  if (approvedDb) {
    if (!dbName) {
      return {
        allowed: false,
        environment: resolvedEnv,
        reason: 'Demo seeding refused: SEED_TARGET_DB_NAME is set but SQL_DB_NAME is missing.',
      };
    }
    if (approvedDb !== dbName) {
      return {
        allowed: false,
        environment: resolvedEnv,
        reason:
          'Demo seeding refused: SQL_DB_NAME does not match approved SEED_TARGET_DB_NAME.',
      };
    }
  }

  // Remote databases and preview deployments require explicit database name confirmation
  const requiresExplicitDbApproval =
    (resolvedEnv === 'preview' && Boolean(dbName || options.requireDatabaseConfig)) ||
    (Boolean(dbHost) && !isLocalHost(dbHost));

  if (requiresExplicitDbApproval && (!dbName || approvedDb !== dbName)) {
    return {
      allowed: false,
      environment: resolvedEnv,
      reason:
        'Demo seeding against a preview or non-local database requires SEED_TARGET_DB_NAME to explicitly match SQL_DB_NAME.',
    };
  }

  // 5. Validate demo admin email if overridden
  try {
    resolveSeedAdminEmail(env);
  } catch (err) {
    return {
      allowed: false,
      environment: resolvedEnv,
      reason: err instanceof Error ? err.message : 'Invalid SEED_ADMIN_EMAIL configuration.',
    };
  }

  return {
    allowed: true,
    environment: resolvedEnv,
    reason: `Authorized for ${resolvedEnv} demo seeding.`,
    approvedDatabase: dbName || undefined,
  };
}

export function assertSeedAllowed(
  env: NodeJS.ProcessEnv = process.env,
  options: SeedPolicyOptions = {}
): SeedPolicyResult & { allowed: true; environment: 'development' | 'preview' } {
  const result = evaluateSeedPolicy(env, options);
  if (!result.allowed || (result.environment !== 'development' && result.environment !== 'preview')) {
    throw new SeedForbiddenError(result.reason, result.environment);
  }
  return result as SeedPolicyResult & {
    allowed: true;
    environment: 'development' | 'preview';
  };
}

export type InsertOutcome = 'inserted' | 'skipped_existing' | 'protected_real';

export interface DemoUserSeedInput {
  uid: string;
  email: string;
  fullName: string;
  phone: string;
  role: 'CUSTOMER' | 'DRIVER' | 'VEHICLE_OWNER' | 'ADMIN';
  avatarUrl?: string;
}

export interface SeedRepository {
  runInTransaction<T>(fn: (txRepo: SeedRepository) => Promise<T>): Promise<T>;
  ensurePlatformSetting(key: string, value: string): Promise<'inserted' | 'skipped_existing'>;
  upsertDemoUserIfMissing(
    input: DemoUserSeedInput
  ): Promise<{ id: number | null; status: InsertOutcome }>;
  insertDemoDriverProfileIfMissing(input: {
    userId: number;
    fullName: string;
    photoUrl: string;
    location: string;
    serviceAreas: string[];
    yearsExperience: number;
    bio: string;
    categories: string[];
    languages: string[];
    hourlyRateNgn: number;
    dailyRateNgn: number;
    weeklyRateNgn: number;
    monthlyRateNgn: number;
    ratingAvg: string;
    totalTrips: number;
    verificationStatus: string;
    availabilityStatus: string;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }>;
  insertDriverDocumentIfMissing(input: {
    driverId: number;
    docType: string;
    documentNumber: string;
    status: string;
    verifiedAt?: Date;
  }): Promise<'inserted' | 'skipped_existing'>;
  insertDemoVehicleOwnerIfMissing(input: {
    userId: number;
    companyName: string;
    location: string;
    contactPhone: string;
    verificationStatus: string;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }>;
  insertDemoVehicleIfMissing(input: {
    ownerId: number;
    make: string;
    model: string;
    year: number;
    category: string;
    transmission: string;
    fuelType: string;
    seats: number;
    location: string;
    plateNumber: string;
    description: string;
    features: string[];
    requirements: string[];
    dailyRateNgn: number;
    weeklyRateNgn: number;
    monthlyRateNgn: number;
    chauffeurSurchargeDailyNgn: number;
    allowsSelfDrive: boolean;
    allowsChauffeur: boolean;
    approvalStatus: string;
    availabilityStatus: string;
    primaryImageUrl: string;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }>;
  insertVehicleImageIfMissing(input: {
    vehicleId: number;
    imageUrl: string;
    caption: string;
    sortOrder: number;
  }): Promise<'inserted' | 'skipped_existing'>;
  insertDemoBookingIfMissing(input: {
    bookingCode: string;
    customerId: number;
    driverId: number | null;
    vehicleId: number | null;
    serviceType: string;
    rentalOption: string;
    durationUnit: string;
    durationCount: number;
    startDate: Date;
    endDate: Date;
    pickupLocation: string;
    destination: string;
    customerName: string;
    customerPhone: string;
    customerEmail: string;
    subtotalNgn: number;
    platformFeeNgn: number;
    totalAmountNgn: number;
    status: string;
    driverDecision: string | null;
    ownerDecision: string | null;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }>;
  insertBookingStatusLogIfMissing(input: {
    bookingId: number;
    fromStatus: string | null;
    toStatus: string;
    changedByUserId: number | null;
    note: string;
  }): Promise<'inserted' | 'skipped_existing'>;
  insertDemoPaymentIfMissing(input: {
    bookingId: number;
    reference: string;
    provider: string;
    amountNgn: number;
    status: string;
    channel: string;
    paidAt: Date;
    providerPayload: Record<string, unknown>;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }>;
  insertDemoTransactionIfMissing(input: {
    paymentId: number;
    bookingId: number;
    userId: number;
    type: string;
    amountNgn: number;
    reference: string;
    description: string;
  }): Promise<'inserted' | 'skipped_existing'>;
  insertDemoReviewIfMissing(input: {
    bookingId: number;
    customerId: number;
    driverId: number | null;
    vehicleId: number | null;
    rating: number;
    comment: string;
  }): Promise<'inserted' | 'skipped_existing'>;
  insertAvailabilityBlockIfMissing(input: {
    targetType: string;
    targetId: number;
    startDate: Date;
    endDate: Date;
    reason: string;
  }): Promise<'inserted' | 'skipped_existing'>;
}

type DbExecutor = Pick<typeof db, 'select' | 'insert' | 'transaction'>;

export class DrizzleSeedRepository implements SeedRepository {
  private readonly executor: DbExecutor;

  constructor(executor: DbExecutor = db) {
    this.executor = executor;
  }

  async runInTransaction<T>(fn: (txRepo: SeedRepository) => Promise<T>): Promise<T> {
    return this.executor.transaction(async (tx) => {
      return fn(new DrizzleSeedRepository(tx));
    });
  }

  async ensurePlatformSetting(
    key: string,
    value: string
  ): Promise<'inserted' | 'skipped_existing'> {
    const existing = await this.executor
      .select({ id: platformSettings.id })
      .from(platformSettings)
      .where(eq(platformSettings.key, key))
      .limit(1);
    if (existing.length > 0) return 'skipped_existing';

    await this.executor
      .insert(platformSettings)
      .values({ key, value })
      .onConflictDoNothing();
    return 'inserted';
  }

  async upsertDemoUserIfMissing(
    input: DemoUserSeedInput
  ): Promise<{ id: number | null; status: InsertOutcome }> {
    const normalizedEmail = input.email.trim().toLowerCase();
    const existing = await this.executor
      .select({
        id: users.id,
        isDemo: users.isDemo,
      })
      .from(users)
      .where(or(eq(users.uid, input.uid), eq(users.email, normalizedEmail)))
      .limit(1);

    if (existing.length > 0) {
      if (!existing[0].isDemo) {
        return { id: null, status: 'protected_real' };
      }
      return { id: existing[0].id, status: 'skipped_existing' };
    }

    const [inserted] = await this.executor
      .insert(users)
      .values({
        uid: input.uid,
        email: normalizedEmail,
        fullName: input.fullName,
        phone: input.phone,
        role: input.role,
        avatarUrl: input.avatarUrl ?? null,
        isDemo: true,
      })
      .returning({ id: users.id });

    return { id: inserted.id, status: 'inserted' };
  }

  async insertDemoDriverProfileIfMissing(input: {
    userId: number;
    fullName: string;
    photoUrl: string;
    location: string;
    serviceAreas: string[];
    yearsExperience: number;
    bio: string;
    categories: string[];
    languages: string[];
    hourlyRateNgn: number;
    dailyRateNgn: number;
    weeklyRateNgn: number;
    monthlyRateNgn: number;
    ratingAvg: string;
    totalTrips: number;
    verificationStatus: string;
    availabilityStatus: string;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }> {
    const [existing] = await this.executor
      .select({ id: driverProfiles.id })
      .from(driverProfiles)
      .where(eq(driverProfiles.userId, input.userId))
      .limit(1);

    if (existing) {
      return { id: existing.id, status: 'skipped_existing' };
    }

    const [inserted] = await this.executor
      .insert(driverProfiles)
      .values({ ...input, isDemo: true })
      .returning({ id: driverProfiles.id });
    return { id: inserted.id, status: 'inserted' };
  }

  async insertDriverDocumentIfMissing(input: {
    driverId: number;
    docType: string;
    documentNumber: string;
    status: string;
    verifiedAt?: Date;
  }): Promise<'inserted' | 'skipped_existing'> {
    const [existing] = await this.executor
      .select({ id: driverDocuments.id })
      .from(driverDocuments)
      .where(
        and(
          eq(driverDocuments.driverId, input.driverId),
          eq(driverDocuments.docType, input.docType),
          eq(driverDocuments.documentNumber, input.documentNumber)
        )
      )
      .limit(1);

    if (existing) return 'skipped_existing';

    await this.executor.insert(driverDocuments).values(input);
    return 'inserted';
  }

  async insertDemoVehicleOwnerIfMissing(input: {
    userId: number;
    companyName: string;
    location: string;
    contactPhone: string;
    verificationStatus: string;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }> {
    const [existing] = await this.executor
      .select({ id: vehicleOwners.id })
      .from(vehicleOwners)
      .where(eq(vehicleOwners.userId, input.userId))
      .limit(1);

    if (existing) return { id: existing.id, status: 'skipped_existing' };

    const [inserted] = await this.executor
      .insert(vehicleOwners)
      .values(input)
      .returning({ id: vehicleOwners.id });
    return { id: inserted.id, status: 'inserted' };
  }

  async insertDemoVehicleIfMissing(input: {
    ownerId: number;
    make: string;
    model: string;
    year: number;
    category: string;
    transmission: string;
    fuelType: string;
    seats: number;
    location: string;
    plateNumber: string;
    description: string;
    features: string[];
    requirements: string[];
    dailyRateNgn: number;
    weeklyRateNgn: number;
    monthlyRateNgn: number;
    chauffeurSurchargeDailyNgn: number;
    allowsSelfDrive: boolean;
    allowsChauffeur: boolean;
    approvalStatus: string;
    availabilityStatus: string;
    primaryImageUrl: string;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }> {
    const [existing] = await this.executor
      .select({ id: vehicles.id })
      .from(vehicles)
      .where(
        and(
          eq(vehicles.ownerId, input.ownerId),
          eq(vehicles.plateNumber, input.plateNumber)
        )
      )
      .limit(1);

    if (existing) return { id: existing.id, status: 'skipped_existing' };

    const [inserted] = await this.executor
      .insert(vehicles)
      .values({ ...input, isDemo: true })
      .returning({ id: vehicles.id });
    return { id: inserted.id, status: 'inserted' };
  }

  async insertVehicleImageIfMissing(input: {
    vehicleId: number;
    imageUrl: string;
    caption: string;
    sortOrder: number;
  }): Promise<'inserted' | 'skipped_existing'> {
    const [existing] = await this.executor
      .select({ id: vehicleImages.id })
      .from(vehicleImages)
      .where(
        and(
          eq(vehicleImages.vehicleId, input.vehicleId),
          eq(vehicleImages.sortOrder, input.sortOrder),
          eq(vehicleImages.imageUrl, input.imageUrl)
        )
      )
      .limit(1);

    if (existing) return 'skipped_existing';

    await this.executor.insert(vehicleImages).values(input);
    return 'inserted';
  }

  async insertDemoBookingIfMissing(input: {
    bookingCode: string;
    customerId: number;
    driverId: number | null;
    vehicleId: number | null;
    serviceType: string;
    rentalOption: string;
    durationUnit: string;
    durationCount: number;
    startDate: Date;
    endDate: Date;
    pickupLocation: string;
    destination: string;
    customerName: string;
    customerPhone: string;
    customerEmail: string;
    subtotalNgn: number;
    platformFeeNgn: number;
    totalAmountNgn: number;
    status: string;
    driverDecision: string | null;
    ownerDecision: string | null;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }> {
    const [existing] = await this.executor
      .select({ id: bookings.id })
      .from(bookings)
      .where(eq(bookings.bookingCode, input.bookingCode))
      .limit(1);

    if (existing) return { id: existing.id, status: 'skipped_existing' };

    const [inserted] = await this.executor
      .insert(bookings)
      .values({ ...input, isDemo: true })
      .returning({ id: bookings.id });
    return { id: inserted.id, status: 'inserted' };
  }

  async insertBookingStatusLogIfMissing(input: {
    bookingId: number;
    fromStatus: string | null;
    toStatus: string;
    changedByUserId: number | null;
    note: string;
  }): Promise<'inserted' | 'skipped_existing'> {
    const [existing] = await this.executor
      .select({ id: bookingStatusLogs.id })
      .from(bookingStatusLogs)
      .where(
        and(
          eq(bookingStatusLogs.bookingId, input.bookingId),
          eq(bookingStatusLogs.toStatus, input.toStatus)
        )
      )
      .limit(1);

    if (existing) return 'skipped_existing';

    await this.executor.insert(bookingStatusLogs).values(input);
    return 'inserted';
  }

  async insertDemoPaymentIfMissing(input: {
    bookingId: number;
    reference: string;
    provider: string;
    amountNgn: number;
    status: string;
    channel: string;
    paidAt: Date;
    providerPayload: Record<string, unknown>;
  }): Promise<{ id: number; status: 'inserted' | 'skipped_existing' }> {
    const [existing] = await this.executor
      .select({ id: payments.id })
      .from(payments)
      .where(eq(payments.reference, input.reference))
      .limit(1);

    if (existing) return { id: existing.id, status: 'skipped_existing' };

    const [inserted] = await this.executor
      .insert(payments)
      .values(input)
      .returning({ id: payments.id });
    return { id: inserted.id, status: 'inserted' };
  }

  async insertDemoTransactionIfMissing(input: {
    paymentId: number;
    bookingId: number;
    userId: number;
    type: string;
    amountNgn: number;
    reference: string;
    description: string;
  }): Promise<'inserted' | 'skipped_existing'> {
    const [existing] = await this.executor
      .select({ id: transactions.id })
      .from(transactions)
      .where(
        and(
          eq(transactions.bookingId, input.bookingId),
          eq(transactions.type, input.type),
          eq(transactions.reference, input.reference)
        )
      )
      .limit(1);

    if (existing) return 'skipped_existing';

    await this.executor.insert(transactions).values(input);
    return 'inserted';
  }

  async insertDemoReviewIfMissing(input: {
    bookingId: number;
    customerId: number;
    driverId: number | null;
    vehicleId: number | null;
    rating: number;
    comment: string;
  }): Promise<'inserted' | 'skipped_existing'> {
    const [existing] = await this.executor
      .select({ id: reviews.id })
      .from(reviews)
      .where(eq(reviews.bookingId, input.bookingId))
      .limit(1);

    if (existing) return 'skipped_existing';

    await this.executor.insert(reviews).values({ ...input, isDemo: true });
    return 'inserted';
  }

  async insertAvailabilityBlockIfMissing(input: {
    targetType: string;
    targetId: number;
    startDate: Date;
    endDate: Date;
    reason: string;
  }): Promise<'inserted' | 'skipped_existing'> {
    const [existing] = await this.executor
      .select({ id: availabilityBlocks.id })
      .from(availabilityBlocks)
      .where(
        and(
          eq(availabilityBlocks.targetType, input.targetType),
          eq(availabilityBlocks.targetId, input.targetId),
          eq(availabilityBlocks.reason, input.reason)
        )
      )
      .limit(1);

    if (existing) return 'skipped_existing';

    await this.executor.insert(availabilityBlocks).values(input);
    return 'inserted';
  }
}

export interface SeedExecutionSummary {
  environment: 'development' | 'preview';
  insertedCounts: Record<string, number>;
  skippedCounts: Record<string, number>;
  protectedRealUsers: number;
}

export async function runIdempotentSeed(options: {
  env?: NodeJS.ProcessEnv;
  target?: SeedTargetMode;
  repo?: SeedRepository;
  requireDatabaseConfig?: boolean;
} = {}): Promise<SeedExecutionSummary> {
  const env = options.env ?? process.env;
  const policy = assertSeedAllowed(env, {
    target: options.target,
    requireDatabaseConfig: options.requireDatabaseConfig,
  });

  const seedAdminEmail = resolveSeedAdminEmail(env);
  const repo = options.repo ?? new DrizzleSeedRepository();

  const insertedCounts: Record<string, number> = {};
  const skippedCounts: Record<string, number> = {};
  let protectedRealUsers = 0;

  const track = (table: string, outcome: InsertOutcome) => {
    if (outcome === 'inserted') {
      insertedCounts[table] = (insertedCounts[table] ?? 0) + 1;
    } else if (outcome === 'skipped_existing') {
      skippedCounts[table] = (skippedCounts[table] ?? 0) + 1;
    } else {
      protectedRealUsers += 1;
    }
  };

  await repo.runInTransaction(async (tx) => {
    track('platform_settings', await tx.ensurePlatformSetting('commission_rate_pct', '10'));

    const demoUsersSpec: Record<string, DemoUserSeedInput> = {
      adminUser: {
        uid: 'demo-admin-ops',
        email: seedAdminEmail,
        fullName: 'ProDrivers Operations Admin (Demo)',
        phone: '+234 803 000 0001',
        role: 'ADMIN',
      },
      customerAdaeze: {
        uid: 'demo-cust-adaeze',
        email: 'adaeze.eze@demo.prodrivers.ng',
        fullName: 'Adaeze Eze',
        phone: '+234 809 412 8890',
        role: 'CUSTOMER',
      },
      customerTobi: {
        uid: 'demo-cust-tobi',
        email: 'tobi.adeyemi@demo.prodrivers.ng',
        fullName: 'Tobi Adeyemi',
        phone: '+234 812 553 2041',
        role: 'CUSTOMER',
      },
      driverUserChinedu: {
        uid: 'demo-driver-chinedu',
        email: 'chinedu.okafor@demo.prodrivers.ng',
        fullName: 'Chinedu Okafor',
        phone: '+234 803 771 1902',
        role: 'DRIVER',
        avatarUrl: '/src/assets/images/driver_chinedu_okafor_1795309128141.jpg',
      },
      driverUserTunde: {
        uid: 'demo-driver-tunde',
        email: 'tunde.balogun@demo.prodrivers.ng',
        fullName: 'Tunde Balogun',
        phone: '+234 805 619 3320',
        role: 'DRIVER',
        avatarUrl: '/src/assets/images/driver_tunde_balogun_1795309128396.jpg',
      },
      driverUserAmaka: {
        uid: 'demo-driver-amaka',
        email: 'amaka.nwosu@demo.prodrivers.ng',
        fullName: 'Amaka Nwosu',
        phone: '+234 814 228 9411',
        role: 'DRIVER',
        avatarUrl: '/src/assets/images/driver_amaka_nwosu_1795309128080.jpg',
      },
      driverUserIbrahim: {
        uid: 'demo-driver-ibrahim',
        email: 'ibrahim.musa@demo.prodrivers.ng',
        fullName: 'Ibrahim Musa',
        phone: '+234 802 904 1144',
        role: 'DRIVER',
        avatarUrl: '/src/assets/images/driver_ibrahim_musa_1795309128443.jpg',
      },
      driverUserSegun: {
        uid: 'demo-driver-segun',
        email: 'segun.adebayo@demo.prodrivers.ng',
        fullName: 'Segun Adebayo',
        phone: '+234 818 331 5092',
        role: 'DRIVER',
        avatarUrl: '/src/assets/images/driver_tunde_balogun_1795309128396.jpg',
      },
      ownerUserEko: {
        uid: 'demo-owner-eko',
        email: 'fleet@ekoexecutive.demo.ng',
        fullName: 'Babajide Sanwo (Eko Executive Fleet)',
        phone: '+234 700 356 3533',
        role: 'VEHICLE_OWNER',
      },
      ownerUserIkoyi: {
        uid: 'demo-owner-ikoyi',
        email: 'dispatch@ikoyimobility.demo.ng',
        fullName: 'Folake Coker (Ikoyi Mobility Partners)',
        phone: '+234 809 778 2100',
        role: 'VEHICLE_OWNER',
      },
    };

    const userIds: Record<string, number | null> = {};
    for (const [key, spec] of Object.entries(demoUsersSpec)) {
      const res = await tx.upsertDemoUserIfMissing(spec);
      track('users', res.status);
      userIds[key] = res.id;
    }

    const driverProfilesSpec = [
      {
        key: 'driverChinedu',
        userKey: 'driverUserChinedu',
        fullName: 'Chinedu Okafor',
        photoUrl: '/src/assets/images/driver_chinedu_okafor_1795309128141.jpg',
        location: 'Victoria Island, Lagos',
        serviceAreas: ['Victoria Island', 'Ikoyi', 'Lekki Phase 1', 'Eko Atlantic'],
        yearsExperience: 9,
        bio: 'LASDRI-certified executive chauffeur with nine years supporting banking executives, diplomatic missions, and multinational teams across Victoria Island and Ikoyi. Trained in defensive driving and discreet VIP protocol.',
        categories: ['Executive Chauffeur', 'Corporate Fleet', 'Airport Transfer'],
        languages: ['English', 'Igbo', 'Yoruba'],
        hourlyRateNgn: 4500,
        dailyRateNgn: 28000,
        weeklyRateNgn: 165000,
        monthlyRateNgn: 580000,
        ratingAvg: '4.95',
        totalTrips: 312,
        verificationStatus: 'VERIFIED',
        availabilityStatus: 'AVAILABLE',
      },
      {
        key: 'driverTunde',
        userKey: 'driverUserTunde',
        fullName: 'Tunde Balogun',
        photoUrl: '/src/assets/images/driver_tunde_balogun_1795309128396.jpg',
        location: 'Ikeja GRA, Lagos',
        serviceAreas: ['Ikeja GRA', 'Murtala Muhammed Airport', 'Maryland', 'Victoria Island'],
        yearsExperience: 11,
        bio: 'Senior corporate & airport protocol driver specialising in punctual MMA2/MMIA pickups, Mainland-to-Island executive commutes, and multi-stop business itineraries.',
        categories: ['Airport Transfer', 'Corporate Fleet', 'Executive Chauffeur'],
        languages: ['English', 'Yoruba', 'Pidgin'],
        hourlyRateNgn: 4000,
        dailyRateNgn: 25000,
        weeklyRateNgn: 148000,
        monthlyRateNgn: 520000,
        ratingAvg: '4.88',
        totalTrips: 428,
        verificationStatus: 'VERIFIED',
        availabilityStatus: 'AVAILABLE',
      },
      {
        key: 'driverAmaka',
        userKey: 'driverUserAmaka',
        fullName: 'Amaka Nwosu',
        photoUrl: '/src/assets/images/driver_amaka_nwosu_1795309128080.jpg',
        location: 'Lekki Phase 1, Lagos',
        serviceAreas: ['Lekki Phase 1', 'Victoria Island', 'Ikoyi', 'Oniru'],
        yearsExperience: 7,
        bio: 'Poised corporate and family chauffeur known for spotless vehicle etiquette, calm route navigation across Lekki–Epe corridor, and reliable school/executive schedules.',
        categories: ['Executive Chauffeur', 'Special Events', 'Corporate Fleet'],
        languages: ['English', 'Igbo'],
        hourlyRateNgn: 4200,
        dailyRateNgn: 26500,
        weeklyRateNgn: 155000,
        monthlyRateNgn: 540000,
        ratingAvg: '4.92',
        totalTrips: 215,
        verificationStatus: 'VERIFIED',
        availabilityStatus: 'AVAILABLE',
      },
      {
        key: 'driverIbrahim',
        userKey: 'driverUserIbrahim',
        fullName: 'Ibrahim Musa',
        photoUrl: '/src/assets/images/driver_ibrahim_musa_1795309128443.jpg',
        location: 'Ikoyi, Lagos',
        serviceAreas: ['Ikoyi', 'Victoria Island', 'Ibadan', 'Abeokuta'],
        yearsExperience: 10,
        bio: 'Long-distance intercity and diplomatic convoy specialist experienced on Lagos–Ibadan, Lagos–Abeokuta, and South-West highway corridors with full defensive certification.',
        categories: ['Intercity', 'Protocol & VIP', 'SUV Specialist'],
        languages: ['English', 'Hausa', 'Yoruba'],
        hourlyRateNgn: 4800,
        dailyRateNgn: 32000,
        weeklyRateNgn: 190000,
        monthlyRateNgn: 660000,
        ratingAvg: '4.90',
        totalTrips: 274,
        verificationStatus: 'VERIFIED',
        availabilityStatus: 'AVAILABLE',
      },
      {
        key: 'driverSegun',
        userKey: 'driverUserSegun',
        fullName: 'Segun Adebayo',
        photoUrl: '/src/assets/images/driver_tunde_balogun_1795309128396.jpg',
        location: 'Yaba, Lagos',
        serviceAreas: ['Yaba', 'Surulere', 'Ikeja'],
        yearsExperience: 5,
        bio: 'Experienced corporate shuttle and private sedan driver currently completing LASDRI and background verification checks.',
        categories: ['Corporate Fleet', 'Daily Commute'],
        languages: ['English', 'Yoruba'],
        hourlyRateNgn: 3200,
        dailyRateNgn: 20000,
        weeklyRateNgn: 120000,
        monthlyRateNgn: 410000,
        ratingAvg: '4.70',
        totalTrips: 14,
        verificationStatus: 'PENDING',
        availabilityStatus: 'AVAILABLE',
      },
    ];

    const driverIds: Record<string, number> = {};
    for (const spec of driverProfilesSpec) {
      const userId = userIds[spec.userKey];
      if (!userId) continue;
      const { key: profileKey, userKey: _u, ...profileData } = spec;
      const res = await tx.insertDemoDriverProfileIfMissing({
        userId,
        ...profileData,
      });
      track('driver_profiles', res.status);
      driverIds[profileKey] = res.id;
    }

    const now = new Date();
    const docSpecs = [
      { driverKey: 'driverChinedu', docType: 'DRIVERS_LICENSE', documentNumber: 'FRSC-LAG-8824109', status: 'VERIFIED', verifiedAt: now },
      { driverKey: 'driverChinedu', docType: 'LASDRI_CERT', documentNumber: 'LASDRI-2025-4410', status: 'VERIFIED', verifiedAt: now },
      { driverKey: 'driverChinedu', docType: 'NIN_ID', documentNumber: 'NIN-***-9012', status: 'VERIFIED', verifiedAt: now },
      { driverKey: 'driverTunde', docType: 'DRIVERS_LICENSE', documentNumber: 'FRSC-IKJ-5520193', status: 'VERIFIED', verifiedAt: now },
      { driverKey: 'driverTunde', docType: 'LASDRI_CERT', documentNumber: 'LASDRI-2025-1192', status: 'VERIFIED', verifiedAt: now },
      { driverKey: 'driverAmaka', docType: 'DRIVERS_LICENSE', documentNumber: 'FRSC-LKK-3301842', status: 'VERIFIED', verifiedAt: now },
      { driverKey: 'driverAmaka', docType: 'LASDRI_CERT', documentNumber: 'LASDRI-2026-0831', status: 'VERIFIED', verifiedAt: now },
      { driverKey: 'driverIbrahim', docType: 'DRIVERS_LICENSE', documentNumber: 'FRSC-IKY-7741290', status: 'VERIFIED', verifiedAt: now },
      { driverKey: 'driverSegun', docType: 'DRIVERS_LICENSE', documentNumber: 'FRSC-YBA-1940221', status: 'PENDING' },
    ];

    for (const doc of docSpecs) {
      const driverId = driverIds[doc.driverKey];
      if (!driverId) continue;
      const outcome = await tx.insertDriverDocumentIfMissing({
        driverId,
        docType: doc.docType,
        documentNumber: doc.documentNumber,
        status: doc.status,
        verifiedAt: doc.verifiedAt,
      });
      track('driver_documents', outcome);
    }

    const ownerIds: Record<string, number> = {};
    const ownersSpec = [
      {
        key: 'ownerEko',
        userKey: 'ownerUserEko',
        companyName: 'Eko Executive Fleet Ltd',
        location: 'Victoria Island, Lagos',
        contactPhone: '+234 700 356 3533',
        verificationStatus: 'VERIFIED',
      },
      {
        key: 'ownerIkoyi',
        userKey: 'ownerUserIkoyi',
        companyName: 'Ikoyi Mobility Partners',
        location: 'Ikoyi, Lagos',
        contactPhone: '+234 809 778 2100',
        verificationStatus: 'VERIFIED',
      },
    ];
    for (const spec of ownersSpec) {
      const userId = userIds[spec.userKey];
      if (!userId) continue;
      const res = await tx.insertDemoVehicleOwnerIfMissing({
        userId,
        companyName: spec.companyName,
        location: spec.location,
        contactPhone: spec.contactPhone,
        verificationStatus: spec.verificationStatus,
      });
      track('vehicle_owners', res.status);
      ownerIds[spec.key] = res.id;
    }

    const vehiclesSpec = [
      {
        key: 'vRangeRover',
        ownerKey: 'ownerEko',
        make: 'Land Rover',
        model: 'Range Rover Autobiography',
        year: 2024,
        category: 'LUXURY',
        transmission: 'AUTOMATIC',
        fuelType: 'Petrol',
        seats: 5,
        location: 'Victoria Island, Lagos',
        plateNumber: 'LND-482-EV',
        description:
          'Flagship long-wheelbase Range Rover Autobiography maintained to diplomatic standards. Features rear executive seating, dual-zone climate control, and tinted privacy glass for Lagos Island & airport transfers.',
        features: [
          'Executive Rear Lounge',
          'Dual-Zone Climate AC',
          'Panoramic Roof',
          'In-Car Wi-Fi & USB-C',
          'Comprehensive Insurance',
        ],
        requirements: [
          'Chauffeur-driven only for Victoria Island & Ikoyi bookings',
          'Valid government-issued ID required at dispatch',
          '12-hour daily operational window (extra hours billed pro-rata)',
        ],
        dailyRateNgn: 220000,
        weeklyRateNgn: 1350000,
        monthlyRateNgn: 4800000,
        chauffeurSurchargeDailyNgn: 25000,
        allowsSelfDrive: false,
        allowsChauffeur: true,
        approvalStatus: 'APPROVED',
        availabilityStatus: 'AVAILABLE',
        primaryImageUrl: '/src/assets/images/vehicle_luxury_suv_1795309127017.jpg',
      },
      {
        key: 'vMercedesE300',
        ownerKey: 'ownerEko',
        make: 'Mercedes-Benz',
        model: 'E300 AMG Line',
        year: 2023,
        category: 'SEDAN',
        transmission: 'AUTOMATIC',
        fuelType: 'Petrol',
        seats: 5,
        location: 'Ikoyi, Lagos',
        plateNumber: 'IKY-219-MB',
        description:
          'Refined executive sedan ideal for corporate boardroom visits, hotel transfers, and client hospitality across Ikoyi and Victoria Island.',
        features: [
          'Leather Interior',
          'Apple CarPlay',
          'Rear Sunshades',
          'Comprehensive Insurance',
        ],
        requirements: [
          'Valid FRSC driver’s licence for self-drive option',
          'Refundable caution deposit handled upon vehicle inspection',
        ],
        dailyRateNgn: 135000,
        weeklyRateNgn: 820000,
        monthlyRateNgn: 2950000,
        chauffeurSurchargeDailyNgn: 20000,
        allowsSelfDrive: true,
        allowsChauffeur: true,
        approvalStatus: 'APPROVED',
        availabilityStatus: 'AVAILABLE',
        primaryImageUrl: '/src/assets/images/vehicle_exec_sedan_1795309126661.jpg',
      },
      {
        key: 'vCorolla',
        ownerKey: 'ownerIkoyi',
        make: 'Toyota',
        model: 'Corolla SE',
        year: 2023,
        category: 'ECONOMY',
        transmission: 'AUTOMATIC',
        fuelType: 'Petrol',
        seats: 5,
        location: 'Ikeja GRA, Lagos',
        plateNumber: 'IKJ-704-TC',
        description:
          'Fuel-efficient, icy-AC modern compact sedan ideal for daily Lagos commutes, business errands, and flexible self-drive or chauffeur bookings.',
        features: ['Fuel Efficient 2.0L', 'Reverse Camera', 'Bluetooth Audio', 'Full AC'],
        requirements: [
          'Minimum 23 years old with valid Nigerian driver’s licence (self-drive)',
          'Fuel policy: Return at same fuel level',
        ],
        dailyRateNgn: 55000,
        weeklyRateNgn: 340000,
        monthlyRateNgn: 1250000,
        chauffeurSurchargeDailyNgn: 15000,
        allowsSelfDrive: true,
        allowsChauffeur: true,
        approvalStatus: 'APPROVED',
        availabilityStatus: 'AVAILABLE',
        primaryImageUrl: '/src/assets/images/vehicle_economy_compact_1795309127763.jpg',
      },
      {
        key: 'vPrado',
        ownerKey: 'ownerIkoyi',
        make: 'Toyota',
        model: 'Land Cruiser Prado VX',
        year: 2023,
        category: 'SUV',
        transmission: 'AUTOMATIC',
        fuelType: 'Petrol',
        seats: 7,
        location: 'Lekki Phase 1, Lagos',
        plateNumber: 'LKK-910-PR',
        description:
          'Rugged yet refined 7-seater SUV built for Lagos Island, Lekki–Epe expressway, and intercity Southwest trips with generous luggage capacity.',
        features: ['7-Seat Configuration', '4WD Terrain Control', 'Dual-Zone AC', 'Roof Rails'],
        requirements: [
          'Valid ID required prior to key handover',
          'Intercity clearance available for Ibadan, Abeokuta & Benin',
        ],
        dailyRateNgn: 165000,
        weeklyRateNgn: 990000,
        monthlyRateNgn: 3600000,
        chauffeurSurchargeDailyNgn: 20000,
        allowsSelfDrive: true,
        allowsChauffeur: true,
        approvalStatus: 'APPROVED',
        availabilityStatus: 'AVAILABLE',
        primaryImageUrl: '/src/assets/images/vehicle_luxury_suv_1795309127017.jpg',
      },
      {
        key: 'vVClass',
        ownerKey: 'ownerEko',
        make: 'Mercedes-Benz',
        model: 'V-Class V250 Avantgarde',
        year: 2023,
        category: 'VAN',
        transmission: 'AUTOMATIC',
        fuelType: 'Diesel',
        seats: 7,
        location: 'Victoria Island, Lagos',
        plateNumber: 'EKO-512-VC',
        description:
          'Executive 7-passenger conference van with face-to-face captain seats, ideal for C-suite delegations, airport arrivals, and diplomatic roadshows.',
        features: [
          'Captain Lounge Seating',
          'Sliding Electric Doors',
          'Power Outlets',
          'Privacy Glass',
        ],
        requirements: [
          'Chauffeur-driven only',
          'Flight number recommended for MMIA airport pickups',
        ],
        dailyRateNgn: 185000,
        weeklyRateNgn: 1120000,
        monthlyRateNgn: 4100000,
        chauffeurSurchargeDailyNgn: 22000,
        allowsSelfDrive: false,
        allowsChauffeur: true,
        approvalStatus: 'APPROVED',
        availabilityStatus: 'AVAILABLE',
        primaryImageUrl: '/src/assets/images/vehicle_executive_van_1795309127419.jpg',
      },
      {
        key: 'vHiaceBus',
        ownerKey: 'ownerIkoyi',
        make: 'Toyota',
        model: 'Hiace Executive Shuttle',
        year: 2022,
        category: 'BUS',
        transmission: 'MANUAL',
        fuelType: 'Petrol',
        seats: 14,
        location: 'Yaba, Lagos',
        plateNumber: 'YBA-334-HS',
        description:
          'High-roof 14-seater corporate and event shuttle bus with strong rear cabin cooling, well-suited for conferences, weddings, and team offsites.',
        features: [
          '14 Reclining Seats',
          'Rear Cabin AC',
          'PA Microphone Ready',
          'Large Luggage Bay',
        ],
        requirements: [
          'Chauffeur-driven only',
          'Advance route itinerary required for multi-stop events',
        ],
        dailyRateNgn: 115000,
        weeklyRateNgn: 690000,
        monthlyRateNgn: 2450000,
        chauffeurSurchargeDailyNgn: 18000,
        allowsSelfDrive: false,
        allowsChauffeur: true,
        approvalStatus: 'APPROVED',
        availabilityStatus: 'AVAILABLE',
        primaryImageUrl: '/src/assets/images/vehicle_executive_van_1795309127419.jpg',
      },
      {
        key: 'vPendingLexus',
        ownerKey: 'ownerIkoyi',
        make: 'Lexus',
        model: 'RX 350 F-Sport',
        year: 2024,
        category: 'SUV',
        transmission: 'AUTOMATIC',
        fuelType: 'Petrol',
        seats: 5,
        location: 'Ikoyi, Lagos',
        plateNumber: 'IKY-881-LX',
        description:
          'Newly onboarded 2024 Lexus RX 350 F-Sport awaiting ProDrivers fleet safety inspection and admin approval.',
        features: ['Panoramic Roof', 'Mark Levinson Audio', 'Adaptive Cruise'],
        requirements: ['Chauffeur or vetted self-drive'],
        dailyRateNgn: 150000,
        weeklyRateNgn: 920000,
        monthlyRateNgn: 3300000,
        chauffeurSurchargeDailyNgn: 20000,
        allowsSelfDrive: true,
        allowsChauffeur: true,
        approvalStatus: 'PENDING',
        availabilityStatus: 'AVAILABLE',
        primaryImageUrl: '/src/assets/images/vehicle_luxury_suv_1795309127017.jpg',
      },
    ];

    const vehicleIds: Record<string, number> = {};
    for (const spec of vehiclesSpec) {
      const ownerId = ownerIds[spec.ownerKey];
      if (!ownerId) continue;
      const { key: vKey, ownerKey: _o, ...vehicleData } = spec;
      const res = await tx.insertDemoVehicleIfMissing({
        ownerId,
        ...vehicleData,
      });
      track('vehicles', res.status);
      vehicleIds[vKey] = res.id;
    }

    const imageSpecs = [
      { vehicleKey: 'vRangeRover', imageUrl: '/src/assets/images/vehicle_luxury_suv_1795309127017.jpg', caption: 'Exterior three-quarter profile', sortOrder: 0 },
      { vehicleKey: 'vRangeRover', imageUrl: '/src/assets/images/hero_lagos_chauffeur_1795309126635.jpg', caption: 'Victoria Island executive arrival service', sortOrder: 1 },
      { vehicleKey: 'vMercedesE300', imageUrl: '/src/assets/images/vehicle_exec_sedan_1795309126661.jpg', caption: 'Mercedes-Benz E300 front exterior', sortOrder: 0 },
      { vehicleKey: 'vCorolla', imageUrl: '/src/assets/images/vehicle_economy_compact_1795309127763.jpg', caption: 'Pearl white Toyota Corolla SE', sortOrder: 0 },
      { vehicleKey: 'vPrado', imageUrl: '/src/assets/images/vehicle_luxury_suv_1795309127017.jpg', caption: 'SUV exterior view', sortOrder: 0 },
      { vehicleKey: 'vVClass', imageUrl: '/src/assets/images/vehicle_executive_van_1795309127419.jpg', caption: 'Executive terminal arrival', sortOrder: 0 },
      { vehicleKey: 'vHiaceBus', imageUrl: '/src/assets/images/vehicle_executive_van_1795309127419.jpg', caption: 'Corporate shuttle configuration', sortOrder: 0 },
      { vehicleKey: 'vPendingLexus', imageUrl: '/src/assets/images/vehicle_luxury_suv_1795309127017.jpg', caption: 'Pending inspection photo', sortOrder: 0 },
    ];
    for (const img of imageSpecs) {
      const vehicleId = vehicleIds[img.vehicleKey];
      if (!vehicleId) continue;
      track(
        'vehicle_images',
        await tx.insertVehicleImageIfMissing({
          vehicleId,
          imageUrl: img.imageUrl,
          caption: img.caption,
          sortOrder: img.sortOrder,
        })
      );
    }

    const pastStart = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
    const pastEnd = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);
    const past2Start = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000);
    const past2End = new Date(now.getTime() - 4 * 24 * 60 * 60 * 1000);
    const futureStart = new Date(now.getTime() + 4 * 24 * 60 * 60 * 1000);
    const futureEnd = new Date(now.getTime() + 6 * 24 * 60 * 60 * 1000);
    const future2Start = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
    const future2End = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);

    const bookingIds: Record<string, number> = {};
    const bookingsSpec = [
      {
        key: 'bCompleted1',
        bookingCode: 'PD-8841LA',
        customerKey: 'customerAdaeze',
        driverKey: 'driverChinedu',
        vehicleKey: 'vMercedesE300',
        serviceType: 'CORPORATE',
        rentalOption: 'CHAUFFEUR',
        durationUnit: 'DAILY',
        durationCount: 2,
        startDate: pastStart,
        endDate: pastEnd,
        pickupLocation: 'Eko Hotel & Suites, Victoria Island',
        destination: 'Ikoyi Links Road',
        customerName: 'Adaeze Eze',
        customerPhone: '+234 809 412 8890',
        customerEmail: 'adaeze.eze@demo.prodrivers.ng',
        subtotalNgn: 326000,
        platformFeeNgn: 32600,
        totalAmountNgn: 358600,
        status: 'COMPLETED',
        driverDecision: 'ACCEPTED',
        ownerDecision: 'ACCEPTED',
      },
      {
        key: 'bCompleted2',
        bookingCode: 'PD-9104MM',
        customerKey: 'customerTobi',
        driverKey: 'driverTunde',
        vehicleKey: null,
        serviceType: 'AIRPORT_TRANSFER',
        rentalOption: 'DRIVER_ONLY',
        durationUnit: 'DAILY',
        durationCount: 1,
        startDate: past2Start,
        endDate: past2End,
        pickupLocation: 'Murtala Muhammed International Airport, Ikeja',
        destination: 'Admiralty Way, Lekki Phase 1',
        customerName: 'Tobi Adeyemi',
        customerPhone: '+234 812 553 2041',
        customerEmail: 'tobi.adeyemi@demo.prodrivers.ng',
        subtotalNgn: 33000,
        platformFeeNgn: 3300,
        totalAmountNgn: 36300,
        status: 'COMPLETED',
        driverDecision: 'ACCEPTED',
        ownerDecision: null,
      },
      {
        key: 'bConfirmed',
        bookingCode: 'PD-3012VI',
        customerKey: 'customerAdaeze',
        driverKey: 'driverAmaka',
        vehicleKey: 'vRangeRover',
        serviceType: 'CHAUFFEUR_CAR',
        rentalOption: 'CHAUFFEUR',
        durationUnit: 'DAILY',
        durationCount: 2,
        startDate: futureStart,
        endDate: futureEnd,
        pickupLocation: 'Bourdillon Road, Ikoyi',
        destination: 'Victoria Island Financial District',
        customerName: 'Adaeze Eze',
        customerPhone: '+234 809 412 8890',
        customerEmail: 'adaeze.eze@demo.prodrivers.ng',
        subtotalNgn: 493000,
        platformFeeNgn: 49300,
        totalAmountNgn: 542300,
        status: 'CONFIRMED',
        driverDecision: 'ACCEPTED',
        ownerDecision: 'ACCEPTED',
      },
      {
        key: 'bAwaiting',
        bookingCode: 'PD-4490LK',
        customerKey: 'customerTobi',
        driverKey: null,
        vehicleKey: 'vCorolla',
        serviceType: 'CAR_RENTAL',
        rentalOption: 'SELF_DRIVE',
        durationUnit: 'DAILY',
        durationCount: 1,
        startDate: future2Start,
        endDate: future2End,
        pickupLocation: 'Ikeja GRA, Lagos',
        destination: 'Lagos Mainland',
        customerName: 'Tobi Adeyemi',
        customerPhone: '+234 812 553 2041',
        customerEmail: 'tobi.adeyemi@demo.prodrivers.ng',
        subtotalNgn: 55000,
        platformFeeNgn: 5500,
        totalAmountNgn: 60500,
        status: 'AWAITING_PAYMENT',
        driverDecision: null,
        ownerDecision: 'PENDING',
      },
    ];

    for (const spec of bookingsSpec) {
      const customerId = userIds[spec.customerKey];
      const driverId = spec.driverKey ? driverIds[spec.driverKey] ?? null : null;
      const vehicleId = spec.vehicleKey ? vehicleIds[spec.vehicleKey] ?? null : null;
      if (!customerId) continue;
      if (spec.driverKey && !driverId) continue;
      if (spec.vehicleKey && !vehicleId) continue;

      const res = await tx.insertDemoBookingIfMissing({
        bookingCode: spec.bookingCode,
        customerId,
        driverId,
        vehicleId,
        serviceType: spec.serviceType,
        rentalOption: spec.rentalOption,
        durationUnit: spec.durationUnit,
        durationCount: spec.durationCount,
        startDate: spec.startDate,
        endDate: spec.endDate,
        pickupLocation: spec.pickupLocation,
        destination: spec.destination,
        customerName: spec.customerName,
        customerPhone: spec.customerPhone,
        customerEmail: spec.customerEmail,
        subtotalNgn: spec.subtotalNgn,
        platformFeeNgn: spec.platformFeeNgn,
        totalAmountNgn: spec.totalAmountNgn,
        status: spec.status,
        driverDecision: spec.driverDecision,
        ownerDecision: spec.ownerDecision,
      });
      track('bookings', res.status);
      bookingIds[spec.key] = res.id;
    }

    const logSpecs = [
      {
        bookingKey: 'bCompleted1',
        fromStatus: 'CONFIRMED',
        toStatus: 'COMPLETED',
        actorKey: 'adminUser',
        note: 'Demo corporate trip completed.',
      },
      {
        bookingKey: 'bCompleted2',
        fromStatus: 'CONFIRMED',
        toStatus: 'COMPLETED',
        actorKey: 'adminUser',
        note: 'Demo airport pickup completed.',
      },
      {
        bookingKey: 'bConfirmed',
        fromStatus: 'AWAITING_PAYMENT',
        toStatus: 'CONFIRMED',
        actorKey: 'customerAdaeze',
        note: 'Demo payment verified.',
      },
      {
        bookingKey: 'bAwaiting',
        fromStatus: null,
        toStatus: 'AWAITING_PAYMENT',
        actorKey: 'customerTobi',
        note: 'Demo self-drive booking awaiting payment.',
      },
    ];
    for (const log of logSpecs) {
      const bookingId = bookingIds[log.bookingKey];
      if (!bookingId) continue;
      track(
        'booking_status_logs',
        await tx.insertBookingStatusLogIfMissing({
          bookingId,
          fromStatus: log.fromStatus,
          toStatus: log.toStatus,
          changedByUserId: userIds[log.actorKey] ?? null,
          note: log.note,
        })
      );
    }

    const paymentsSpec = [
      {
        bookingKey: 'bCompleted1',
        userKey: 'customerAdaeze',
        reference: 'PSK_DEMO_8841LA',
        amountNgn: 358600,
        channel: 'card',
        paidAt: pastStart,
        description: 'Demo payment for PD-8841LA',
      },
      {
        bookingKey: 'bCompleted2',
        userKey: 'customerTobi',
        reference: 'PSK_DEMO_9104MM',
        amountNgn: 36300,
        channel: 'bank_transfer',
        paidAt: past2Start,
        description: 'Demo payment for PD-9104MM',
      },
      {
        bookingKey: 'bConfirmed',
        userKey: 'customerAdaeze',
        reference: 'PSK_DEMO_3012VI',
        amountNgn: 542300,
        channel: 'card',
        paidAt: now,
        description: 'Demo payment for PD-3012VI',
      },
    ];

    for (const pSpec of paymentsSpec) {
      const bookingId = bookingIds[pSpec.bookingKey];
      const userId = userIds[pSpec.userKey];
      if (!bookingId || !userId) continue;

      const pRes = await tx.insertDemoPaymentIfMissing({
        bookingId,
        reference: pSpec.reference,
        provider: 'PAYSTACK',
        amountNgn: pSpec.amountNgn,
        status: 'PAID',
        channel: pSpec.channel,
        paidAt: pSpec.paidAt,
        providerPayload: { demo: true, seeded: true },
      });
      track('payments', pRes.status);

      track(
        'transactions',
        await tx.insertDemoTransactionIfMissing({
          paymentId: pRes.id,
          bookingId,
          userId,
          type: 'CUSTOMER_PAYMENT',
          amountNgn: pSpec.amountNgn,
          reference: pSpec.reference,
          description: pSpec.description,
        })
      );
    }

    const reviewsSpec = [
      {
        bookingKey: 'bCompleted1',
        customerKey: 'customerAdaeze',
        driverKey: 'driverChinedu',
        vehicleKey: 'vMercedesE300',
        rating: 5,
        comment:
          'Demo review: Chinedu arrived fifteen minutes ahead of our Victoria Island board meetings and navigated Lekki–Ikoyi traffic effortlessly.',
      },
      {
        bookingKey: 'bCompleted2',
        customerKey: 'customerTobi',
        driverKey: 'driverTunde',
        vehicleKey: null,
        rating: 5,
        comment:
          'Demo review: Seamless late-evening pickup from Murtala Muhammed International Airport straight to Lekki Phase 1.',
      },
    ];

    for (const rev of reviewsSpec) {
      const bookingId = bookingIds[rev.bookingKey];
      const customerId = userIds[rev.customerKey];
      const driverId = rev.driverKey ? driverIds[rev.driverKey] ?? null : null;
      const vehicleId = rev.vehicleKey ? vehicleIds[rev.vehicleKey] ?? null : null;
      if (!bookingId || !customerId) continue;

      track(
        'reviews',
        await tx.insertDemoReviewIfMissing({
          bookingId,
          customerId,
          driverId,
          vehicleId,
          rating: rev.rating,
          comment: rev.comment,
        })
      );
    }

    if (driverIds.driverIbrahim) {
      track(
        'availability_blocks',
        await tx.insertAvailabilityBlockIfMissing({
          targetType: 'DRIVER',
          targetId: driverIds.driverIbrahim,
          startDate: new Date(now.getTime() + 9 * 24 * 60 * 60 * 1000),
          endDate: new Date(now.getTime() + 11 * 24 * 60 * 60 * 1000),
          reason: 'Demo Scheduled Intercity Charter',
        })
      );
    }
  });

  return {
    environment: policy.environment,
    insertedCounts,
    skippedCounts,
    protectedRealUsers,
  };
}

function parseCliTarget(argv: string[]): SeedTargetMode | undefined {
  for (const arg of argv) {
    if (arg.startsWith('--target=')) {
      const value = arg.slice('--target='.length).trim().toLowerCase();
      if (value === 'development' || value === 'preview') {
        return value;
      }
      throw new SeedForbiddenError(
        `Invalid seed target "${value}". Expected "development" or "preview".`,
        'unknown'
      );
    }
  }
  return undefined;
}

const invokedDirectly = (() => {
  try {
    if (typeof process === 'undefined' || !process.argv[1]) return false;
    return (
      path.resolve(process.argv[1]) ===
      path.resolve(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  dotenv.config();
  let cliTarget: SeedTargetMode | undefined;
  try {
    cliTarget = parseCliTarget(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  runIdempotentSeed({
    env: process.env,
    target: cliTarget,
    requireDatabaseConfig: true,
  })
    .then((summary) => {
      console.log(
        `ProDrivers demo seed completed (${summary.environment}). Inserted:`,
        JSON.stringify(summary.insertedCounts),
        'Skipped existing:',
        JSON.stringify(summary.skippedCounts),
        'Protected real users:',
        summary.protectedRealUsers
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error('Seed refused or failed:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
