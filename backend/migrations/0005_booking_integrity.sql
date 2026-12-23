
-- =====================================================
-- Booking integrity and concurrency protection
-- =====================================================

-- Prevent duplicate booking requests.
ALTER TABLE bookings
ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_idempotency
ON bookings(customer_id, idempotency_key)
WHERE idempotency_key IS NOT NULL;


-- =====================================================
-- Validate new bookings
-- =====================================================

CREATE TRIGGER IF NOT EXISTS trg_validate_booking_insert
BEFORE INSERT ON bookings
FOR EACH ROW
BEGIN

    SELECT CASE
        WHEN NEW.start_time >= NEW.end_time
        THEN RAISE(ABORT, 'INVALID_BOOKING_TIME')
    END;

    SELECT CASE
        WHEN NEW.status = 'pending_payment'
        AND (
            NEW.expires_at IS NULL
            OR datetime(NEW.expires_at) IS NULL
            OR datetime(NEW.expires_at) <= CURRENT_TIMESTAMP
        )
        THEN RAISE(ABORT, 'INVALID_RESERVATION_EXPIRY')
    END;

END;


-- =====================================================
-- Prevent overbooking during insertion
-- =====================================================

CREATE TRIGGER IF NOT EXISTS trg_booking_capacity_insert
BEFORE INSERT ON bookings
FOR EACH ROW
WHEN NEW.status IN ('pending_payment', 'confirmed')
BEGIN

    SELECT CASE
        WHEN EXISTS (
            SELECT 1
            FROM (
                SELECT NEW.start_time AS event_time

                UNION

                SELECT b.start_time
                FROM bookings b
                WHERE b.booking_date = NEW.booking_date
                AND b.start_time > NEW.start_time
                AND b.start_time < NEW.end_time
            ) AS events

            WHERE NEW.total_participants + COALESCE(
                (
                    SELECT SUM(b.total_participants)
                    FROM bookings b
                    WHERE b.booking_date = NEW.booking_date
                    AND b.start_time <= events.event_time
                    AND b.end_time > events.event_time
                    AND (
                        b.status = 'confirmed'
                        OR (
                            b.status = 'pending_payment'
                            AND datetime(b.expires_at)
                                > CURRENT_TIMESTAMP
                        )
                    )
                ),
                0
            ) > CAST(
                (
                    SELECT value
                    FROM studio_settings
                    WHERE key = 'studio_capacity'
                ) AS INTEGER
            )
        )
        THEN RAISE(ABORT, 'INSUFFICIENT_CAPACITY')
    END;

END;


-- =====================================================
-- Prevent overbooking during booking updates
-- =====================================================

CREATE TRIGGER IF NOT EXISTS trg_booking_capacity_update
BEFORE UPDATE OF
    booking_date,
    start_time,
    end_time,
    total_participants,
    status,
    expires_at
ON bookings
FOR EACH ROW
WHEN NEW.status IN ('pending_payment', 'confirmed')
BEGIN

    SELECT CASE
        WHEN NEW.start_time >= NEW.end_time
        THEN RAISE(ABORT, 'INVALID_BOOKING_TIME')
    END;

    SELECT CASE
        WHEN NEW.status = 'pending_payment'
        AND (
            NEW.expires_at IS NULL
            OR datetime(NEW.expires_at) IS NULL
            OR datetime(NEW.expires_at) <= CURRENT_TIMESTAMP
        )
        THEN RAISE(ABORT, 'INVALID_RESERVATION_EXPIRY')
    END;

    SELECT CASE
        WHEN EXISTS (
            SELECT 1
            FROM (
                SELECT NEW.start_time AS event_time

                UNION

                SELECT b.start_time
                FROM bookings b
                WHERE b.id != OLD.id
                AND b.booking_date = NEW.booking_date
                AND b.start_time > NEW.start_time
                AND b.start_time < NEW.end_time
            ) AS events

            WHERE NEW.total_participants + COALESCE(
                (
                    SELECT SUM(b.total_participants)
                    FROM bookings b
                    WHERE b.id != OLD.id
                    AND b.booking_date = NEW.booking_date
                    AND b.start_time <= events.event_time
                    AND b.end_time > events.event_time
                    AND (
                        b.status = 'confirmed'
                        OR (
                            b.status = 'pending_payment'
                            AND datetime(b.expires_at)
                                > CURRENT_TIMESTAMP
                        )
                    )
                ),
                0
            ) > CAST(
                (
                    SELECT value
                    FROM studio_settings
                    WHERE key = 'studio_capacity'
                ) AS INTEGER
            )
        )
        THEN RAISE(ABORT, 'INSUFFICIENT_CAPACITY')
    END;

END;


-- =====================================================
-- Additional query optimization
-- =====================================================

CREATE INDEX IF NOT EXISTS idx_bookings_customer_status
ON bookings(customer_id, status, booking_date);
