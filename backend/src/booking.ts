import { getWorkshops } from "./catalogue";
import { checkAvailability } from "./availability";

export type BookingItemInput = {
    workshopId: number;
    participants: number;
};

export type CreateBookingInput = {
    customerId: string;
    bookingDate: string;
    startTime: string;
    items: BookingItemInput[];
    idempotencyKey: string;
    notes?: string;
};

type BookingRow = {
    id: string;
    booking_reference: string;
    customer_id: string;
    booking_date: string;
    start_time: string;
    end_time: string;
    total_participants: number;
    total_amount_paise: number;
    currency: string;
    status: string;
    expires_at: string | null;
    confirmed_at: string | null;
    cancelled_at: string | null;
    created_at: string;
    revision: number;
};

type BookingItemRow = {
    workshop_id: number;
    workshop_name: string;
    participants: number;
    unit_price_paise: number;
    subtotal_paise: number;
};

function failure(error: string, message: string) {
    return {
        success: false as const,
        error,
        message,
    };
}

// Generate a unique customer-facing reference.
function generateBookingReference(): string {
    return "KH-" + crypto.randomUUID()
        .replace(/-/g, "")
        .slice(0, 16)
        .toUpperCase();
}

// Retrieve one booking, restricted to its owner.
export async function getBooking(
    db: D1Database,
    customerId: string,
    bookingReference: string
) {
    const booking = await db.prepare(`
        SELECT *
        FROM bookings
        WHERE customer_id = ?
        AND booking_reference = ?
    `).bind(
        customerId,
        bookingReference.trim().toUpperCase()
    ).first<BookingRow>();

    if (!booking) {
        return failure(
            "BOOKING_NOT_FOUND",
            "Booking not found."
        );
    }

    const items = await db.prepare(`
        SELECT
            workshop_id,
            workshop_name,
            participants,
            unit_price_paise,
            subtotal_paise
        FROM booking_items
        WHERE booking_id = ?
        ORDER BY workshop_id
    `).bind(
        booking.id
    ).all<BookingItemRow>();

    const isExpired =
        booking.status === "pending_payment" &&
        booking.expires_at !== null &&
        Date.parse(booking.expires_at) <= Date.now();

    return {
        success: true as const,
        booking: {
            id: booking.id,
            reference: booking.booking_reference,
            date: booking.booking_date,
            startTime: booking.start_time,
            endTime: booking.end_time,
            totalParticipants: booking.total_participants,
            totalAmount:
                booking.total_amount_paise / 100,
            currency: booking.currency,
            status: isExpired
                ? "expired"
                : booking.status,
            expiresAt: booking.expires_at,
            createdAt: booking.created_at,
            revision: booking.revision,
            items: items.results.map(item => ({
                workshopId: item.workshop_id,
                workshopName: item.workshop_name,
                participants: item.participants,
                unitPrice:
                    item.unit_price_paise / 100,
                subtotal:
                    item.subtotal_paise / 100,
            })),
        },
    };
}

// Create a reservation and its items atomically.
export async function createBooking(
    db: D1Database,
    input: CreateBookingInput
) {
    if (
        !input.customerId ||
        !input.idempotencyKey ||
        input.idempotencyKey.length > 255
    ) {
        return failure(
            "INVALID_REQUEST",
            "Invalid booking request."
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

    // Combine duplicate workshop selections.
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
        (sum, count) => sum + count,
        0
    );

    // Check whether this request already created
    // a booking. Never create another one on retry.
    const existing = await db.prepare(`
        SELECT booking_reference
        FROM bookings
        WHERE customer_id = ?
        AND idempotency_key = ?
    `).bind(
        input.customerId,
        input.idempotencyKey
    ).first<{
        booking_reference: string;
    }>();

    if (existing) {
        return await getBooking(
            db,
            input.customerId,
            existing.booking_reference
        );
    }

    // Verify customer exists.
    const customer = await db.prepare(`
        SELECT id
        FROM customers
        WHERE id = ?
    `).bind(
        input.customerId
    ).first<{ id: string }>();

    if (!customer) {
        return failure(
            "CUSTOMER_NOT_FOUND",
            "Customer account not found."
        );
    }

    // Retrieve authoritative workshop prices.
    const workshops = await getWorkshops(db);

    const bookingItems: {
        workshopId: number;
        workshopName: string;
        participants: number;
        unitPricePaise: number;
        subtotalPaise: number;
    }[] = [];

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

        bookingItems.push({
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

    // Check availability using the existing engine.
    const availability = await checkAvailability(
        db,
        input.bookingDate,
        totalParticipants
    );

    // Validate the result and ensure slots exist.
    if (
        !availability.success ||
        !Array.isArray(availability.slots)
    ) {
        return failure(
            "AVAILABILITY_CHECK_FAILED",
            "Unable to reserve the requested date."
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

    const expiresAt = new Date(
        Date.now() + expiryMinutes * 60 * 1000
    ).toISOString();

    // D1 batch executes the booking and its items
    // as a single transaction.
    const statements: D1PreparedStatement[] = [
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
                ?, ?, ?, ?, ?, ?, ?, ?,
                'INR',
                'pending_payment',
                ?, ?, ?
            )
        `).bind(
            bookingId,
            reference,
            input.customerId,
            input.bookingDate,
            slot.startTime,
            slot.endTime,
            totalParticipants,
            totalAmountPaise,
            expiresAt,
            input.notes ?? null,
            input.idempotencyKey
        ),
    ];

    for (const item of bookingItems) {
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

    try {
        await db.batch(statements);

    } catch (error) {
        // A concurrent retry may have created
        // this booking before our transaction.
        const duplicate = await db.prepare(`
            SELECT booking_reference
            FROM bookings
            WHERE customer_id = ?
            AND idempotency_key = ?
        `).bind(
            input.customerId,
            input.idempotencyKey
        ).first<{
            booking_reference: string;
        }>();

        if (duplicate) {
            return await getBooking(
                db,
                input.customerId,
                duplicate.booking_reference
            );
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

        console.error("Booking transaction failed");

        return failure(
            "BOOKING_CREATION_FAILED",
            "Unable to create the reservation."
        );
    }

    return await getBooking(
        db,
        input.customerId,
        reference
    );
}

// Retrieve recent bookings for a customer.
export async function listBookings(
    db: D1Database,
    customerId: string
) {
    const result = await db.prepare(`
        SELECT
            booking_reference,
            booking_date,
            start_time,
            end_time,
            total_participants,
            total_amount_paise,
            currency,
            CASE
                WHEN status = 'pending_payment'
                AND datetime(expires_at)
                    <= CURRENT_TIMESTAMP
                THEN 'expired'
                ELSE status
            END AS status,
            expires_at,
            revision
        FROM bookings
        WHERE customer_id = ?
        ORDER BY created_at DESC
        LIMIT 20
    `).bind(
        customerId
    ).all();

    return {
        success: true as const,
        total: result.results.length,
        bookings: result.results,
    };
}

// Cancel an active unpaid reservation.
// Paid bookings require a separate refund workflow.
export async function cancelBooking(
    db: D1Database,
    customerId: string,
    bookingReference: string
) {
    const reference =
        bookingReference.trim().toUpperCase();

    const result = await db.prepare(`
        UPDATE bookings
        SET
            status = 'cancelled',
            revision = revision + 1,
            cancelled_at = CURRENT_TIMESTAMP,
            cancellation_reason = 'Customer requested',
            updated_at = CURRENT_TIMESTAMP
        WHERE customer_id = ?
        AND booking_reference = ?
        AND status = 'pending_payment'
        AND datetime(expires_at) > CURRENT_TIMESTAMP
        AND NOT EXISTS (
            SELECT 1
            FROM payments
            WHERE payments.booking_id = bookings.id
            AND payments.status IN (
                'pending',
                'processing',
                'paid',
                'refunded'
            )
        )
    `).bind(
        customerId,
        reference
    ).run();

    if (result.meta.changes !== 1) {
        return failure(
            "CANCELLATION_NOT_ALLOWED",
            "This reservation cannot be cancelled automatically."
        );
    }

    return await getBooking(
        db,
        customerId,
        reference
    );
}
