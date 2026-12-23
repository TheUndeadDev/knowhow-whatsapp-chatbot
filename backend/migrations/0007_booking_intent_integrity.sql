-- Validate the transition from a pending proposal
-- to an accepted booking.

CREATE TRIGGER IF NOT EXISTS trg_booking_intent_accept
BEFORE UPDATE OF status ON booking_intents
FOR EACH ROW
WHEN NEW.status = 'accepted'
AND OLD.status != 'accepted'
BEGIN

    SELECT CASE
        WHEN OLD.status NOT IN ('pending', 'processing')
        THEN RAISE(ABORT, 'INVALID_INTENT_STATUS')
    END;

    SELECT CASE
        WHEN datetime(OLD.expires_at) IS NULL
        OR datetime(OLD.expires_at) <= CURRENT_TIMESTAMP
        THEN RAISE(ABORT, 'INTENT_EXPIRED')
    END;

    SELECT CASE
        WHEN NOT EXISTS (
            SELECT 1
            FROM bookings b
            WHERE b.id = NEW.booking_id
            AND b.customer_id = OLD.customer_id
            AND b.booking_date = OLD.booking_date
            AND b.start_time = OLD.start_time
            AND b.end_time = OLD.end_time
            AND b.total_participants = OLD.total_participants
            AND b.total_amount_paise = OLD.total_amount_paise
            AND b.currency = OLD.currency
            AND b.status = 'pending_payment'
            AND datetime(b.expires_at) > CURRENT_TIMESTAMP
            AND b.idempotency_key = 'intent:' || OLD.id
        )
        THEN RAISE(ABORT, 'BOOKING_INTENT_MISMATCH')
    END;

    -- Ensure all quoted workshops are still active
    -- and their prices have not changed.

    SELECT CASE
        WHEN EXISTS (
            SELECT 1
            FROM json_each(OLD.items_json) AS item
            LEFT JOIN workshops w
                ON w.id = json_extract(
                    item.value, '$.workshopId'
                )
            WHERE w.id IS NULL
            OR w.is_active != 1
            OR w.price_paise != json_extract(
                item.value, '$.unitPricePaise'
            )
        )
        THEN RAISE(ABORT, 'WORKSHOP_PRICE_CHANGED')
    END;

    -- Validate the number of booking items.

    SELECT CASE
        WHEN (
            SELECT COUNT(*)
            FROM booking_items
            WHERE booking_id = NEW.booking_id
        ) != json_array_length(OLD.items_json)
        THEN RAISE(ABORT, 'BOOKING_ITEMS_MISMATCH')
    END;

    -- Verify each reserved item against the quote.

    SELECT CASE
        WHEN EXISTS (
            SELECT 1
            FROM json_each(OLD.items_json) AS item
            WHERE NOT EXISTS (
                SELECT 1
                FROM booking_items bi
                WHERE bi.booking_id = NEW.booking_id
                AND bi.workshop_id = json_extract(
                    item.value, '$.workshopId'
                )
                AND bi.workshop_name = json_extract(
                    item.value, '$.workshopName'
                )
                AND bi.participants = json_extract(
                    item.value, '$.participants'
                )
                AND bi.unit_price_paise = json_extract(
                    item.value, '$.unitPricePaise'
                )
                AND bi.subtotal_paise = json_extract(
                    item.value, '$.subtotalPaise'
                )
            )
        )
        THEN RAISE(ABORT, 'BOOKING_ITEMS_MISMATCH')
    END;

END;


-- Prevent changes to the original customer quote.

CREATE TRIGGER IF NOT EXISTS trg_booking_intent_immutable
BEFORE UPDATE OF
    id,
    customer_id,
    conversation_id,
    confirmation_code,
    booking_date,
    start_time,
    end_time,
    total_participants,
    total_amount_paise,
    currency,
    items_json,
    customer_notes,
    expires_at
ON booking_intents
FOR EACH ROW
BEGIN
    SELECT RAISE(ABORT, 'IMMUTABLE_BOOKING_INTENT');
END;


-- Prevent terminal proposals from being reopened.

CREATE TRIGGER IF NOT EXISTS trg_booking_intent_terminal
BEFORE UPDATE OF status ON booking_intents
FOR EACH ROW
WHEN OLD.status IN (
    'accepted',
    'rejected',
    'expired',
    'superseded',
    'failed'
)
AND NEW.status != OLD.status
BEGIN
    SELECT RAISE(ABORT, 'TERMINAL_INTENT_STATUS');
END;