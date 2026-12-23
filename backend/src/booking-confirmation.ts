
import { getBooking } from "./booking";
import { checkAvailability } from "./availability";
import { getWorkshops } from "./catalogue";

type QuotedItem = {
    workshopId: number;
    workshopName: string;
    participants: number;
    unitPricePaise: number;
    subtotalPaise: number;
};

type IntentRow = {
    id: string;
    customer_id: string;
    conversation_id: string;
    confirmation_code: string;
    booking_date: string;
    start_time: string;
    end_time: string;
    total_participants: number;
    total_amount_paise: number;
    currency: string;
    items_json: string;
    customer_notes: string | null;
    status: string;
    booking_id: string | null;
    expires_at: string;
};

function failure(error: string, message: string) {
    return {
        success: false as const,
        error,
        message,
    };
}

function generateBookingReference(): string {
    return "KH-" + crypto.randomUUID()
        .replace(/-/g, "")
        .slice(0, 16)
        .toUpperCase();
}

// Retrieve an already accepted proposal.
// This supports safe retries after successful confirmation.
async function getAcceptedBooking(
    db: D1Database,
    customerId: string,
    conversationId: string,
    confirmationCode: string
) {
    const existing = await db.prepare(`
        SELECT b.booking_reference
        FROM booking_intents i
        JOIN bookings b
            ON b.id = i.booking_id
        WHERE i.customer_id = ?
        AND i.conversation_id = ?
        AND i.confirmation_code = ?
        AND i.status = 'accepted'
        AND b.customer_id = ?
    `).bind(
        customerId,
        conversationId,
        confirmationCode,
        customerId
    ).first<{
        booking_reference: string;
    }>();

    if (!existing) {
        return null;
    }

    return await getBooking(
        db,
        customerId,
        existing.booking_reference
    );
}

// Accept an explicitly approved booking proposal.
// Call only from a trusted customer confirmation handler.
export async function acceptBookingIntent(
    db: D1Database,
    customerId: string,
    conversationId: string,
    confirmationCode: string
) {

    if (
        !customerId ||
        !conversationId ||
        typeof confirmationCode !== "string"
    ) {
        return failure(
            "INVALID_REQUEST",
            "Invalid confirmation request."
        );
    }

    const code =
        confirmationCode.trim().toUpperCase();

    if (!/^[A-F0-9]{12}$/.test(code)) {
        return failure(
            "INVALID_CONFIRMATION_CODE",
            "Invalid booking confirmation code."
        );
    }

    // Verify proposal ownership.
    const intent = await db.prepare(`
        SELECT *
        FROM booking_intents
        WHERE customer_id = ?
        AND conversation_id = ?
        AND confirmation_code = ?
    `).bind(
        customerId,
        conversationId,
        code
    ).first<IntentRow>();

    if (!intent) {
        return failure(
            "INTENT_NOT_FOUND",
            "Booking proposal not found."
        );
    }

    // Handle repeated confirmations safely.
    if (intent.status === "accepted") {

        const existing = await getAcceptedBooking(
            db,
            customerId,
            conversationId,
            code
        );

        return existing ?? failure(
            "BOOKING_NOT_FOUND",
            "Unable to retrieve the existing booking."
        );
    }

    if (intent.status !== "pending") {
        return failure(
            "INTENT_NOT_ACTIVE",
            "This booking proposal is no longer active."
        );
    }

    // Check proposal expiry.
    const expiry = Date.parse(intent.expires_at);

    if (
        !Number.isFinite(expiry) ||
        expiry <= Date.now()
    ) {
        await db.prepare(`
            UPDATE booking_intents
            SET
                status = 'expired',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            AND status = 'pending'
            AND (
                datetime(expires_at) IS NULL
                OR datetime(expires_at)
                    <= CURRENT_TIMESTAMP
            )
        `).bind(intent.id).run();

        return failure(
            "INTENT_EXPIRED",
            "Your booking proposal has expired. Please request a new one."
        );
    }

    // Verify that the conversation remains active.
    const conversation = await db.prepare(`
        SELECT id
        FROM conversations
        WHERE id = ?
        AND customer_id = ?
        AND status = 'active'
    `).bind(
        conversationId,
        customerId
    ).first<{ id: string }>();

    if (!conversation) {
        return failure(
            "INVALID_CONVERSATION",
            "This conversation is no longer active."
        );
    }

    // Retrieve the immutable quoted items.
    let items: QuotedItem[];

    try {
        items = JSON.parse(intent.items_json);
    } catch {
        return failure(
            "INVALID_QUOTE",
            "Unable to read the booking proposal."
        );
    }

    if (
        !Array.isArray(items) ||
        items.length === 0 ||
        items.length > 50
    ) {
        return failure(
            "INVALID_QUOTE",
            "The booking proposal contains invalid items."
        );
    }

    const workshops = await getWorkshops(db);

    let totalParticipants = 0;
    let totalAmountPaise = 0;

    const workshopIds = new Set<number>();

    // Revalidate every quoted item.
    for (const item of items) {

        if (
            !item ||
            !Number.isSafeInteger(item.workshopId) ||
            item.workshopId <= 0 ||
            !Number.isSafeInteger(item.participants) ||
            item.participants <= 0 ||
            !Number.isSafeInteger(item.unitPricePaise) ||
            item.unitPricePaise < 0 ||
            !Number.isSafeInteger(item.subtotalPaise) ||
            item.subtotalPaise !==
                item.participants * item.unitPricePaise ||
            workshopIds.has(item.workshopId)
        ) {
            return failure(
                "INVALID_QUOTE",
                "The booking proposal contains invalid pricing."
            );
        }

        workshopIds.add(item.workshopId);

        const workshop = workshops.find(
            entry => entry.id === item.workshopId
        );

        if (
            !workshop ||
            workshop.pricePaise !== item.unitPricePaise ||
            workshop.name !== item.workshopName
        ) {
            return failure(
                "WORKSHOP_PRICE_CHANGED",
                "Workshop details have changed. Please request a new quote."
            );
        }

        totalParticipants += item.participants;
        totalAmountPaise += item.subtotalPaise;
    }

    if (
        !Number.isSafeInteger(totalParticipants) ||
        !Number.isSafeInteger(totalAmountPaise) ||
        totalParticipants !== intent.total_participants ||
        totalAmountPaise !== intent.total_amount_paise ||
        totalAmountPaise <= 0 ||
        intent.currency !== "INR"
    ) {
        return failure(
            "QUOTE_MISMATCH",
            "The booking proposal could not be validated."
        );
    }

    // Recheck availability at confirmation time.
    const availability = await checkAvailability(
        db,
        intent.booking_date,
        totalParticipants
    );

    if (
        !availability.success ||
        !Array.isArray(availability.slots)
    ) {
        return failure(
            "AVAILABILITY_CHECK_FAILED",
            "Unable to verify booking availability."
        );
    }

    const slot = availability.slots.find(
        entry =>
            entry.startTime === intent.start_time &&
            entry.endTime === intent.end_time &&
            entry.available
    );

    if (!slot) {

        // A concurrent confirmation may already
        // have reserved the seats.
        const existing = await getAcceptedBooking(
            db,
            customerId,
            conversationId,
            code
        );

        if (existing) {
            return existing;
        }

        return failure(
            "SLOT_UNAVAILABLE",
            "The requested slot is no longer available."
        );
    }

    // Retrieve reservation settings.
    const settings = await db.prepare(`
        SELECT key, value
        FROM studio_settings
        WHERE key IN (
            'reservation_expiry_minutes',
            'payment_required'
        )
    `).all<{
        key: string;
        value: string;
    }>();

    const settingMap = new Map(
        settings.results.map(
            row => [row.key, row.value]
        )
    );

    const expiryMinutes = Number(
        settingMap.get(
            "reservation_expiry_minutes"
        )
    );

    if (
        !Number.isSafeInteger(expiryMinutes) ||
        expiryMinutes <= 0 ||
        expiryMinutes > 1440 ||
        settingMap.get("payment_required") !== "true"
    ) {
        return failure(
            "INVALID_STUDIO_SETTINGS",
            "Reservation settings are unavailable."
        );
    }

    const bookingId = crypto.randomUUID();

    const reference = generateBookingReference();

    const idempotencyKey = `intent:${intent.id}`;

    const bookingStart = Date.parse(
        `${intent.booking_date}T${intent.start_time}:00+05:30`
    );

    const reservationExpiry = Math.min(
        Date.now() + expiryMinutes * 60 * 1000,
        bookingStart
    );

    if (
        !Number.isFinite(reservationExpiry) ||
        reservationExpiry <= Date.now()
    ) {
        return failure(
            "INVALID_RESERVATION_EXPIRY",
            "The requested booking time is no longer valid."
        );
    }

    const expiresAt =
        new Date(reservationExpiry).toISOString();

    // All writes below execute atomically.
    const statements: D1PreparedStatement[] = [];

    // Claim the proposal.
    statements.push(
        db.prepare(`
            UPDATE booking_intents
            SET
                status = 'processing',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            AND customer_id = ?
            AND conversation_id = ?
            AND status = 'pending'
            AND datetime(expires_at)
                > CURRENT_TIMESTAMP
            AND EXISTS (
                SELECT 1
                FROM conversations c
                WHERE c.id = booking_intents.conversation_id
                AND c.customer_id = booking_intents.customer_id
                AND c.status = 'active'
            )
        `).bind(
            intent.id,
            customerId,
            conversationId
        )
    );

    // Create a reservation only from a claimed proposal.
    // A missing claim causes a NOT NULL constraint failure.
    statements.push(
        db.prepare(`
            INSERT INTO bookings (
                id,
                booking_reference,
                customer_id,
                booking_date,
                start_time,
                end_time,
                total_participants,
                total_amount_paise,
                currency,
                status,
                expires_at,
                customer_notes,
                idempotency_key
            )
            VALUES (
                ?,
                ?,
                (
                    SELECT customer_id
                    FROM booking_intents
                    WHERE id = ?
                    AND customer_id = ?
                    AND conversation_id = ?
                    AND status = 'processing'
                    AND datetime(expires_at)
                        > CURRENT_TIMESTAMP
                ),
                ?, ?, ?, ?, ?,
                'INR',
                'pending_payment',
                ?, ?, ?
            )
        `).bind(
            bookingId,
            reference,
            intent.id,
            customerId,
            conversationId,
            intent.booking_date,
            intent.start_time,
            intent.end_time,
            totalParticipants,
            totalAmountPaise,
            expiresAt,
            intent.customer_notes,
            idempotencyKey
        )
    );

    // Insert the exact workshop items approved
    // by the customer.
    for (const item of items) {

        statements.push(
            db.prepare(`
                INSERT INTO booking_items (
                    id,
                    booking_id,
                    workshop_id,
                    workshop_name,
                    participants,
                    unit_price_paise,
                    subtotal_paise
                )
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `).bind(
                crypto.randomUUID(),
                bookingId,
                item.workshopId,
                item.workshopName,
                item.participants,
                item.unitPricePaise,
                item.subtotalPaise
            )
        );
    }

    // The acceptance trigger validates the
    // reservation against the original quote.
    statements.push(
        db.prepare(`
            UPDATE booking_intents
            SET
                status = 'accepted',
                booking_id = ?,
                accepted_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            AND customer_id = ?
            AND conversation_id = ?
            AND status = 'processing'
        `).bind(
            bookingId,
            intent.id,
            customerId,
            conversationId
        )
    );

    try {

        await db.batch(statements);

    } catch (error) {

        // Check whether another confirmation
        // successfully accepted this proposal.
        const existing = await getAcceptedBooking(
            db,
            customerId,
            conversationId,
            code
        );

        if (existing) {
            return existing;
        }

        const errorMessage =
            error instanceof Error
                ? error.message
                : String(error);

        if (
            errorMessage.includes(
                "INSUFFICIENT_CAPACITY"
            )
        ) {
            return failure(
                "INSUFFICIENT_CAPACITY",
                "The slot no longer has enough seats."
            );
        }

        if (
            errorMessage.includes(
                "WORKSHOP_PRICE_CHANGED"
            )
        ) {
            return failure(
                "WORKSHOP_PRICE_CHANGED",
                "Workshop prices have changed. Please request a new quote."
            );
        }

        if (
            errorMessage.includes("INTENT_EXPIRED")
        ) {
            return failure(
                "INTENT_EXPIRED",
                "Your booking proposal has expired."
            );
        }

        // Recheck state after a rejected transaction.
        const latest = await db.prepare(`
            SELECT status, expires_at
            FROM booking_intents
            WHERE id = ?
            AND customer_id = ?
            AND conversation_id = ?
        `).bind(
            intent.id,
            customerId,
            conversationId
        ).first<{
            status: string;
            expires_at: string;
        }>();

        if (
            latest &&
            Date.parse(latest.expires_at) <= Date.now()
        ) {
            return failure(
                "INTENT_EXPIRED",
                "Your booking proposal has expired."
            );
        }

        if (
            !latest ||
            latest.status !== "pending"
        ) {
            return failure(
                "INTENT_NOT_ACTIVE",
                "This booking proposal is no longer active."
            );
        }

        console.error(
            "Booking confirmation transaction failed"
        );

        return failure(
            "CONFIRMATION_FAILED",
            "Unable to reserve your booking. Please try again."
        );
    }

    return await getBooking(
        db,
        customerId,
        reference
    );
}
