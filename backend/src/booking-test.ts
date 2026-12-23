
import {
    createBooking,
    getBooking,
    listBookings,
    cancelBooking,
} from "./booking";

import { getOrCreateCustomer } from "./database";

import { getStudioDate } from "./availability";

export async function runBookingTests(
    db: D1Database
): Promise<Response> {

    const results: {
        test: string;
        passed: boolean;
        details: unknown;
    }[] = [];

    const runId = crypto.randomUUID();

    const phoneA =
        "1202555" +
        String(
            crypto.getRandomValues(
                new Uint32Array(1)
            )[0] % 10000
        ).padStart(4, "0");

    const customerA = await getOrCreateCustomer(
        db,
        phoneA
    );

    const tomorrow = getStudioDate(
        new Date(Date.now() + 86400000)
    );

    const input = {
        customerId: customerA,
        bookingDate: tomorrow,
        startTime: "15:00",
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
        idempotencyKey: `${runId}-booking`,
    };

    const references: string[] = [];

    try {
        // Test 1: Create a multi-workshop booking.
        const created = await createBooking(
            db,
            input
        );

        if (!created.success) {
            return Response.json({
                success: false,
                test: "Booking creation",
                details: created,
            });
        }

        const reference = created.booking.reference;

        references.push(reference);

        results.push({
            test: "Booking creation",
            passed:
                created.booking.status ===
                "pending_payment",
            details: created.booking,
        });

        // Test 2: Verify participant count.
        results.push({
            test: "Participant calculation",
            passed:
                created.booking.totalParticipants === 6,
            details: {
                expected: 6,
                actual:
                    created.booking.totalParticipants,
            },
        });

        // Test 3: Verify pricing.
        results.push({
            test: "Price calculation",
            passed:
                created.booking.totalAmount === 3394,
            details: {
                expected: 3394,
                actual:
                    created.booking.totalAmount,
            },
        });

        // Test 4: Verify multiple workshops.
        results.push({
            test: "Multiple workshop selection",
            passed:
                created.booking.items.length === 2,
            details: created.booking.items,
        });

        // Test 5: Repeat the same booking request.
        const duplicate = await createBooking(
            db,
            input
        );

        results.push({
            test: "Duplicate booking prevention",
            passed:
                duplicate.success &&
                duplicate.booking.reference === reference,
            details: duplicate,
        });

        // Test 6: Retrieve booking.
        const retrieved = await getBooking(
            db,
            customerA,
            reference
        );

        results.push({
            test: "Booking retrieval",
            passed:
                retrieved.success &&
                retrieved.booking.reference === reference,
            details: retrieved,
        });

        // Test 7: List customer bookings.
        const listed = await listBookings(
            db,
            customerA
        );

        results.push({
            test: "Customer booking history",
            passed: listed.bookings.some(
                booking =>
                    booking.booking_reference ===
                    reference
            ),
            details: listed,
        });

        // Test 8: Prevent cross-customer access.
        const unauthorized = await getBooking(
            db,
            crypto.randomUUID(),
            reference
        );

        results.push({
            test: "Customer isolation",
            passed: !unauthorized.success,
            details: unauthorized,
        });

        // Test 9: Reject invalid workshop.
        const invalid = await createBooking(db, {
            ...input,
            items: [
                {
                    workshopId: 999999,
                    participants: 1,
                },
            ],
            idempotencyKey: `${runId}-invalid`,
        });

        if (invalid.success) {
            references.push(
                invalid.booking.reference
            );
        }

        results.push({
            test: "Invalid workshop rejection",
            passed: !invalid.success,
            details: invalid,
        });

        // Test 10: Cancel the reservation.
        const cancelled = await cancelBooking(
            db,
            customerA,
            reference
        );

        results.push({
            test: "Booking cancellation",
            passed:
                cancelled.success &&
                cancelled.booking.status === "cancelled",
            details: cancelled,
        });

    } finally {
        // Release any remaining test reservations.
        for (const reference of references) {
            await cancelBooking(
                db,
                customerA,
                reference
            );
        }
    }

    const passed = results.filter(
        result => result.passed
    ).length;

    return Response.json({
        success: passed === results.length,
        totalTests: results.length,
        passed,
        failed: results.length - passed,
        results,
    });
}
