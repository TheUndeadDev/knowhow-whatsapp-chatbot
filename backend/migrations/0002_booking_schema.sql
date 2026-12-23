
-- =====================================================
-- KNOW HOW ART STUDIO
-- Migration 0002: Availability and Booking Management
-- =====================================================

PRAGMA foreign_keys = ON;

-- 1. Studio settings

CREATE TABLE IF NOT EXISTS studio_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    description TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO studio_settings
    (key, value, description)
VALUES
    ('opening_time', '11:00', 'Daily opening time'),
    ('closing_time', '19:00', 'Daily closing time'),
    ('timezone', 'Asia/Kolkata', 'Studio timezone'),
    ('operating_days', '[1,2,3,4,5,6,7]', 'Monday to Sunday'),
    ('slot_duration_minutes', '120', 'Duration of a slot'),
    ('slot_interval_minutes', '120', 'Interval between slots'),
    ('studio_capacity', '20', 'Maximum simultaneous participants'),
    ('advance_booking_days', '30', 'Advance booking window'),
    ('minimum_notice_minutes', '60', 'Minimum booking notice'),
    ('reservation_expiry_minutes', '15', 'Unpaid reservation expiry'),
    ('payment_required', 'true', 'Payment required for confirmation');


-- 2. Workshop catalogue

CREATE TABLE IF NOT EXISTS workshops (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    description TEXT,
    price_paise INTEGER NOT NULL CHECK (price_paise >= 0),
    duration_minutes INTEGER NOT NULL DEFAULT 120
        CHECK (duration_minutes > 0),
    tags TEXT NOT NULL DEFAULT '[]',
    is_active INTEGER NOT NULL DEFAULT 1
        CHECK (is_active IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);


-- 3. Customer bookings

CREATE TABLE IF NOT EXISTS bookings (
    id TEXT PRIMARY KEY,
    booking_reference TEXT NOT NULL UNIQUE,
    customer_id TEXT NOT NULL,

    booking_date TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,

    total_participants INTEGER NOT NULL
        CHECK (total_participants > 0),

    total_amount_paise INTEGER NOT NULL
        CHECK (total_amount_paise >= 0),

    currency TEXT NOT NULL DEFAULT 'INR',

    status TEXT NOT NULL DEFAULT 'pending_payment'
        CHECK (status IN (
            'pending_payment',
            'confirmed',
            'cancelled',
            'expired',
            'completed'
        )),

    expires_at TEXT,
    confirmed_at TEXT,
    cancelled_at TEXT,
    cancellation_reason TEXT,
    customer_notes TEXT,

    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (customer_id)
        REFERENCES customers(id)
);


-- 4. Booking items

CREATE TABLE IF NOT EXISTS booking_items (
    id TEXT PRIMARY KEY,
    booking_id TEXT NOT NULL,
    workshop_id INTEGER NOT NULL,

    workshop_name TEXT NOT NULL,

    participants INTEGER NOT NULL
        CHECK (participants > 0),

    unit_price_paise INTEGER NOT NULL
        CHECK (unit_price_paise >= 0),

    subtotal_paise INTEGER NOT NULL
        CHECK (subtotal_paise = participants * unit_price_paise),

    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (booking_id)
        REFERENCES bookings(id) ON DELETE CASCADE,

    FOREIGN KEY (workshop_id)
        REFERENCES workshops(id)
);


-- 5. Payments

CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    booking_id TEXT NOT NULL,

    provider TEXT NOT NULL,
    provider_order_id TEXT,
    provider_payment_id TEXT,

    amount_paise INTEGER NOT NULL
        CHECK (amount_paise > 0),

    currency TEXT NOT NULL DEFAULT 'INR',

    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN (
            'pending',
            'processing',
            'paid',
            'failed',
            'expired',
            'refunded'
        )),

    payment_url TEXT,
    paid_at TEXT,

    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (booking_id)
        REFERENCES bookings(id),

    UNIQUE (provider, provider_order_id),
    UNIQUE (provider, provider_payment_id)
);


-- 6. Database indexes

CREATE INDEX IF NOT EXISTS idx_workshops_active
    ON workshops(is_active);

CREATE INDEX IF NOT EXISTS idx_bookings_customer
    ON bookings(customer_id);

CREATE INDEX IF NOT EXISTS idx_bookings_availability
    ON bookings(booking_date, start_time, end_time, status);

CREATE INDEX IF NOT EXISTS idx_bookings_expiry
    ON bookings(status, expires_at);

CREATE INDEX IF NOT EXISTS idx_booking_items_booking
    ON booking_items(booking_id);

CREATE INDEX IF NOT EXISTS idx_payments_booking
    ON payments(booking_id);

CREATE INDEX IF NOT EXISTS idx_payments_status
    ON payments(status);
