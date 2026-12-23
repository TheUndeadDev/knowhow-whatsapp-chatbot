-- Reservation management and revision tracking
ALTER TABLE bookings ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1);

CREATE TABLE reservation_change_intents (
    id TEXT PRIMARY KEY,
    booking_id TEXT NOT NULL REFERENCES bookings(id),
    customer_id TEXT NOT NULL REFERENCES customers(id),
    conversation_id TEXT NOT NULL REFERENCES conversations(id),
    confirmation_code TEXT NOT NULL UNIQUE CHECK (length(confirmation_code) = 12 AND confirmation_code NOT GLOB '*[^A-F0-9]*'),
    action_type TEXT NOT NULL CHECK (action_type IN ('modify', 'cancel')),
    expected_revision INTEGER NOT NULL CHECK (expected_revision >= 1),
    proposed_details_json TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','accepted','rejected','expired','superseded','failed')),
    expires_at TEXT NOT NULL,
    accepted_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (CASE WHEN action_type = 'modify' THEN CASE WHEN json_valid(proposed_details_json) THEN json_type(proposed_details_json) = 'object' ELSE 0 END ELSE proposed_details_json IS NULL END),
    CHECK ((status = 'accepted' AND accepted_at IS NOT NULL) OR (status != 'accepted' AND accepted_at IS NULL))
);
CREATE INDEX idx_reservation_changes_customer ON reservation_change_intents(customer_id,status);
CREATE INDEX idx_reservation_changes_booking ON reservation_change_intents(booking_id,status);
CREATE INDEX idx_reservation_changes_expiry ON reservation_change_intents(status,expires_at);
CREATE UNIQUE INDEX idx_active_reservation_change ON reservation_change_intents(booking_id) WHERE status IN ('pending','processing');

CREATE TRIGGER trg_reservation_change_insert BEFORE INSERT ON reservation_change_intents FOR EACH ROW BEGIN
    SELECT CASE WHEN NEW.status != 'pending' OR NEW.accepted_at IS NOT NULL THEN RAISE(ABORT,'INVALID_CHANGE_STATUS') END;
    SELECT CASE WHEN datetime(NEW.expires_at) IS NULL OR datetime(NEW.expires_at) <= CURRENT_TIMESTAMP THEN RAISE(ABORT,'INVALID_CHANGE_EXPIRY') END;
    SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM bookings b JOIN conversations c ON c.id = NEW.conversation_id
        WHERE b.id = NEW.booking_id AND b.customer_id = NEW.customer_id AND c.customer_id = NEW.customer_id AND c.status = 'active'
        AND b.status = 'pending_payment' AND b.revision = NEW.expected_revision
        AND datetime(b.expires_at) > CURRENT_TIMESTAMP AND julianday(NEW.expires_at) <= julianday(b.expires_at)
    ) THEN RAISE(ABORT,'RESERVATION_CHANGE_NOT_ALLOWED') END;
    SELECT CASE WHEN EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = NEW.booking_id AND p.status IN ('pending','processing','paid','refunded')) THEN RAISE(ABORT,'PAYMENT_ALREADY_INITIATED') END;
END;

CREATE TRIGGER trg_reservation_change_immutable BEFORE UPDATE OF id,booking_id,customer_id,conversation_id,confirmation_code,action_type,expected_revision,proposed_details_json,expires_at,created_at ON reservation_change_intents FOR EACH ROW BEGIN
    SELECT RAISE(ABORT,'IMMUTABLE_RESERVATION_CHANGE');
END;
CREATE TRIGGER trg_reservation_change_terminal BEFORE UPDATE ON reservation_change_intents FOR EACH ROW WHEN OLD.status IN ('accepted','rejected','expired','superseded','failed') BEGIN
    SELECT RAISE(ABORT,'TERMINAL_RESERVATION_CHANGE');
END;
CREATE TRIGGER trg_booking_revision_update BEFORE UPDATE OF revision ON bookings FOR EACH ROW WHEN NEW.revision != OLD.revision + 1 BEGIN
    SELECT RAISE(ABORT,'INVALID_BOOKING_REVISION');
END;
CREATE TRIGGER trg_booking_revision_required BEFORE UPDATE ON bookings FOR EACH ROW WHEN (
    NEW.booking_date IS NOT OLD.booking_date OR NEW.start_time IS NOT OLD.start_time OR NEW.end_time IS NOT OLD.end_time
    OR NEW.total_participants IS NOT OLD.total_participants OR NEW.total_amount_paise IS NOT OLD.total_amount_paise
    OR NEW.customer_notes IS NOT OLD.customer_notes OR NEW.status IS NOT OLD.status OR NEW.expires_at IS NOT OLD.expires_at
) AND NEW.revision != OLD.revision + 1 BEGIN
    SELECT RAISE(ABORT,'BOOKING_REVISION_REQUIRED');
END;
CREATE TRIGGER trg_booking_change_payment_guard BEFORE UPDATE ON bookings FOR EACH ROW WHEN (
    NEW.booking_date IS NOT OLD.booking_date OR NEW.start_time IS NOT OLD.start_time OR NEW.end_time IS NOT OLD.end_time
    OR NEW.total_participants IS NOT OLD.total_participants OR NEW.total_amount_paise IS NOT OLD.total_amount_paise
    OR NEW.customer_notes IS NOT OLD.customer_notes OR (OLD.status = 'pending_payment' AND NEW.status = 'cancelled')
) BEGIN
    SELECT CASE WHEN OLD.status != 'pending_payment' OR datetime(OLD.expires_at) IS NULL OR datetime(OLD.expires_at) <= CURRENT_TIMESTAMP THEN RAISE(ABORT,'RESERVATION_CHANGE_NOT_ALLOWED') END;
    SELECT CASE WHEN EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = OLD.id AND p.status IN ('pending','processing','paid','refunded')) THEN RAISE(ABORT,'PAYMENT_ALREADY_INITIATED') END;
    SELECT CASE WHEN NEW.expires_at IS NOT OLD.expires_at THEN RAISE(ABORT,'RESERVATION_EXPIRY_CHANGED') END;
END;

-- Claim must match the original live reservation before any mutation.
CREATE TRIGGER trg_reservation_change_claim BEFORE UPDATE OF status ON reservation_change_intents FOR EACH ROW WHEN NEW.status = 'processing' BEGIN
    SELECT CASE WHEN OLD.status != 'pending' OR datetime(OLD.expires_at) <= CURRENT_TIMESTAMP THEN RAISE(ABORT,'CHANGE_NOT_ACTIVE') END;
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM bookings b JOIN conversations c ON c.id = OLD.conversation_id WHERE b.id = OLD.booking_id AND b.customer_id = OLD.customer_id AND b.revision = OLD.expected_revision AND b.status = 'pending_payment' AND datetime(b.expires_at) > CURRENT_TIMESTAMP AND c.customer_id = OLD.customer_id AND c.status = 'active') THEN RAISE(ABORT,'RESERVATION_REVISION_MISMATCH') END;
    SELECT CASE WHEN EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = OLD.booking_id AND p.status IN ('pending','processing','paid','refunded')) THEN RAISE(ABORT,'PAYMENT_ALREADY_INITIATED') END;
END;

-- Final validation after updating the booking and replacing its items.
CREATE TRIGGER trg_reservation_change_accept BEFORE UPDATE OF status ON reservation_change_intents FOR EACH ROW WHEN NEW.status = 'accepted' BEGIN
    SELECT CASE WHEN OLD.status != 'processing' THEN RAISE(ABORT,'INVALID_CHANGE_STATUS') END;
    SELECT CASE WHEN datetime(OLD.expires_at) IS NULL OR datetime(OLD.expires_at) <= CURRENT_TIMESTAMP THEN RAISE(ABORT,'CHANGE_INTENT_EXPIRED') END;
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM conversations c WHERE c.id = OLD.conversation_id AND c.customer_id = OLD.customer_id AND c.status = 'active') THEN RAISE(ABORT,'INVALID_CONVERSATION') END;
    SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM bookings b WHERE b.id = OLD.booking_id AND b.customer_id = OLD.customer_id AND b.revision = OLD.expected_revision + 1 AND datetime(b.expires_at) > CURRENT_TIMESTAMP) THEN RAISE(ABORT,'RESERVATION_REVISION_MISMATCH') END;
    SELECT CASE WHEN EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = OLD.booking_id AND p.status IN ('pending','processing','paid','refunded')) THEN RAISE(ABORT,'PAYMENT_ALREADY_INITIATED') END;
    SELECT CASE WHEN OLD.action_type = 'cancel' AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.id = OLD.booking_id AND b.status = 'cancelled' AND b.cancelled_at IS NOT NULL) THEN RAISE(ABORT,'CANCELLATION_NOT_APPLIED') END;
    SELECT CASE WHEN OLD.action_type = 'modify' AND NOT EXISTS (
        SELECT 1 FROM bookings b WHERE b.id = OLD.booking_id AND b.status = 'pending_payment'
        AND b.booking_date = json_extract(OLD.proposed_details_json,'$.bookingDate')
        AND b.start_time = json_extract(OLD.proposed_details_json,'$.startTime')
        AND b.end_time = json_extract(OLD.proposed_details_json,'$.endTime')
        AND b.total_participants = json_extract(OLD.proposed_details_json,'$.totalParticipants')
        AND b.total_amount_paise = json_extract(OLD.proposed_details_json,'$.totalAmountPaise')
        AND b.currency = 'INR' AND b.customer_notes IS json_extract(OLD.proposed_details_json,'$.notes')
    ) THEN RAISE(ABORT,'MODIFICATION_NOT_APPLIED') END;
    SELECT CASE WHEN OLD.action_type = 'modify' AND (json_type(OLD.proposed_details_json,'$.items') IS NOT 'array' OR COALESCE(json_array_length(OLD.proposed_details_json,'$.items'),0) NOT BETWEEN 1 AND 50) THEN RAISE(ABORT,'INVALID_MODIFICATION_ITEMS') END;
    SELECT CASE WHEN OLD.action_type = 'modify' AND EXISTS (
        SELECT 1 FROM json_each(OLD.proposed_details_json,'$.items') item LEFT JOIN workshops w ON w.id = json_extract(item.value,'$.workshopId')
        WHERE w.id IS NULL OR w.is_active != 1 OR w.price_paise IS NOT json_extract(item.value,'$.unitPricePaise') OR w.name IS NOT json_extract(item.value,'$.workshopName')
    ) THEN RAISE(ABORT,'WORKSHOP_PRICE_CHANGED') END;
    SELECT CASE WHEN OLD.action_type = 'modify' AND (SELECT COUNT(*) FROM booking_items WHERE booking_id = OLD.booking_id) != json_array_length(OLD.proposed_details_json,'$.items') THEN RAISE(ABORT,'BOOKING_ITEMS_MISMATCH') END;
    SELECT CASE WHEN OLD.action_type = 'modify' AND EXISTS (SELECT workshop_id FROM booking_items WHERE booking_id = OLD.booking_id GROUP BY workshop_id HAVING COUNT(*) > 1) THEN RAISE(ABORT,'DUPLICATE_BOOKING_ITEMS') END;
    SELECT CASE WHEN OLD.action_type = 'modify' AND EXISTS (SELECT json_extract(item.value,'$.workshopId') FROM json_each(OLD.proposed_details_json,'$.items') item GROUP BY json_extract(item.value,'$.workshopId') HAVING COUNT(*) > 1) THEN RAISE(ABORT,'DUPLICATE_PROPOSED_ITEMS') END;
    SELECT CASE WHEN OLD.action_type = 'modify' AND EXISTS (
        SELECT 1 FROM json_each(OLD.proposed_details_json,'$.items') item WHERE NOT EXISTS (
            SELECT 1 FROM booking_items bi WHERE bi.booking_id = OLD.booking_id
            AND bi.workshop_id = json_extract(item.value,'$.workshopId') AND bi.workshop_name = json_extract(item.value,'$.workshopName')
            AND bi.participants = json_extract(item.value,'$.participants') AND bi.unit_price_paise = json_extract(item.value,'$.unitPricePaise')
            AND bi.subtotal_paise = json_extract(item.value,'$.subtotalPaise')
        )
    ) THEN RAISE(ABORT,'BOOKING_ITEMS_MISMATCH') END;
    SELECT CASE WHEN OLD.action_type = 'modify' AND NOT EXISTS (
        SELECT 1 FROM bookings b WHERE b.id = OLD.booking_id AND b.total_participants = (SELECT SUM(participants) FROM booking_items WHERE booking_id = OLD.booking_id) AND b.total_amount_paise = (SELECT SUM(subtotal_paise) FROM booking_items WHERE booking_id = OLD.booking_id)
    ) THEN RAISE(ABORT,'BOOKING_TOTAL_MISMATCH') END;
END;

INSERT INTO studio_settings(key,value,description) VALUES ('reservation_change_expiry_minutes','10','Maximum approval window for reservation changes');
