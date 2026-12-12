-- Migration: Booking concurrency & date integrity constraints
-- Requires PostgreSQL btree_gist extension to combine integer equality (=)
-- with timestamp range overlap (&&) inside GiST exclusion constraints.

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Indexes supporting conflict and schedule lookups
CREATE INDEX IF NOT EXISTS idx_availability_blocks_target_window
  ON availability_blocks (target_type, target_id, start_date, end_date);

CREATE INDEX IF NOT EXISTS idx_bookings_driver_window
  ON bookings (driver_id, start_date, end_date);

CREATE INDEX IF NOT EXISTS idx_bookings_vehicle_window
  ON bookings (vehicle_id, start_date, end_date);

CREATE INDEX IF NOT EXISTS idx_bookings_customer_created
  ON bookings (customer_id, created_at);

-- Check constraints for availability_blocks
ALTER TABLE availability_blocks
  DROP CONSTRAINT IF EXISTS chk_availability_blocks_window,
  ADD CONSTRAINT chk_availability_blocks_window CHECK (end_date > start_date);

ALTER TABLE availability_blocks
  DROP CONSTRAINT IF EXISTS chk_availability_blocks_target_type,
  ADD CONSTRAINT chk_availability_blocks_target_type CHECK (target_type IN ('DRIVER', 'VEHICLE'));

-- Check constraints for bookings
ALTER TABLE bookings
  DROP CONSTRAINT IF EXISTS chk_bookings_date_order,
  ADD CONSTRAINT chk_bookings_date_order CHECK (end_date > start_date);

ALTER TABLE bookings
  DROP CONSTRAINT IF EXISTS chk_bookings_duration_bounds,
  ADD CONSTRAINT chk_bookings_duration_bounds CHECK (duration_count >= 1 AND duration_count <= 365);

ALTER TABLE bookings
  DROP CONSTRAINT IF EXISTS chk_bookings_resource_required,
  ADD CONSTRAINT chk_bookings_resource_required CHECK (driver_id IS NOT NULL OR vehicle_id IS NOT NULL);

ALTER TABLE bookings
  DROP CONSTRAINT IF EXISTS chk_bookings_status_valid,
  ADD CONSTRAINT chk_bookings_status_valid CHECK (
    status IN (
      'PENDING',
      'AWAITING_PAYMENT',
      'CONFIRMED',
      'IN_PROGRESS',
      'COMPLETED',
      'CANCELLED',
      'REFUNDED'
    )
  );

-- Exclusion constraints: guarantee PostgreSQL never permits two overlapping active bookings
-- for the same driver or the same vehicle across concurrent transactions.
-- Half-open interval '[)' permits immediate back-to-back bookings where prev.end_date = next.start_date.
ALTER TABLE bookings
  DROP CONSTRAINT IF EXISTS excl_bookings_no_driver_overlap;
ALTER TABLE bookings
  ADD CONSTRAINT excl_bookings_no_driver_overlap
  EXCLUDE USING gist (
    driver_id WITH =,
    tsrange(start_date, end_date, '[)') WITH &&
  )
  WHERE (
    driver_id IS NOT NULL
    AND status IN ('PENDING', 'AWAITING_PAYMENT', 'CONFIRMED', 'IN_PROGRESS')
  );

ALTER TABLE bookings
  DROP CONSTRAINT IF EXISTS excl_bookings_no_vehicle_overlap;
ALTER TABLE bookings
  ADD CONSTRAINT excl_bookings_no_vehicle_overlap
  EXCLUDE USING gist (
    vehicle_id WITH =,
    tsrange(start_date, end_date, '[)') WITH &&
  )
  WHERE (
    vehicle_id IS NOT NULL
    AND status IN ('PENDING', 'AWAITING_PAYMENT', 'CONFIRMED', 'IN_PROGRESS')
  );
