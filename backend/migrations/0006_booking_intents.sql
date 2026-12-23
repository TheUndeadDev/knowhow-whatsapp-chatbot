
CREATE TABLE IF NOT EXISTS booking_intents (
    id TEXT PRIMARY KEY,

    customer_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,

    confirmation_code TEXT NOT NULL UNIQUE,

    booking_date TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,

    total_participants INTEGER NOT NULL
        CHECK (total_participants > 0),

    total_amount_paise INTEGER NOT NULL
        CHECK (total_amount_paise > 0),

    currency TEXT NOT NULL DEFAULT 'INR',

    items_json TEXT NOT NULL
        CHECK (
            json_valid(items_json)
            AND json_type(items_json) = 'array'
            AND json_array_length(items_json) > 0
        ),

    customer_notes TEXT,

    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (
            status IN (
                'pending',
                'processing',
                'accepted',
                'rejected',
                'expired',
                'superseded',
                'failed'
            )
        ),

    booking_id TEXT UNIQUE,

    expires_at TEXT NOT NULL,
    accepted_at TEXT,

    created_at TEXT NOT NULL
        DEFAULT CURRENT_TIMESTAMP,

    updated_at TEXT NOT NULL
        DEFAULT CURRENT_TIMESTAMP,

    CHECK (start_time < end_time),

    CHECK (
        status != 'accepted'
        OR (
            booking_id IS NOT NULL
            AND accepted_at IS NOT NULL
        )
    ),

    FOREIGN KEY (customer_id)
        REFERENCES customers(id),

    FOREIGN KEY (conversation_id)
        REFERENCES conversations(id),

    FOREIGN KEY (booking_id)
        REFERENCES bookings(id)
);


-- Retrieve customer booking proposals.
CREATE INDEX IF NOT EXISTS
    idx_booking_intents_customer
ON booking_intents (
    customer_id,
    status
);


-- Retrieve proposals within a conversation.
CREATE INDEX IF NOT EXISTS
    idx_booking_intents_conversation
ON booking_intents (
    conversation_id,
    status
);


-- Efficient expiry checks.
CREATE INDEX IF NOT EXISTS
    idx_booking_intents_expiry
ON booking_intents (
    status,
    expires_at
);


-- Only one active proposal per customer.
CREATE UNIQUE INDEX IF NOT EXISTS
    idx_booking_intents_active
ON booking_intents (customer_id)
WHERE status IN ('pending', 'processing');


-- Configure proposal validity separately
-- from the actual reservation expiry.
INSERT OR IGNORE INTO studio_settings (
    key,
    value,
    description
)
VALUES (
    'booking_intent_expiry_minutes',
    '10',
    'Customer booking proposal validity in minutes'
);
