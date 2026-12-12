import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  assertValidBookingTransition,
  BookingConflictError,
  BookingTransitionError,
  BookingValidationError,
  createTransactionalBooking,
  isValidBookingTransition,
  mapPostgresBookingError,
  validateAvailabilityBlockDates,
  validateBookingDatesAndInput,
  type BookingRecord,
  type BookingRepository,
  type BookingTxContext,
  type CreateBookingPayload,
  type LockedDriverRecord,
  type LockedOwnerRecord,
  type LockedVehicleRecord,
} from '../src/server/bookings.ts';
import type { PricingQuoteResult } from '../src/server/pricing.ts';

class AsyncMutex {
  private locked = false;
  private queue: Array<() => void> = [];

  async acquire(): Promise<() => void> {
    if (!this.locked) {
      this.locked = true;
      return () => this.release();
    }
    await new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
    return () => this.release();
  }

  private release() {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.locked = false;
    }
  }
}

interface TestAvailabilityBlock {
  targetType: 'DRIVER' | 'VEHICLE';
  targetId: number;
  startDate: Date;
  endDate: Date;
}

class InMemoryLockingBookingRepository implements BookingRepository {
  drivers = new Map<number, LockedDriverRecord>();
  vehicles = new Map<number, LockedVehicleRecord>();
  owners = new Map<number, LockedOwnerRecord>();
  bookings: BookingRecord[] = [];
  blocks: TestAvailabilityBlock[] = [];
  lockOrderLog: string[] = [];

  private driverMutexes = new Map<number, AsyncMutex>();
  private vehicleMutexes = new Map<number, AsyncMutex>();
  private nextBookingId = 1;
  private conflictCheckDelayMs: number;
  private failNextInsertWithPgError: unknown | null = null;
  private failInsertCountRemaining = 0;

  constructor(options?: { conflictCheckDelayMs?: number }) {
    this.conflictCheckDelayMs = options?.conflictCheckDelayMs ?? 15;
  }

  seedVerifiedDriver(id = 1, userId = 10): LockedDriverRecord {
    const rec: LockedDriverRecord = {
      id,
      userId,
      fullName: `Driver ${id}`,
      verificationStatus: 'VERIFIED',
      availabilityStatus: 'AVAILABLE',
    };
    this.drivers.set(id, rec);
    return rec;
  }

  seedApprovedVehicle(
    id = 1,
    ownerId = 1,
    ownerUserId = 20
  ): LockedVehicleRecord {
    this.owners.set(ownerId, {
      id: ownerId,
      userId: ownerUserId,
      verificationStatus: 'VERIFIED',
    });
    const veh: LockedVehicleRecord = {
      id,
      ownerId,
      make: 'Toyota',
      model: 'Camry',
      year: 2023,
      approvalStatus: 'APPROVED',
      availabilityStatus: 'AVAILABLE',
      allowsSelfDrive: true,
      allowsChauffeur: true,
    };
    this.vehicles.set(id, veh);
    return veh;
  }

  seedBooking(partial: {
    id?: number;
    customerId?: number;
    driverId?: number | null;
    vehicleId?: number | null;
    startDate: Date;
    endDate: Date;
    status: string;
  }) {
    const id = partial.id ?? this.nextBookingId++;
    const now = new Date();
    this.bookings.push({
      id,
      bookingCode: `PD-SEED${id}`,
      customerId: partial.customerId ?? 999,
      driverId: partial.driverId ?? null,
      vehicleId: partial.vehicleId ?? null,
      serviceType: 'DRIVER_HIRE',
      rentalOption: partial.vehicleId ? 'CHAUFFEUR' : 'DRIVER_ONLY',
      durationUnit: 'DAILY',
      durationCount: 1,
      startDate: partial.startDate,
      endDate: partial.endDate,
      pickupLocation: 'Victoria Island, Lagos',
      destination: 'Ikoyi, Lagos',
      customerName: 'Seeded Customer',
      customerPhone: '+2348000000000',
      customerEmail: 'seed@prodrivers.ng',
      notes: null,
      subtotalNgn: 50000,
      platformFeeNgn: 5000,
      totalAmountNgn: 55000,
      status: partial.status,
      driverDecision: partial.driverId ? 'PENDING' : null,
      ownerDecision: partial.vehicleId ? 'PENDING' : null,
      disputeStatus: 'NONE',
      disputeReason: null,
      isDemo: false,
      createdAt: now,
      updatedAt: now,
    });
  }

  setNextInsertPgError(err: unknown, count = 1) {
    this.failNextInsertWithPgError = err;
    this.failInsertCountRemaining = count;
  }

  private getDriverMutex(id: number): AsyncMutex {
    let m = this.driverMutexes.get(id);
    if (!m) {
      m = new AsyncMutex();
      this.driverMutexes.set(id, m);
    }
    return m;
  }

  private getVehicleMutex(id: number): AsyncMutex {
    let m = this.vehicleMutexes.get(id);
    if (!m) {
      m = new AsyncMutex();
      this.vehicleMutexes.set(id, m);
    }
    return m;
  }

  async runInTransaction<T>(fn: (tx: BookingTxContext) => Promise<T>): Promise<T> {
    const releases: Array<() => void> = [];
    try {
      const ctx: BookingTxContext = {
        lockDriverForUpdate: async (driverId) => {
          this.lockOrderLog.push(`lock:driver:${driverId}`);
          const release = await this.getDriverMutex(driverId).acquire();
          releases.push(release);
          return this.drivers.get(driverId) ?? null;
        },

        lockVehicleForUpdate: async (vehicleId) => {
          this.lockOrderLog.push(`lock:vehicle:${vehicleId}`);
          const release = await this.getVehicleMutex(vehicleId).acquire();
          releases.push(release);
          const vehicle = this.vehicles.get(vehicleId);
          if (!vehicle) return null;
          return {
            vehicle,
            owner: this.owners.get(vehicle.ownerId) ?? null,
          };
        },

        findConflict: async ({ driverId, vehicleId, startDate, endDate }) => {
          // Force async yield so concurrent callers without row locks would race!
          if (this.conflictCheckDelayMs > 0) {
            await new Promise((r) => setTimeout(r, this.conflictCheckDelayMs));
          }

          const activeStatuses = new Set([
            'PENDING',
            'AWAITING_PAYMENT',
            'CONFIRMED',
            'IN_PROGRESS',
          ]);

          if (driverId) {
            const driverOverlap = this.bookings.some(
              (b) =>
                b.driverId === driverId &&
                activeStatuses.has(b.status) &&
                b.startDate < endDate &&
                b.endDate > startDate
            );
            if (driverOverlap) {
              return 'Selected driver already has an overlapping booking during this window.';
            }

            const driverBlocked = this.blocks.some(
              (blk) =>
                blk.targetType === 'DRIVER' &&
                blk.targetId === driverId &&
                blk.startDate < endDate &&
                blk.endDate > startDate
            );
            if (driverBlocked) {
              return 'Selected driver has marked these dates as unavailable.';
            }
          }

          if (vehicleId) {
            const vehicleOverlap = this.bookings.some(
              (b) =>
                b.vehicleId === vehicleId &&
                activeStatuses.has(b.status) &&
                b.startDate < endDate &&
                b.endDate > startDate
            );
            if (vehicleOverlap) {
              return 'Selected vehicle is already reserved during this period.';
            }

            const vehicleBlocked = this.blocks.some(
              (blk) =>
                blk.targetType === 'VEHICLE' &&
                blk.targetId === vehicleId &&
                blk.startDate < endDate &&
                blk.endDate > startDate
            );
            if (vehicleBlocked) {
              return 'Selected vehicle is blocked for maintenance or owner use on those dates.';
            }
          }

          return null;
        },

        computeQuote: async (): Promise<PricingQuoteResult> => ({
          driverFeeNgn: 40000,
          vehicleFeeNgn: 0,
          serviceSurchargeNgn: 0,
          subtotalNgn: 40000,
          commissionRatePct: 10,
          platformFeeNgn: 4000,
          totalAmountNgn: 44000,
          breakdown: [{ label: 'Test Booking', amountNgn: 40000 }],
        }),

        insertBooking: async ({ bookingCode, input, quote }) => {
          if (this.failInsertCountRemaining > 0 && this.failNextInsertWithPgError) {
            this.failInsertCountRemaining--;
            throw this.failNextInsertWithPgError;
          }

          const now = new Date();
          const record: BookingRecord = {
            id: this.nextBookingId++,
            bookingCode,
            customerId: input.customerId,
            driverId: input.driverId,
            vehicleId: input.vehicleId,
            serviceType: input.serviceType,
            rentalOption: input.rentalOption,
            durationUnit: input.durationUnit,
            durationCount: input.durationCount,
            startDate: input.startDate,
            endDate: input.endDate,
            pickupLocation: input.pickupLocation,
            destination: input.destination,
            customerName: input.customerName,
            customerPhone: input.customerPhone,
            customerEmail: input.customerEmail,
            notes: input.notes,
            subtotalNgn: quote.subtotalNgn,
            platformFeeNgn: quote.platformFeeNgn,
            totalAmountNgn: quote.totalAmountNgn,
            status: 'AWAITING_PAYMENT',
            driverDecision: input.driverId ? 'PENDING' : null,
            ownerDecision: input.vehicleId ? 'PENDING' : null,
            disputeStatus: 'NONE',
            disputeReason: null,
            isDemo: false,
            createdAt: now,
            updatedAt: now,
          };
          this.bookings.push(record);
          return record;
        },
      };

      return await fn(ctx);
    } catch (err) {
      const mapped = mapPostgresBookingError(err);
      if (mapped) throw mapped;
      throw err;
    } finally {
      while (releases.length > 0) {
        const release = releases.pop();
        release?.();
      }
    }
  }
}

const FIXED_NOW = new Date('2026-12-15T08:00:00.000Z');

function makePayload(
  overrides: Partial<CreateBookingPayload> = {}
): CreateBookingPayload {
  return {
    customerId: 101,
    driverId: 1,
    vehicleId: null,
    serviceType: 'DRIVER_HIRE',
    rentalOption: 'DRIVER_ONLY',
    durationUnit: 'HOURLY',
    durationCount: 4,
    startDateIso: '2026-12-16T10:00:00.000Z',
    pickupLocation: 'Victoria Island, Lagos',
    destination: 'Ikoyi, Lagos',
    customerName: 'Tunde Adeyemi',
    customerPhone: '+2348012345678',
    customerEmail: 'tunde@prodrivers.ng',
    ...overrides,
  };
}

test('concurrent overlapping bookings for the same driver allow exactly one winner', async () => {
  const repo = new InMemoryLockingBookingRepository({ conflictCheckDelayMs: 25 });
  repo.seedVerifiedDriver(1);

  const reqA = makePayload({
    customerId: 101,
    driverId: 1,
    startDateIso: '2026-12-16T10:00:00.000Z',
    durationUnit: 'HOURLY',
    durationCount: 3, // 10:00 - 13:00
  });
  const reqB = makePayload({
    customerId: 202,
    driverId: 1,
    startDateIso: '2026-12-16T12:00:00.000Z',
    durationUnit: 'HOURLY',
    durationCount: 3, // 12:00 - 15:00 (overlaps 12:00-13:00)
  });

  const results = await Promise.allSettled([
    createTransactionalBooking(reqA, { repository: repo, now: FIXED_NOW }),
    createTransactionalBooking(reqB, { repository: repo, now: FIXED_NOW }),
  ]);

  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter(
    (r): r is PromiseRejectedResult => r.status === 'rejected'
  );

  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reason instanceof BookingConflictError);
  assert.equal(rejected[0].reason.statusCode, 409);
  assert.equal(rejected[0].reason.code, 'DRIVER_UNAVAILABLE');
  assert.equal(repo.bookings.length, 1);
});

test('concurrent overlapping bookings for the same vehicle allow exactly one winner across 8 callers', async () => {
  const repo = new InMemoryLockingBookingRepository({ conflictCheckDelayMs: 10 });
  repo.seedApprovedVehicle(5);

  const attempts = Array.from({ length: 8 }, (_, idx) =>
    createTransactionalBooking(
      makePayload({
        customerId: 300 + idx,
        driverId: null,
        vehicleId: 5,
        serviceType: 'CAR_RENTAL',
        rentalOption: 'SELF_DRIVE',
        durationUnit: 'DAILY',
        durationCount: 2,
        startDateIso: '2026-12-17T09:00:00.000Z',
      }),
      { repository: repo, now: FIXED_NOW }
    )
  );

  const results = await Promise.allSettled(attempts);
  const winners = results.filter((r) => r.status === 'fulfilled');
  const losers = results.filter(
    (r): r is PromiseRejectedResult => r.status === 'rejected'
  );

  assert.equal(winners.length, 1);
  assert.equal(losers.length, 7);
  for (const loser of losers) {
    assert.ok(loser.reason instanceof BookingConflictError);
    assert.equal(loser.reason.statusCode, 409);
    assert.equal(loser.reason.code, 'VEHICLE_UNAVAILABLE');
  }
  assert.equal(repo.bookings.length, 1);
});

test('deterministic lock ordering acquires driver lock before vehicle lock', async () => {
  const repo = new InMemoryLockingBookingRepository({ conflictCheckDelayMs: 5 });
  repo.seedVerifiedDriver(2);
  repo.seedApprovedVehicle(9);

  await createTransactionalBooking(
    makePayload({
      customerId: 101,
      driverId: 2,
      vehicleId: 9,
      serviceType: 'CHAUFFEUR_CAR',
      rentalOption: 'CHAUFFEUR',
      durationUnit: 'DAILY',
      durationCount: 1,
      startDateIso: '2026-12-18T09:00:00.000Z',
    }),
    { repository: repo, now: FIXED_NOW }
  );

  assert.deepEqual(repo.lockOrderLog, ['lock:driver:2', 'lock:vehicle:9']);
});

test('back-to-back adjacent bookings without overlap both succeed concurrently', async () => {
  const repo = new InMemoryLockingBookingRepository({ conflictCheckDelayMs: 10 });
  repo.seedVerifiedDriver(1);

  const slot1 = makePayload({
    customerId: 101,
    driverId: 1,
    startDateIso: '2026-12-16T10:00:00.000Z',
    durationUnit: 'HOURLY',
    durationCount: 2, // 10:00 - 12:00
  });
  const slot2 = makePayload({
    customerId: 102,
    driverId: 1,
    startDateIso: '2026-12-16T12:00:00.000Z',
    durationUnit: 'HOURLY',
    durationCount: 2, // 12:00 - 14:00 (exact boundary)
  });

  const [res1, res2] = await Promise.all([
    createTransactionalBooking(slot1, { repository: repo, now: FIXED_NOW }),
    createTransactionalBooking(slot2, { repository: repo, now: FIXED_NOW }),
  ]);

  assert.equal(res1.booking.status, 'AWAITING_PAYMENT');
  assert.equal(res2.booking.status, 'AWAITING_PAYMENT');
  assert.equal(repo.bookings.length, 2);
});

test('cancelled, completed, and refunded bookings do not block new bookings in the same window', async () => {
  const repo = new InMemoryLockingBookingRepository({ conflictCheckDelayMs: 0 });
  repo.seedVerifiedDriver(1);
  repo.seedApprovedVehicle(3);

  const start = new Date('2026-12-20T09:00:00.000Z');
  const end = new Date('2026-12-21T09:00:00.000Z');
  repo.seedBooking({ driverId: 1, startDate: start, endDate: end, status: 'CANCELLED' });
  repo.seedBooking({ driverId: 1, startDate: start, endDate: end, status: 'COMPLETED' });
  repo.seedBooking({ vehicleId: 3, startDate: start, endDate: end, status: 'REFUNDED' });

  const created = await createTransactionalBooking(
    makePayload({
      driverId: 1,
      vehicleId: 3,
      serviceType: 'CHAUFFEUR_CAR',
      rentalOption: 'CHAUFFEUR',
      durationUnit: 'DAILY',
      durationCount: 1,
      startDateIso: start.toISOString(),
    }),
    { repository: repo, now: FIXED_NOW }
  );

  assert.equal(created.booking.status, 'AWAITING_PAYMENT');
});

test('availability blocks prevent overlapping bookings for drivers and vehicles', async () => {
  const repo = new InMemoryLockingBookingRepository({ conflictCheckDelayMs: 0 });
  repo.seedVerifiedDriver(1);
  repo.blocks.push({
    targetType: 'DRIVER',
    targetId: 1,
    startDate: new Date('2026-12-22T08:00:00.000Z'),
    endDate: new Date('2026-12-22T18:00:00.000Z'),
  });

  await assert.rejects(
    () =>
      createTransactionalBooking(
        makePayload({
          driverId: 1,
          startDateIso: '2026-12-22T10:00:00.000Z',
          durationUnit: 'HOURLY',
          durationCount: 2,
        }),
        { repository: repo, now: FIXED_NOW }
      ),
    (err) => err instanceof BookingConflictError && err.statusCode === 409
  );
});

test('maps PostgreSQL exclusion, serialization, check, and unique errors properly', async () => {
  const driverExclusionErr = {
    message: 'Failed query',
    cause: {
      code: '23P01',
      constraint: 'excl_bookings_no_driver_overlap',
    },
  };
  const mappedDriver = mapPostgresBookingError(driverExclusionErr);
  assert.ok(mappedDriver instanceof BookingConflictError);
  assert.equal(mappedDriver.statusCode, 409);
  assert.equal(mappedDriver.code, 'DRIVER_UNAVAILABLE');

  const vehicleExclusionErr = {
    code: '23P01',
    constraint: 'excl_bookings_no_vehicle_overlap',
  };
  const mappedVehicle = mapPostgresBookingError(vehicleExclusionErr);
  assert.ok(mappedVehicle instanceof BookingConflictError);
  assert.equal(mappedVehicle.statusCode, 409);
  assert.equal(mappedVehicle.code, 'VEHICLE_UNAVAILABLE');

  const serializationErr = mapPostgresBookingError({ code: '40001' });
  assert.ok(serializationErr instanceof BookingConflictError);
  assert.equal(serializationErr.code, 'CONCURRENCY_CONFLICT');

  const checkErr = mapPostgresBookingError({ code: '23514' });
  assert.ok(checkErr instanceof BookingValidationError);
  assert.equal(checkErr.statusCode, 400);

  // Verify bookingCode collision (23505) retries transparently and succeeds on attempt 2
  const repo = new InMemoryLockingBookingRepository({ conflictCheckDelayMs: 0 });
  repo.seedVerifiedDriver(1);
  repo.setNextInsertPgError({ code: '23505', constraint: 'bookings_booking_code_unique' }, 1);
  const created = await createTransactionalBooking(makePayload(), {
    repository: repo,
    now: FIXED_NOW,
  });
  assert.equal(created.booking.status, 'AWAITING_PAYMENT');
});

test('server-side date and booking input validation rejects invalid dates, durations, and options', () => {
  // Invalid date
  assert.throws(
    () =>
      validateBookingDatesAndInput(
        makePayload({ startDateIso: 'not-a-valid-date' }),
        FIXED_NOW
      ),
    (err) => err instanceof BookingValidationError && err.code === 'INVALID_START_DATE'
  );

  // Past start date
  assert.throws(
    () =>
      validateBookingDatesAndInput(
        makePayload({ startDateIso: '2026-12-14T10:00:00.000Z' }),
        FIXED_NOW
      ),
    (err) => err instanceof BookingValidationError && err.code === 'PAST_START_DATE'
  );

  // Too far in future (> 365 days)
  assert.throws(
    () =>
      validateBookingDatesAndInput(
        makePayload({ startDateIso: '2028-02-01T10:00:00.000Z' }),
        FIXED_NOW
      ),
    (err) =>
      err instanceof BookingValidationError && err.code === 'FUTURE_HORIZON_EXCEEDED'
  );

  // Zero, negative, and fractional duration counts
  for (const badCount of [0, -3, 1.5, 999, Number.NaN]) {
    assert.throws(
      () =>
        validateBookingDatesAndInput(
          makePayload({ durationCount: badCount }),
          FIXED_NOW
        ),
      (err) =>
        err instanceof BookingValidationError && err.code === 'INVALID_DURATION_COUNT'
    );
  }

  // Vehicle rentals cannot be HOURLY
  assert.throws(
    () =>
      validateBookingDatesAndInput(
        makePayload({
          driverId: null,
          vehicleId: 1,
          serviceType: 'CAR_RENTAL',
          rentalOption: 'SELF_DRIVE',
          durationUnit: 'HOURLY',
          durationCount: 3,
        }),
        FIXED_NOW
      ),
    (err) =>
      err instanceof BookingValidationError && err.code === 'INVALID_VEHICLE_DURATION'
  );

  // Availability block validation
  assert.throws(
    () =>
      validateAvailabilityBlockDates(
        '2026-12-20T12:00:00.000Z',
        '2026-12-20T12:00:00.000Z',
        FIXED_NOW
      ),
    (err) => err instanceof BookingValidationError && err.code === 'INVALID_DATE_RANGE'
  );

  assert.throws(
    () =>
      validateAvailabilityBlockDates(
        '2026-12-10T00:00:00.000Z',
        '2026-12-12T00:00:00.000Z',
        FIXED_NOW
      ),
    (err) =>
      err instanceof BookingValidationError && err.code === 'PAST_AVAILABILITY_BLOCK'
  );

  const validBlock = validateAvailabilityBlockDates(
    '2026-12-15',
    '2026-12-17',
    FIXED_NOW
  );
  assert.ok(validBlock.endDate > validBlock.startDate);
});

test('booking status transition state machine allows valid paths and blocks illegal transitions', () => {
  assert.equal(isValidBookingTransition('AWAITING_PAYMENT', 'CONFIRMED'), true);
  assert.equal(isValidBookingTransition('CONFIRMED', 'IN_PROGRESS'), true);
  assert.equal(isValidBookingTransition('IN_PROGRESS', 'COMPLETED'), true);
  assert.equal(isValidBookingTransition('CONFIRMED', 'CANCELLED'), true);
  assert.equal(isValidBookingTransition('COMPLETED', 'REFUNDED'), true);

  assert.equal(assertValidBookingTransition('AWAITING_PAYMENT', 'CONFIRMED'), 'CONFIRMED');
  assert.equal(assertValidBookingTransition('confirmed', 'in_progress'), 'IN_PROGRESS');

  const illegalPairs: Array<[string, string]> = [
    ['CANCELLED', 'CONFIRMED'],
    ['CANCELLED', 'IN_PROGRESS'],
    ['REFUNDED', 'CONFIRMED'],
    ['REFUNDED', 'CANCELLED'],
    ['COMPLETED', 'IN_PROGRESS'],
    ['COMPLETED', 'CONFIRMED'],
    ['AWAITING_PAYMENT', 'IN_PROGRESS'],
    ['AWAITING_PAYMENT', 'COMPLETED'],
    ['CONFIRMED', 'CONFIRMED'],
    ['CONFIRMED', 'BOGUS_STATUS'],
  ];

  for (const [from, to] of illegalPairs) {
    assert.throws(
      () => assertValidBookingTransition(from, to),
      (err) => err instanceof BookingTransitionError
    );
  }
});

test('PostgreSQL concurrency migration defines btree_gist and GiST exclusion constraints', () => {
  const migrationPath = path.resolve(
    process.cwd(),
    'drizzle/0001_booking_concurrency_constraints.sql'
  );
  const sql = fs.readFileSync(migrationPath, 'utf8');

  assert.match(sql, /CREATE EXTENSION IF NOT EXISTS btree_gist/i);
  assert.match(sql, /excl_bookings_no_driver_overlap/);
  assert.match(sql, /excl_bookings_no_vehicle_overlap/);
  assert.match(sql, /EXCLUDE USING gist/i);
  assert.match(sql, /tsrange\(start_date, end_date, '\[\)'\) WITH &&/i);
  assert.match(sql, /chk_bookings_date_order/);
  assert.match(sql, /chk_bookings_duration_bounds/);
});
