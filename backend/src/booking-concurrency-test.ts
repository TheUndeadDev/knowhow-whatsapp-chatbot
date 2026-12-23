import {
    createBooking,
    getBooking,
    cancelBooking,
} from "./booking";

import {
    checkAvailability,
    getStudioDate,
} from "./availability";

export async function runBookingConcurrencyTests(
    db: D1Database
): Promise<Response> {

    const results: {
        test: string;
        passed: boolean;
        details: unknown;
    }[] = [];

    const runId = crypto.randomUUID();

    const customerA = crypto.randomUUID();
    const customerB = crypto.randomUUID();

    const bookingDate = getStudioDate(
        new Date(Date.now() + 3 * 86400000)
    );

    const startTime = "15:00";
    const endTime = "17:00";

    const baseInput = {
        bookingDate,
        startTime,
    };

    const expiresAt = () =>
        new Date(
            Date.now() + 15 * 60 * 1000
        ).toISOString();

    // Create isolated synthetic test customers.
    await db.batch([
        db.prepare(`
            INSERT INTO customers (
                id, phone_number, name
            )
            VALUES (?, ?, ?)
        `).bind(
            customerA,
            `test-${customerA}`,
            "Concurrency Test A"
        ),

        db.prepare(`
            INSERT INTO customers (
                id, phone_number, name
            )
            VALUES (?, ?, ?)
        `).bind(
            customerB,
            `test-${customerB}`,
            "Concurrency Test B"
        ),
    ]);

    // Retrieve available seats for the test slot.
    async function getAvailableSeats(): Promise<number> {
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

    // Release test reservations between scenarios.
    async function releaseReservations() {
        await db.prepare(`
            UPDATE bookings
            SET
                status = 'cancelled',
                revision = revision + 1,
                cancelled_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
            WHERE customer_id IN (?, ?)
            AND status = 'pending_payment'
            AND datetime(expires_at) > CURRENT_TIMESTAMP
        `).bind(
            customerA,
            customerB
        ).run();
    }

    // Direct database insert to test the trigger
    // independently of application validation.
    function directBookingInsert(
        customerId: string,
        participants: number,
        bookingId: string,
        reference: string
    ): D1PreparedStatement {

        return db.prepare(`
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
                ?, ?, ?, ?, ?, ?, ?, ?,
                'INR',
                'pending_payment',
                ?, ?
            )
        `).bind(
            bookingId,
            reference,
            customerId,
            bookingDate,
            startTime,
            endTime,
            participants,
            participants * 49900,
            expiresAt(),
            bookingId
        );
    }

    try {

        // Verify the test slot is completely empty.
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

        // ==========================================
        // TEST 1: Concurrent booking requests
        // ==========================================

        const concurrentResults =
            await Promise.all([
                createBooking(db, {
                    ...baseInput,
                    customerId: customerA,
                    items: [
                        {
                            workshopId: 5,
                            participants: 12,
                        },
                    ],
                    idempotencyKey: `${runId}-a`,
                }),

                createBooking(db, {
                    ...baseInput,
                    customerId: customerB,
                    items: [
                        {
                            workshopId: 5,
                            participants: 12,
                        },
                    ],
                    idempotencyKey: `${runId}-b`,
                }),
            ]);

        const successfulBookings =
            concurrentResults.filter(
                result => result.success
            ).length;

        const rejectedBookings =
            concurrentResults.filter(
                result =>
                    !result.success &&
                    (
                        result.error ===
                            "INSUFFICIENT_CAPACITY" ||
                        result.error ===
                            "SLOT_UNAVAILABLE"
                    )
            ).length;

        const remainingSeats =
            await getAvailableSeats();

        results.push({
            test: "Concurrent booking protection",
            passed:
                successfulBookings === 1 &&
                rejectedBookings === 1 &&
                remainingSeats === 8,
            details: {
                requestedSeats: 24,
                successfulBookings,
                rejectedBookings,
                remainingSeats,
                responses: concurrentResults,
            },
        });

        await releaseReservations();

        // ==========================================
        // TEST 2: Database-level capacity enforcement
        // ==========================================

        let triggerRejected = false;

        try {
            await directBookingInsert(
                customerA,
                21,
                crypto.randomUUID(),
                `KH-TEST-${runId}-CAPACITY`
            ).run();

        } catch (error) {
            triggerRejected = String(error)
                .includes("INSUFFICIENT_CAPACITY");
        }

        results.push({
            test: "Database capacity trigger",
            passed: triggerRejected,
            details: {
                studioCapacity: 20,
                requestedSeats: 21,
                triggerRejected,
            },
        });

        await releaseReservations();

        // ==========================================
        // TEST 3: Exact maximum capacity
        // ==========================================

        const fullCapacity = await createBooking(
            db,
            {
                ...baseInput,
                customerId: customerA,
                items: [
                    {
                        workshopId: 5,
                        participants: 20,
                    },
                ],
                idempotencyKey: `${runId}-full`,
            }
        );

        const extraBooking = await createBooking(
            db,
            {
                ...baseInput,
                customerId: customerB,
                items: [
                    {
                        workshopId: 5,
                        participants: 1,
                    },
                ],
                idempotencyKey: `${runId}-extra`,
            }
        );

        const seatsAfterFull =
            await getAvailableSeats();

        results.push({
            test: "Exact maximum capacity",
            passed:
                fullCapacity.success &&
                !extraBooking.success &&
                (
                    extraBooking.error ===
                        "SLOT_UNAVAILABLE" ||
                    extraBooking.error ===
                        "INSUFFICIENT_CAPACITY"
                ) &&
                seatsAfterFull === 0,
            details: {
                maximumBooking: fullCapacity,
                extraBooking,
                remainingSeats: seatsAfterFull,
            },
        });

        await releaseReservations();

        // ==========================================
        // TEST 4: Concurrent duplicate requests
        // ==========================================

        const duplicateInput = {
            ...baseInput,
            customerId: customerA,
            items: [
                {
                    workshopId: 5,
                    participants: 4,
                },
            ],
            idempotencyKey: `${runId}-duplicate`,
        };

        const [duplicateA, duplicateB] =
            await Promise.all([
                createBooking(db, duplicateInput),
                createBooking(db, duplicateInput),
            ]);

        const duplicateCount = await db.prepare(`
            SELECT COUNT(*) AS total
            FROM bookings
            WHERE customer_id = ?
            AND idempotency_key = ?
        `).bind(
            customerA,
            duplicateInput.idempotencyKey
        ).first<{ total: number }>();

        results.push({
            test: "Concurrent duplicate prevention",
            passed:
                duplicateA.success &&
                duplicateB.success &&
                duplicateA.booking.reference ===
                    duplicateB.booking.reference &&
                duplicateCount?.total === 1,
            details: {
                firstResponse: duplicateA,
                secondResponse: duplicateB,
                databaseRecords:
                    duplicateCount?.total,
            },
        });

        await releaseReservations();

        // ==========================================
        // TEST 5: Expired reservation detection
        // ==========================================

        const expiryBooking = await createBooking(
            db,
            {
                ...baseInput,
                customerId: customerA,
                items: [
                    {
                        workshopId: 5,
                        participants: 10,
                    },
                ],
                idempotencyKey: `${runId}-expiry`,
            }
        );

        if (!expiryBooking.success) {
            throw new Error(
                "Unable to create expiry test booking"
            );
        }

        const seatsBeforeExpiry =
            await getAvailableSeats();

        // The expiry trigger prevents directly
        // assigning a past expiry to an active hold.
        // Temporarily use a valid short hold.
        const shortExpiry = new Date(
            Date.now() + 2000
        ).toISOString();

        await db.prepare(`
            UPDATE bookings
            SET expires_at = ?,
                revision = revision + 1
            WHERE id = ?
            AND customer_id = ?
        `).bind(
            shortExpiry,
            expiryBooking.booking.id,
            customerA
        ).run();

        await new Promise<void>(
            resolve => setTimeout(resolve, 3000)
        );

        const expired = await getBooking(
            db,
            customerA,
            expiryBooking.booking.reference
        );

        results.push({
            test: "Expired reservation detection",
            passed:
                expired.success &&
                expired.booking.status === "expired",
            details: expired,
        });

        // ==========================================
        // TEST 6: Expired seats become available
        // ==========================================

        const seatsAfterExpiry =
            await getAvailableSeats();

        results.push({
            test: "Expired seats released",
            passed:
                seatsBeforeExpiry === 10 &&
                seatsAfterExpiry === 20,
            details: {
                beforeExpiry: seatsBeforeExpiry,
                afterExpiry: seatsAfterExpiry,
            },
        });

        await releaseReservations();

        // ==========================================
        // TEST 7: Cancelled seats become available
        // ==========================================

        const cancellationBooking =
            await createBooking(db, {
                ...baseInput,
                customerId: customerA,
                items: [
                    {
                        workshopId: 5,
                        participants: 8,
                    },
                ],
                idempotencyKey:
                    `${runId}-cancellation`,
            });

        if (!cancellationBooking.success) {
            throw new Error(
                "Unable to create cancellation test"
            );
        }

        const seatsBeforeCancellation =
            await getAvailableSeats();

        const cancellation = await cancelBooking(
            db,
            customerA,
            cancellationBooking.booking.reference
        );

        const seatsAfterCancellation =
            await getAvailableSeats();

        results.push({
            test: "Cancelled seats released",
            passed:
                cancellation.success &&
                seatsBeforeCancellation === 12 &&
                seatsAfterCancellation === 20,
            details: {
                beforeCancellation:
                    seatsBeforeCancellation,
                afterCancellation:
                    seatsAfterCancellation,
            },
        });

        // ==========================================
        // TEST 8: Atomic transaction rollback
        // ==========================================

        const rollbackId = crypto.randomUUID();

        let transactionRejected = false;

        try {
            await db.batch([
                directBookingInsert(
                    customerA,
                    2,
                    rollbackId,
                    `KH-TEST-${runId}-ROLLBACK`
                ),

                // Deliberately violate subtotal
                // integrity to force batch rollback.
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
                    rollbackId,
                    5,
                    "Tote Bag Painting",
                    2,
                    49900,
                    1
                ),
            ]);

        } catch (error) {
            transactionRejected = String(error)
                .includes("CHECK constraint failed");
        }

        const rollbackRecord = await db.prepare(`
            SELECT id
            FROM bookings
            WHERE id = ?
        `).bind(
            rollbackId
        ).first<{ id: string }>();

        const rollbackItems = await db.prepare(`
            SELECT COUNT(*) AS total
            FROM booking_items
            WHERE booking_id = ?
        `).bind(
            rollbackId
        ).first<{ total: number }>();

        results.push({
            test: "Atomic transaction rollback",
            passed:
                transactionRejected &&
                rollbackRecord === null &&
                rollbackItems?.total === 0,
            details: {
                transactionRejected,
                orphanBookingExists:
                    rollbackRecord !== null,
                remainingItems:
                    rollbackItems?.total,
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

        // Remove only records belonging to
        // the synthetic customers created here.
        await db.batch([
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
