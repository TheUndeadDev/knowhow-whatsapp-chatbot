
import { getWorkshops } from "./catalogue";
import { checkAvailability } from "./availability";

import type { BookingItemInput } from "./booking";

export type CreateBookingIntentInput = {
    customerId: string;
    conversationId: string;
    bookingDate: string;
    startTime: string;
    items: BookingItemInput[];
    notes?: string;
};

type QuotedItem = {
    workshopId: number;
    workshopName: string;
    participants: number;
    unitPricePaise: number;
    subtotalPaise: number;
};

type BookingIntentRow = {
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
    accepted_at: string | null;
    created_at: string;
    updated_at: string;
};

function failure(error: string, message: string) {
    return {
        success: false as const,
        error,
        message,
    };
}

function generateConfirmationCode(): string {
    return crypto.randomUUID()
        .replace(/-/g, "")
        .slice(0, 12)
        .toUpperCase();
}

function formatIntent(intent: BookingIntentRow) {
    const items = JSON.parse(
        intent.items_json
    ) as QuotedItem[];

    const expired =
        intent.status === "pending" &&
        Date.parse(intent.expires_at) <= Date.now();

    return {
        id: intent.id,
        confirmationCode: intent.confirmation_code,
        bookingDate: intent.booking_date,
        startTime: intent.start_time,
        endTime: intent.end_time,
        totalParticipants: intent.total_participants,
        totalAmount: intent.total_amount_paise / 100,
        currency: intent.currency,
        status: expired ? "expired" : intent.status,
        expiresAt: intent.expires_at,
        bookingId: intent.booking_id,
        notes: intent.customer_notes,
        items: items.map(item => ({
            workshopId: item.workshopId,
            workshopName: item.workshopName,
            participants: item.participants,
            unitPrice: item.unitPricePaise / 100,
            subtotal: item.subtotalPaise / 100,
        })),
    };
}

// Retrieve a proposal belonging to the customer
// and the current conversation.
export async function getBookingIntent(
    db: D1Database,
    customerId: string,
    conversationId: string,
    confirmationCode: string
) {
    const intent = await db.prepare(`
        SELECT *
        FROM booking_intents
        WHERE customer_id = ?
        AND conversation_id = ?
        AND confirmation_code = ?
    `).bind(
        customerId,
        conversationId,
        confirmationCode.trim().toUpperCase()
    ).first<BookingIntentRow>();

    if (!intent) {
        return failure(
            "INTENT_NOT_FOUND",
            "Booking proposal not found."
        );
    }

    return {
        success: true as const,
        intent: formatIntent(intent),
    };
}

// Create a booking proposal without reserving seats.
export async function createBookingIntent(
    db: D1Database,
    input: CreateBookingIntentInput
) {
    if (
        !input.customerId ||
        !input.conversationId
    ) {
        return failure(
            "INVALID_CUSTOMER",
            "Invalid customer or conversation."
        );
    }

    if (
        typeof input.bookingDate !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(
            input.bookingDate
        ) ||
        typeof input.startTime !== "string" ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(
            input.startTime
        )
    ) {
        return failure(
            "INVALID_DATE_TIME",
            "Please provide a valid date and time."
        );
    }

    if (
        !Array.isArray(input.items) ||
        input.items.length === 0 ||
        input.items.length > 50
    ) {
        return failure(
            "INVALID_ITEMS",
            "Please select at least one workshop."
        );
    }

    if (
        input.notes !== undefined &&
        (
            typeof input.notes !== "string" ||
            input.notes.length > 1000
        )
    ) {
        return failure(
            "INVALID_NOTES",
            "Booking notes are invalid."
        );
    }

    // Verify conversation ownership.
    const conversation = await db.prepare(`
        SELECT id
        FROM conversations
        WHERE id = ?
        AND customer_id = ?
        AND status = 'active'
    `).bind(
        input.conversationId,
        input.customerId
    ).first<{ id: string }>();

    if (!conversation) {
        return failure(
            "INVALID_CONVERSATION",
            "Active conversation not found."
        );
    }

    // Consolidate duplicate workshop selections.
    const selections = new Map<number, number>();

    for (const item of input.items) {
        if (
            !item ||
            !Number.isSafeInteger(item.workshopId) ||
            item.workshopId <= 0 ||
            !Number.isSafeInteger(item.participants) ||
            item.participants <= 0 ||
            item.participants > 10000
        ) {
            return failure(
                "INVALID_ITEM",
                "Invalid workshop or participant count."
            );
        }

        selections.set(
            item.workshopId,
            (selections.get(item.workshopId) ?? 0)
                + item.participants
        );
    }

    const totalParticipants = Array.from(
        selections.values()
    ).reduce(
        (sum, participants) => sum + participants,
        0
    );

    // Calculate authoritative prices from D1.
    const workshops = await getWorkshops(db);

    const quotedItems: QuotedItem[] = [];

    let totalAmountPaise = 0;

    for (
        const [workshopId, participants]
        of selections
    ) {
        const workshop = workshops.find(
            entry => entry.id === workshopId
        );

        if (!workshop) {
            return failure(
                "WORKSHOP_NOT_FOUND",
                `Workshop ${workshopId} is unavailable.`
            );
        }

        const subtotalPaise =
            workshop.pricePaise * participants;

        if (
            !Number.isSafeInteger(subtotalPaise) ||
            subtotalPaise < 0
        ) {
            return failure(
                "INVALID_PRICE",
                "Unable to calculate workshop price."
            );
        }

        totalAmountPaise += subtotalPaise;

        quotedItems.push({
            workshopId,
            workshopName: workshop.name,
            participants,
            unitPricePaise: workshop.pricePaise,
            subtotalPaise,
        });
    }

    if (
        !Number.isSafeInteger(totalAmountPaise) ||
        totalAmountPaise <= 0
    ) {
        return failure(
            "INVALID_TOTAL",
            "Unable to calculate booking total."
        );
    }

    // Check availability without reserving seats.
    const availability = await checkAvailability(
        db,
        input.bookingDate,
        totalParticipants
    );

    if (
        !availability.success ||
        !Array.isArray(availability.slots)
    ) {
        return failure(
            "AVAILABILITY_CHECK_FAILED",
            "Unable to check the requested date."
        );
    }

    const slot = availability.slots.find(
        entry =>
            entry.startTime === input.startTime &&
            entry.available
    );

    if (!slot) {
        return failure(
            "SLOT_UNAVAILABLE",
            "The requested slot is unavailable."
        );
    }

    // Read proposal validity from studio settings.
    const setting = await db.prepare(`
        SELECT value
        FROM studio_settings
        WHERE key = 'booking_intent_expiry_minutes'
    `).first<{ value: string }>();

    const expiryMinutes = Number(setting?.value);

    if (
        !Number.isSafeInteger(expiryMinutes) ||
        expiryMinutes <= 0 ||
        expiryMinutes > 1440
    ) {
        return failure(
            "INVALID_STUDIO_SETTINGS",
            "Booking proposal settings are unavailable."
        );
    }

    const intentId = crypto.randomUUID();

    const confirmationCode =
        generateConfirmationCode();

    const expiresAt = new Date(
        Date.now() + expiryMinutes * 60 * 1000
    ).toISOString();

    // Keep item ordering deterministic.
    quotedItems.sort(
        (a, b) => a.workshopId - b.workshopId
    );

    try {
        await db.batch([

            // Mark expired pending proposals.
            db.prepare(`
                UPDATE booking_intents
                SET
                    status = 'expired',
                    updated_at = CURRENT_TIMESTAMP
                WHERE customer_id = ?
                AND status = 'pending'
                AND datetime(expires_at)
                    <= CURRENT_TIMESTAMP
            `).bind(input.customerId),

            // Supersede previous pending proposals.
            db.prepare(`
                UPDATE booking_intents
                SET
                    status = 'superseded',
                    updated_at = CURRENT_TIMESTAMP
                WHERE customer_id = ?
                AND status = 'pending'
            `).bind(input.customerId),

            // Store the new immutable quote.
            db.prepare(`
                INSERT INTO booking_intents (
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
                    status,
                    expires_at
                )
                VALUES (
                    ?, ?, ?, ?, ?, ?, ?, ?, ?,
                    'INR',
                    ?, ?,
                    'pending',
                    ?
                )
            `).bind(
                intentId,
                input.customerId,
                input.conversationId,
                confirmationCode,
                input.bookingDate,
                slot.startTime,
                slot.endTime,
                totalParticipants,
                totalAmountPaise,
                JSON.stringify(quotedItems),
                input.notes ?? null,
                expiresAt
            ),
        ]);

    } catch {
        const processing = await db.prepare(`
            SELECT id
            FROM booking_intents
            WHERE customer_id = ?
            AND status = 'processing'
        `).bind(
            input.customerId
        ).first<{ id: string }>();

        if (processing) {
            return failure(
                "BOOKING_IN_PROGRESS",
                "Your previous booking is being processed."
            );
        }

        console.error(
            "Booking proposal creation failed"
        );

        return failure(
            "INTENT_CREATION_FAILED",
            "Unable to create the booking proposal."
        );
    }

    return await getBookingIntent(
        db,
        input.customerId,
        input.conversationId,
        confirmationCode
    );
}

// Retrieve the current unexpired pending proposal.
export async function getActiveBookingIntent(
    db: D1Database,
    customerId: string,
    conversationId: string
) {
    const intent = await db.prepare(`
        SELECT *
        FROM booking_intents
        WHERE customer_id = ?
        AND conversation_id = ?
        AND status = 'pending'
        AND datetime(expires_at) > CURRENT_TIMESTAMP
        ORDER BY created_at DESC
        LIMIT 1
    `).bind(
        customerId,
        conversationId
    ).first<BookingIntentRow>();

    if (!intent) {
        return failure(
            "NO_ACTIVE_INTENT",
            "There is no active booking proposal."
        );
    }

    return {
        success: true as const,
        intent: formatIntent(intent),
    };
}

// Reject a pending proposal without creating a booking.
export async function rejectBookingIntent(
    db: D1Database,
    customerId: string,
    conversationId: string,
    confirmationCode: string
) {
    const code =
        confirmationCode.trim().toUpperCase();

    const result = await db.prepare(`
        UPDATE booking_intents
        SET
            status = 'rejected',
            updated_at = CURRENT_TIMESTAMP
        WHERE customer_id = ?
        AND conversation_id = ?
        AND confirmation_code = ?
        AND status = 'pending'
        AND datetime(expires_at) > CURRENT_TIMESTAMP
    `).bind(
        customerId,
        conversationId,
        code
    ).run();

    if (result.meta.changes !== 1) {
        return failure(
            "REJECTION_NOT_ALLOWED",
            "This proposal is no longer active."
        );
    }

    return await getBookingIntent(
        db,
        customerId,
        conversationId,
        code
    );
}
