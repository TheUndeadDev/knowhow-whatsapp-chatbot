
CREATE TABLE IF NOT EXISTS whatsapp_messages (
    message_id TEXT PRIMARY KEY,
    customer_phone TEXT NOT NULL,
    message_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'processing'
        CHECK (
            status IN (
                'processing',
                'processed',
                'failed'
            )
        ),
    reply_message_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 1,
    error_message TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_status
ON whatsapp_messages(status, updated_at);

CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_customer
ON whatsapp_messages(customer_phone, created_at);
