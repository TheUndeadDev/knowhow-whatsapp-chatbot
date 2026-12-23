
import {
    createBookingIntent,
    getBookingIntent,
    getActiveBookingIntent,
    rejectBookingIntent,
} from "./booking-intent";

import {
    acceptBookingIntent,
} from "./booking-confirmation";

import {
    checkAvailability,
    getStudioDate,
} from "./availability";

import { cancelBooking } from "./booking";

export async function runBookingIntentTests(
    db: D1Database
): Promise<Response> {

    const results: {
        test: string;
        passed: boolean;
        details: unknown;
    }[] = [];

    const customerA = crypto.randomUUID();
    const customerB = crypto.randomUUID();

    const conversationA = crypto.randomUUID();
    const conversationB = crypto.randomUUID();

    const bookingDate = getStudioDate(
        new Date(Date.now() + 5 * 86400000)
    );

    const startTime = "15:00";

    const input = {
        customerId: customerA,
        conversationId: conversationA,
        bookingDate,
        startTime,
        items: [
            {
                workshopId: 5,
                participants: 4,
            },
            {
                workshopId: 6,
                participants: 2,
            },
        ],
    };

    async function getAvailableSeats() {
        const availability = await checkAvailability(
            db,
            bookingDate,
            1
        );

        if (
            !availability.success ||
            !Array.isArray(availability.slots)
        ) {
            throw new Error(
                "Availability check failed"
            );
        }

        const slot = availability.slots.find(
            entry => entry.startTime === startTime
        );

        return slot?.availableSeats ?? 0;
    }

    async function countBookings() {
        const result = await db.prepare(`
            SELECT COUNT(*) AS total
            FROM bookings
            WHERE customer_id = ?
        `).bind(
            customerA
        ).first<{ total: number }>();

        return result?.total ?? 0;
    }

    await db.batch([
        db.prepare(`
            INSERT INTO customers (
                id, phone_number, name
            )
            VALUES (?, ?, ?)
        `).bind(
            customerA,
            `test-${customerA}`,
            "Intent Test A"
        ),

        db.prepare(`
            INSERT INTO customers (
                id, phone_number, name
            )
            VALUES (?, ?, ?)
        `).bind(
            customerB,
            `test-${customerB}`,
            "Intent Test B"
        ),

        db.prepare(`
            INSERT INTO conversations (
                id, customer_id, status
            )
            VALUES (?, ?, 'active')
        `).bind(
            conversationA,
            customerA
        ),

        db.prepare(`
            INSERT INTO conversations (
                id, customer_id, status
            )
            VALUES (?, ?, 'active')
        `).bind(
            conversationB,
            customerB
        ),
    ]);

    try {

        const initialSeats =
            await getAvailableSeats();

        if (initialSeats !== 20) {
            return Response.json({
                success: false,
                error: "TEST_SLOT_NOT_EMPTY",
                expectedSeats: 20,
                actualSeats: initialSeats,
                bookingDate,
                startTime,
            });
        }

        // TEST 1: Proposal creation

        const first = await createBookingIntent(
            db,
            input
        );

        if (!first.success) {
            throw new Error(
                JSON.stringify(first)
            );
        }

        results.push({
            test: "Booking proposal creation",
            passed:
                first.intent.status === "pending" &&
                first.intent.totalParticipants === 6 &&
                first.intent.totalAmount === 3394 &&
                first.intent.items.length === 2,
            details: first,
        });

        // TEST 2: Proposals must not reserve seats

        const seatsAfterProposal =
            await getAvailableSeats();

        const bookingsAfterProposal =
            await countBookings();

        results.push({
            test: "Proposal does not reserve seats",
            passed:
                seatsAfterProposal === 20 &&
                bookingsAfterProposal === 0,
            details: {
                availableSeats: seatsAfterProposal,
                bookingRecords: bookingsAfterProposal,
            },
        });

        // TEST 3: Retrieve active proposal

        const active = await getActiveBookingIntent(
            db,
            customerA,
            conversationA
        );

        results.push({
            test: "Active proposal retrieval",
            passed:
                active.success &&
                active.intent.id === first.intent.id,
            details: active,
        });

        // TEST 4: Customer isolation

        const unauthorized =
            await acceptBookingIntent(
                db,
                customerB,
                conversationB,
                first.intent.confirmationCode
            );

        results.push({
            test: "Unauthorized confirmation rejected",
            passed:
                !unauthorized.success &&
                unauthorized.error ===
                    "INTENT_NOT_FOUND",
            details: unauthorized,
        });

        // TEST 5: Conversation ownership

        const wrongConversation =
            await createBookingIntent(db, {
                ...input,
                conversationId: conversationB,
            });

        results.push({
            test: "Conversation ownership validation",
            passed:
                !wrongConversation.success &&
                wrongConversation.error ===
                    "INVALID_CONVERSATION",
            details: wrongConversation,
        });

        // TEST 6: Supersede an existing proposal

        const second = await createBookingIntent(
            db,
            input
        );

        if (!second.success) {
            throw new Error(
                JSON.stringify(second)
            );
        }

        const superseded = await getBookingIntent(
            db,
            customerA,
            conversationA,
            first.intent.confirmationCode
        );

        const oldConfirmation =
            await acceptBookingIntent(
                db,
                customerA,
                conversationA,
                first.intent.confirmationCode
            );

        results.push({
            test: "Superseded proposal protection",
            passed:
                superseded.success &&
                superseded.intent.status ===
                    "superseded" &&
                !oldConfirmation.success &&
                second.intent.id !== first.intent.id,
            details: {
                oldProposal: superseded,
                oldConfirmation,
                newProposal: second,
            },
        });

        // TEST 7: Reject a proposal

        const rejected = await rejectBookingIntent(
            db,
            customerA,
            conversationA,
            second.intent.confirmationCode
        );

        const rejectedConfirmation =
            await acceptBookingIntent(
                db,
                customerA,
                conversationA,
                second.intent.confirmationCode
            );

        results.push({
            test: "Rejected proposal protection",
            passed:
                rejected.success &&
                rejected.intent.status ===
                    "rejected" &&
                !rejectedConfirmation.success &&
                await countBookings() === 0,
            details: {
                rejected,
                rejectedConfirmation,
            },
        });

        // TEST 8: Expired proposal rejection
        //
        // Insert a synthetic expired proposal
        // without modifying the immutable quote.

        const expiredId = crypto.randomUUID();

        const expiredCode = crypto.randomUUID()
            .replace(/-/g, "")
            .slice(0, 12)
            .toUpperCase();

        await db.prepare(`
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
            SELECT
                ?,
                customer_id,
                conversation_id,
                ?,
                booking_date,
                start_time,
                end_time,
                total_participants,
                total_amount_paise,
                currency,
                items_json,
                customer_notes,
                'pending',
                ?
            FROM booking_intents
            WHERE id = ?
        `).bind(
            expiredId,
            expiredCode,
            new Date(
                Date.now() - 60000
            ).toISOString(),
            second.intent.id
        ).run();

        const expiredConfirmation =
            await acceptBookingIntent(
                db,
                customerA,
                conversationA,
                expiredCode
            );

        results.push({
            test: "Expired proposal protection",
            passed:
                !expiredConfirmation.success &&
                expiredConfirmation.error ===
                    "INTENT_EXPIRED",
            details: expiredConfirmation,
        });

        // TEST 9: Immutable quotation

        const third = await createBookingIntent(
            db,
            input
        );

        if (!third.success) {
            throw new Error(
                JSON.stringify(third)
            );
        }

        let immutableRejected = false;

        try {
            await db.prepare(`
                UPDATE booking_intents
                SET total_amount_paise = 1
                WHERE id = ?
            `).bind(
                third.intent.id
            ).run();

        } catch (error) {
            immutableRejected = String(error)
                .includes(
                    "IMMUTABLE_BOOKING_INTENT"
                );
        }

        results.push({
            test: "Immutable quotation protection",
            passed: immutableRejected,
            details: {
                modificationRejected:
                    immutableRejected,
            },
        });

        // TEST 10: Accept a valid proposal

        const accepted = await acceptBookingIntent(
            db,
            customerA,
            conversationA,
            third.intent.confirmationCode
        );

        if (!accepted.success) {
            throw new Error(
                JSON.stringify(accepted)
            );
        }

        const acceptedIntent =
            await getBookingIntent(
                db,
                customerA,
                conversationA,
                third.intent.confirmationCode
            );

        results.push({
            test: "Atomic proposal acceptance",
            passed:
                accepted.booking.status ===
                    "pending_payment" &&
                accepted.booking.totalAmount ===
                    3394 &&
                accepted.booking.totalParticipants ===
                    6 &&
                acceptedIntent.success &&
                acceptedIntent.intent.status ===
                    "accepted" &&
                acceptedIntent.intent.bookingId ===
                    accepted.booking.id,
            details: {
                booking: accepted,
                proposal: acceptedIntent,
            },
        });

        // TEST 11: Acceptance reserves seats

        const seatsAfterAcceptance =
            await getAvailableSeats();

        results.push({
            test: "Accepted proposal reserves seats",
            passed:
                seatsAfterAcceptance === 14 &&
                await countBookings() === 1,
            details: {
                availableSeats:
                    seatsAfterAcceptance,
                bookingRecords:
                    await countBookings(),
            },
        });

        // TEST 12: Repeated confirmation

        const repeated = await acceptBookingIntent(
            db,
            customerA,
            conversationA,
            third.intent.confirmationCode
        );

        results.push({
            test: "Repeated confirmation protection",
            passed:
                repeated.success &&
                repeated.booking.reference ===
                    accepted.booking.reference &&
                await countBookings() === 1,
            details: repeated,
        });

        await cancelBooking(
            db,
            customerA,
            accepted.booking.reference
        );

        // TEST 13: Concurrent confirmation

        const fourth = await createBookingIntent(
            db,
            input
        );

        if (!fourth.success) {
            throw new Error(
                JSON.stringify(fourth)
            );
        }

        const [confirmationA, confirmationB] =
            await Promise.all([
                acceptBookingIntent(
                    db,
                    customerA,
                    conversationA,
                    fourth.intent.confirmationCode
                ),

                acceptBookingIntent(
                    db,
                    customerA,
                    conversationA,
                    fourth.intent.confirmationCode
                ),
            ]);

        const concurrentCount =
            await db.prepare(`
                SELECT COUNT(*) AS total
                FROM bookings
                WHERE customer_id = ?
                AND idempotency_key = ?
            `).bind(
                customerA,
                `intent:${fourth.intent.id}`
            ).first<{ total: number }>();

        results.push({
            test: "Concurrent confirmation protection",
            passed:
                confirmationA.success &&
                confirmationB.success &&
                confirmationA.booking.reference ===
                    confirmationB.booking.reference &&
                concurrentCount?.total === 1,
            details: {
                confirmationA,
                confirmationB,
                databaseRecords:
                    concurrentCount?.total,
            },
        });

        // TEST 14: Terminal proposal protection

        let terminalRejected = false;

        try {
            await db.prepare(`
                UPDATE booking_intents
                SET status = 'pending'
                WHERE id = ?
            `).bind(
                third.intent.id
            ).run();

        } catch (error) {
            terminalRejected = String(error)
                .includes(
                    "TERMINAL_INTENT_STATUS"
                );
        }

        results.push({
            test: "Terminal proposal protection",
            passed: terminalRejected,
            details: {
                reopeningRejected:
                    terminalRejected,
            },
        });

    } catch (error) {

        results.push({
            test: "Test execution",
            passed: false,
            details: {
                error: String(error),
            },
        });

    } finally {

        // Remove only synthetic test records.
        // Delete intents before bookings because
        // intents reference booking IDs.

        await db.batch([
            db.prepare(`
                DELETE FROM booking_intents
                WHERE customer_id IN (?, ?)
            `).bind(customerA, customerB),

            db.prepare(`
                DELETE FROM booking_items
                WHERE booking_id IN (
                    SELECT id
                    FROM bookings
                    WHERE customer_id IN (?, ?)
                )
            `).bind(customerA, customerB),

            db.prepare(`
                DELETE FROM bookings
                WHERE customer_id IN (?, ?)
            `).bind(customerA, customerB),

            db.prepare(`
                DELETE FROM conversations
                WHERE customer_id IN (?, ?)
            `).bind(customerA, customerB),

            db.prepare(`
                DELETE FROM customers
                WHERE id IN (?, ?)
            `).bind(customerA, customerB),
        ]);
    }

    const passed = results.filter(
        result => result.passed
    ).length;

    return Response.json({
        success:
            results.length === 14 &&
            passed === 14,
        totalTests: 14,
        executedTests: results.length,
        passed,
        failed: results.length - passed,
        bookingDate,
        startTime,
        results,
    });
}
