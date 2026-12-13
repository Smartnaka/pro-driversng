-- Migration: Apply PostgreSQL btree_gist extension, GiST exclusion constraints,
-- and full booking domain integrity check constraints.

CREATE EXTENSION IF NOT EXISTS btree_gist;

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
