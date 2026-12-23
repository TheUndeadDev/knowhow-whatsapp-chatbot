
import {
    createBookingIntent,
    getBookingIntent,
    rejectBookingIntent,
} from "./booking-intent";

import {
    acceptBookingIntent,
} from "./booking-confirmation";

import {
    createBooking,
    cancelBooking,
} from "./booking";

import {
    checkAvailability,
    getStudioDate,
} from "./availability";

export async function runBookingIntentEdgeTests(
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

    const workshopName =
        `Temporary Test Workshop ${crypto.randomUUID()}`;

    const bookingDate = getStudioDate(
        new Date(Date.now() + 7 * 86400000)
    );

    const startTime = "15:00";

    let workshopId: number | undefined;

    async function countBookings(
        customerId: string
    ) {
        const row = await db.prepare(`
            SELECT COUNT(*) AS total
            FROM bookings
            WHERE customer_id = ?
        `).bind(
            customerId
        ).first<{ total: number }>();

        return row?.total ?? 0;
    }

    async function availableSeats() {

        const availability =
            await checkAvailability(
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

        return availability.slots.find(
            slot => slot.startTime === startTime
        )?.availableSeats ?? 0;
    }

    async function proposal(
        customerId = customerA,
        conversationId = conversationA,
        participants = 6
    ) {

        if (workshopId === undefined) {
            throw new Error(
                "Temporary workshop not created"
            );
        }

        const result = await createBookingIntent(
            db,
            {
                customerId,
                conversationId,
                bookingDate,
                startTime,
                items: [
                    {
                        workshopId,
                        participants,
                    },
                ],
            }
        );

        if (!result.success) {
            throw new Error(
                JSON.stringify(result)
            );
        }

        return result.intent;
    }

    async function cancelTestReservations() {

        const bookings = await db.prepare(`
            SELECT
                customer_id,
                booking_reference
            FROM bookings
            WHERE customer_id IN (?, ?)
            AND status = 'pending_payment'
            AND datetime(expires_at)
                > CURRENT_TIMESTAMP
        `).bind(
            customerA,
            customerB
        ).all<{
            customer_id: string;
            booking_reference: string;
        }>();

        for (const booking of bookings.results) {

            const result = await cancelBooking(
                db,
                booking.customer_id,
                booking.booking_reference
            );

            if (!result.success) {
                throw new Error(
                    "Unable to release test reservation"
                );
            }
        }
    }

    try {

        // Create isolated test customers,
        // conversations and a temporary workshop.

        await db.batch([

            db.prepare(`
                INSERT INTO customers (
                    id, phone_number, name
                )
                VALUES (?, ?, ?)
            `).bind(
                customerA,
                `edge-test-${customerA}`,
                "Edge Test Customer A"
            ),

            db.prepare(`
                INSERT INTO customers (
                    id, phone_number, name
                )
                VALUES (?, ?, ?)
            `).bind(
                customerB,
                `edge-test-${customerB}`,
                "Edge Test Customer B"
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

            db.prepare(`
                INSERT INTO workshops (
                    name,
                    description,
                    price_paise,
                    duration_minutes,
                    tags,
                    is_active
                )
                VALUES (
                    ?,
                    'Temporary integration test workshop',
                    50000,
                    120,
                    '[]',
                    1
                )
            `).bind(workshopName),
        ]);

        const workshop = await db.prepare(`
            SELECT id
            FROM workshops
            WHERE name = ?
        `).bind(
            workshopName
        ).first<{ id: number }>();

        if (!workshop) {
            throw new Error(
                "Temporary workshop creation failed"
            );
        }

        workshopId = workshop.id;

        const initialSeats =
            await availableSeats();

        if (initialSeats !== 20) {
            throw new Error(
                `Test requires 20 available seats; found ${initialSeats}`
            );
        }

        // TEST 1: Price changes after quotation.

        const priceIntent = await proposal();

        await db.prepare(`
            UPDATE workshops
            SET price_paise = 60000
            WHERE id = ?
        `).bind(workshopId).run();

        const priceResult =
            await acceptBookingIntent(
                db,
                customerA,
                conversationA,
                priceIntent.confirmationCode
            );

        results.push({
            test: "Changed workshop price rejected",
            passed:
                !priceResult.success &&
                priceResult.error ===
                    "WORKSHOP_PRICE_CHANGED" &&
                await countBookings(customerA) === 0,
            details: priceResult,
        });

        await db.prepare(`
            UPDATE workshops
            SET price_paise = 50000
            WHERE id = ?
        `).bind(workshopId).run();

        // TEST 2: Workshop becomes inactive.

        const inactiveIntent = await proposal();

        await db.prepare(`
            UPDATE workshops
            SET is_active = 0
            WHERE id = ?
        `).bind(workshopId).run();

        const inactiveResult =
            await acceptBookingIntent(
                db,
                customerA,
                conversationA,
                inactiveIntent.confirmationCode
            );

        results.push({
            test: "Inactive workshop rejected",
            passed:
                !inactiveResult.success &&
                inactiveResult.error ===
                    "WORKSHOP_PRICE_CHANGED" &&
                await countBookings(customerA) === 0,
            details: inactiveResult,
        });

        await db.prepare(`
            UPDATE workshops
            SET is_active = 1
            WHERE id = ?
        `).bind(workshopId).run();

        // TEST 3: Seats become unavailable
        // after proposal creation.

        const capacityIntent = await proposal();

        const blockingBooking = await createBooking(
            db,
            {
                customerId: customerB,
                bookingDate,
                startTime,
                items: [
                    {
                        workshopId,
                        participants: 16,
                    },
                ],
                idempotencyKey:
                    crypto.randomUUID(),
            }
        );

        if (!blockingBooking.success) {
            throw new Error(
                JSON.stringify(blockingBooking)
            );
        }

        const capacityResult =
            await acceptBookingIntent(
                db,
                customerA,
                conversationA,
                capacityIntent.confirmationCode
            );

        results.push({
            test: "Capacity change after quotation",
            passed:
                !capacityResult.success &&
                (
                    capacityResult.error ===
                        "SLOT_UNAVAILABLE" ||
                    capacityResult.error ===
                        "INSUFFICIENT_CAPACITY"
                ) &&
                await availableSeats() === 4 &&
                await countBookings(customerA) === 0,
            details: {
                confirmation: capacityResult,
                availableSeats:
                    await availableSeats(),
            },
        });

        await cancelTestReservations();

        // TEST 4: Two customers compete
        // for the same available seats.

        const competingA = await proposal(
            customerA,
            conversationA,
            12
        );

        const competingB = await proposal(
            customerB,
            conversationB,
            12
        );

        const [raceA, raceB] = await Promise.all([

            acceptBookingIntent(
                db,
                customerA,
                conversationA,
                competingA.confirmationCode
            ),

            acceptBookingIntent(
                db,
                customerB,
                conversationB,
                competingB.confirmationCode
            ),
        ]);

        const successfulConfirmations =
            [raceA, raceB].filter(
                result => result.success
            ).length;

        const rejectedConfirmation =
            [raceA, raceB].find(
                result => !result.success
            );

        results.push({
            test: "Concurrent competing customers",
            passed:
                successfulConfirmations === 1 &&
                rejectedConfirmation !== undefined &&
                !rejectedConfirmation.success &&
                (
                    rejectedConfirmation.error ===
                        "SLOT_UNAVAILABLE" ||
                    rejectedConfirmation.error ===
                        "INSUFFICIENT_CAPACITY"
                ) &&
                await availableSeats() === 8,
            details: {
                customerA: raceA,
                customerB: raceB,
                availableSeats:
                    await availableSeats(),
            },
        });

        await cancelTestReservations();

        // TEST 5: Force a transaction failure.
        //
        // The reservation amount intentionally
        // differs from the immutable quotation.
        // The acceptance trigger must reject it
        // and roll back every preceding write.

        const rollbackIntent = await proposal();

        const rollbackBookingId =
            crypto.randomUUID();

        const rollbackItemId =
            crypto.randomUUID();

        const seatsBeforeRollback =
            await availableSeats();

        let rollbackRejected = false;

        try {

            await db.batch([

                db.prepare(`
                    UPDATE booking_intents
                    SET status = 'processing'
                    WHERE id = ?
                    AND status = 'pending'
                `).bind(rollbackIntent.id),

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
                        idempotency_key
                    )
                    VALUES (
                        ?, ?, ?, ?, ?, ?,
                        6, 1,
                        'INR',
                        'pending_payment',
                        ?, ?
                    )
                `).bind(
                    rollbackBookingId,
                    `TEST-${rollbackBookingId}`,
                    customerA,
                    bookingDate,
                    startTime,
                    rollbackIntent.endTime,
                    new Date(
                        Date.now() + 900000
                    ).toISOString(),
                    `intent:${rollbackIntent.id}`
                ),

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
                    VALUES (
                        ?, ?, ?, ?,
                        6, 50000, 300000
                    )
                `).bind(
                    rollbackItemId,
                    rollbackBookingId,
                    workshopId,
                    workshopName
                ),

                db.prepare(`
                    UPDATE booking_intents
                    SET
                        status = 'accepted',
                        booking_id = ?,
                        accepted_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                `).bind(
                    rollbackBookingId,
                    rollbackIntent.id
                ),
            ]);

        } catch (error) {

            rollbackRejected = String(error)
                .includes(
                    "BOOKING_INTENT_MISMATCH"
                );
        }

        const rolledBackBooking =
            await db.prepare(`
                SELECT id
                FROM bookings
                WHERE id = ?
            `).bind(
                rollbackBookingId
            ).first();

        const rolledBackItem =
            await db.prepare(`
                SELECT id
                FROM booking_items
                WHERE id = ?
            `).bind(
                rollbackItemId
            ).first();

        const restoredIntent =
            await getBookingIntent(
                db,
                customerA,
                conversationA,
                rollbackIntent.confirmationCode
            );

        results.push({
            test: "Atomic confirmation rollback",
            passed:
                rollbackRejected &&
                rolledBackBooking === null &&
                rolledBackItem === null &&
                restoredIntent.success &&
                restoredIntent.intent.status ===
                    "pending" &&
                restoredIntent.intent.bookingId ===
                    null &&
                await availableSeats() ===
                    seatsBeforeRollback,
            details: {
                transactionRejected:
                    rollbackRejected,
                orphanBooking:
                    rolledBackBooking !== null,
                orphanItem:
                    rolledBackItem !== null,
                proposal: restoredIntent,
                availableSeats:
                    await availableSeats(),
            },
        });

        // TEST 6: Conversation closes before
        // the customer confirms.

        const closedIntent = await proposal();

        const beforeClosed =
            await countBookings(customerA);

        await db.prepare(`
            UPDATE conversations
            SET status = 'closed'
            WHERE id = ?
        `).bind(conversationA).run();

        const closedResult =
            await acceptBookingIntent(
                db,
                customerA,
                conversationA,
                closedIntent.confirmationCode
            );

        results.push({
            test: "Closed conversation rejected",
            passed:
                !closedResult.success &&
                closedResult.error ===
                    "INVALID_CONVERSATION" &&
                await countBookings(customerA) ===
                    beforeClosed,
            details: closedResult,
        });

        await db.prepare(`
            UPDATE conversations
            SET status = 'active'
            WHERE id = ?
        `).bind(conversationA).run();

        // TEST 7: Confirmation and rejection
        // occur simultaneously.

        const decisionIntent = await proposal();

        const beforeDecision =
            await countBookings(customerA);

        const [confirmDecision, rejectDecision] =
            await Promise.all([

                acceptBookingIntent(
                    db,
                    customerA,
                    conversationA,
                    decisionIntent.confirmationCode
                ),

                rejectBookingIntent(
                    db,
                    customerA,
                    conversationA,
                    decisionIntent.confirmationCode
                ),
            ]);

        const finalDecision =
            await getBookingIntent(
                db,
                customerA,
                conversationA,
                decisionIntent.confirmationCode
            );

        const decisionBookingCount =
            await countBookings(customerA);

        const consistentDecision =
            finalDecision.success &&
            (
                (
                    confirmDecision.success &&
                    !rejectDecision.success &&
                    finalDecision.intent.status ===
                        "accepted" &&
                    decisionBookingCount ===
                        beforeDecision + 1 &&
                    await availableSeats() === 14
                ) ||
                (
                    !confirmDecision.success &&
                    rejectDecision.success &&
                    finalDecision.intent.status ===
                        "rejected" &&
                    decisionBookingCount ===
                        beforeDecision &&
                    await availableSeats() === 20
                )
            );

        results.push({
            test: "Concurrent confirmation and rejection",
            passed: consistentDecision,
            details: {
                confirmation: confirmDecision,
                rejection: rejectDecision,
                finalProposal: finalDecision,
            },
        });

        await cancelTestReservations();

        // TEST 8: Confirmation and replacement
        // of the original proposal occur together.

        const originalIntent = await proposal();

        const beforeReplacement =
            await countBookings(customerA);

        const [originalConfirmation, replacement] =
            await Promise.all([

                acceptBookingIntent(
                    db,
                    customerA,
                    conversationA,
                    originalIntent.confirmationCode
                ),

                createBookingIntent(
                    db,
                    {
                        customerId: customerA,
                        conversationId: conversationA,
                        bookingDate,
                        startTime,
                        items: [
                            {
                                workshopId,
                                participants: 4,
                            },
                        ],
                    }
                ),
            ]);

        const finalOriginal =
            await getBookingIntent(
                db,
                customerA,
                conversationA,
                originalIntent.confirmationCode
            );

        const replacementCount =
            await countBookings(customerA);

        const consistentReplacement =
            replacement.success &&
            finalOriginal.success &&
            replacement.intent.status ===
                "pending" &&
            replacement.intent.totalParticipants ===
                4 &&
            (
                (
                    originalConfirmation.success &&
                    finalOriginal.intent.status ===
                        "accepted" &&
                    replacementCount ===
                        beforeReplacement + 1 &&
                    await availableSeats() === 14
                ) ||
                (
                    !originalConfirmation.success &&
                    finalOriginal.intent.status ===
                        "superseded" &&
                    replacementCount ===
                        beforeReplacement &&
                    await availableSeats() === 20
                )
            );

        results.push({
            test: "Concurrent confirmation and replacement",
            passed: consistentReplacement,
            details: {
                originalConfirmation,
                replacement,
                originalProposal: finalOriginal,
                availableSeats:
                    await availableSeats(),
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

        // Clean up only isolated test records.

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

            db.prepare(`
                DELETE FROM workshops
                WHERE name = ?
            `).bind(workshopName),
        ]);
    }

    const passed = results.filter(
        result => result.passed
    ).length;

    return Response.json({
        success:
            results.length === 8 &&
            passed === 8,
        totalTests: 8,
        executedTests: results.length,
        passed,
        failed: results.length - passed,
        bookingDate,
        startTime,
        results,
    });
}
