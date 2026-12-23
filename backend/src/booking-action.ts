
import {
    getBookingIntent,
    rejectBookingIntent,
} from "./booking-intent";

import {
    acceptBookingIntent,
} from "./booking-confirmation";

export type BookingAction =
    | {
        type: "confirm";
        confirmationCode: string;
    }
    | {
        type: "reject";
        confirmationCode: string;
    };

export interface BookingActionResult {
    handled: boolean;
    success: boolean;
    reply: string;
    error?: string;
    bookingReference?: string;
    bookingStatus?: string;
}

function formatCurrency(amount: number): string {

    return new Intl.NumberFormat("en-IN", {
        style: "currency",
        currency: "INR",
        maximumFractionDigits: 2,
    }).format(amount);
}

function formatDate(date: string): string {

    return new Intl.DateTimeFormat("en-IN", {
        day: "numeric",
        month: "long",
        year: "numeric",
        timeZone: "Asia/Kolkata",
    }).format(
        new Date(`${date}T00:00:00+05:30`)
    );
}

function formatTime(time: string): string {

    const [hours, minutes] =
        time.split(":").map(Number);

    const period = hours >= 12 ? "PM" : "AM";

    return `${hours % 12 || 12}:${String(minutes)
        .padStart(2, "0")} ${period}`;
}

// ==========================================
// PARSE EXPLICIT CUSTOMER ACTION
// ==========================================

export function parseBookingAction(
    message: string
): BookingAction | null {

    const normalized = message.trim();

    const match = normalized.match(
        /^(CONFIRM|REJECT)\s+([A-F0-9]{12})$/i
    );

    if (!match) {
        return null;
    }

    return {
        type:
            match[1].toUpperCase() === "CONFIRM"
                ? "confirm"
                : "reject",

        confirmationCode:
            match[2].toUpperCase(),
    };
}

// ==========================================
// PROCESS TRUSTED CUSTOMER ACTION
// ==========================================

export async function handleBookingAction(
    db: D1Database,
    customerId: string,
    conversationId: string,
    action: BookingAction
): Promise<BookingActionResult> {

    if (
        !customerId ||
        !conversationId ||
        !/^[A-F0-9]{12}$/.test(
            action.confirmationCode
        )
    ) {
        return {
            handled: true,
            success: false,
            error: "INVALID_ACTION",
            reply:
                "That booking request is invalid. " +
                "Please request a new booking proposal.",
        };
    }

    if (
        action.type !== "confirm" &&
        action.type !== "reject"
    ) {
        return {
            handled: true,
            success: false,
            error: "INVALID_ACTION",
            reply: "Invalid booking action.",
        };
    }

    // Verify that the proposal belongs
    // to this customer and conversation.

    const proposal = await getBookingIntent(
        db,
        customerId,
        conversationId,
        action.confirmationCode
    );

    if (!proposal.success) {

        return {
            handled: true,
            success: false,
            error: proposal.error,
            reply:
                "I couldn't find that booking proposal. " +
                "Would you like me to prepare a new one?",
        };
    }

    // ==========================================
    // CUSTOMER REJECTION
    // ==========================================

    if (action.type === "reject") {

        if (proposal.intent.status === "rejected") {

            return {
                handled: true,
                success: true,
                reply:
                    "That proposal has already been declined. " +
                    "We can explore other workshops whenever you're ready!",
            };
        }

        const result = await rejectBookingIntent(
            db,
            customerId,
            conversationId,
            action.confirmationCode
        );

        if (!result.success) {

            return {
                handled: true,
                success: false,
                error: result.error,
                reply:
                    "This proposal can no longer be declined. " +
                    "Declining a proposal does not cancel an existing reservation.",
            };
        }

        return {
            handled: true,
            success: true,
            reply:
                "No worries! I've cancelled this booking proposal. " +
                "Would you like to explore another activity or change your booking details?",
        };
    }

    // ==========================================
    // CUSTOMER CONFIRMATION
    // ==========================================

    const result = await acceptBookingIntent(
        db,
        customerId,
        conversationId,
        action.confirmationCode
    );

    if (!result.success) {

        let reply: string;

        switch (result.error) {

            case "INTENT_EXPIRED":

                reply =
                    "Your booking proposal has expired. " +
                    "Would you like me to check availability and prepare a fresh quote?";

                break;

            case "WORKSHOP_PRICE_CHANGED":

                reply =
                    "The workshop details have changed since your quote. " +
                    "Let me help you with an updated booking proposal.";

                break;

            case "SLOT_UNAVAILABLE":
            case "INSUFFICIENT_CAPACITY":

                reply =
                    "Unfortunately, that time slot no longer has enough seats. " +
                    "Would you like to check another available slot?";

                break;

            case "INTENT_NOT_ACTIVE":

                reply =
                    "This booking proposal is no longer active. " +
                    "Please request a new proposal to continue.";

                break;

            case "INVALID_CONVERSATION":

                reply =
                    "This booking conversation is no longer active. " +
                    "Let's start with a fresh booking request.";

                break;

            default:

                reply =
                    "I couldn't complete your reservation right now. " +
                    "Please try again using the same confirmation code.";

                break;
        }

        return {
            handled: true,
            success: false,
            error: result.error,
            reply,
        };
    }

    const booking = result.booking;

    // ==========================================
    // EXISTING RESERVATION STATUS
    // ==========================================

    // Repeated confirmation may return
    // an existing reservation. Never describe
    // an expired or cancelled booking as active.

    if (booking.status === "expired") {

        return {
            handled: true,
            success: false,
            error: "BOOKING_EXPIRED",
            bookingReference: booking.reference,
            bookingStatus: booking.status,
            reply:
                "Your previous reservation has expired. " +
                "Would you like me to check availability again?",
        };
    }

    if (booking.status === "cancelled") {

        return {
            handled: true,
            success: false,
            error: "BOOKING_CANCELLED",
            bookingReference: booking.reference,
            bookingStatus: booking.status,
            reply:
                "This reservation has already been cancelled. " +
                "I can help you create a new booking.",
        };
    }

    if (booking.status === "confirmed") {

        return {
            handled: true,
            success: true,
            bookingReference: booking.reference,
            bookingStatus: booking.status,
            reply:
                "Your booking is already confirmed!\n\n" +
                `Booking reference: ${booking.reference}\n\n` +
                "We look forward to seeing you at Know How!",
        };
    }

    if (booking.status === "completed") {

        return {
            handled: true,
            success: true,
            bookingReference: booking.reference,
            bookingStatus: booking.status,
            reply:
                "This booking has already been completed.\n\n" +
                `Booking reference: ${booking.reference}`,
        };
    }

    if (booking.status !== "pending_payment") {

        return {
            handled: true,
            success: false,
            error: "UNEXPECTED_BOOKING_STATUS",
            bookingReference: booking.reference,
            bookingStatus: booking.status,
            reply:
                "I'm unable to verify the current reservation status. " +
                "Please contact our studio for assistance.",
        };
    }

    // ==========================================
    // FORMAT SUCCESSFUL TEMPORARY RESERVATION
    // ==========================================

    const workshopDetails = booking.items.map(
        item =>
            `• ${item.workshopName} × ${item.participants}` +
            ` — ${formatCurrency(item.subtotal)}`
    ).join("\n");

    const expiryTime = booking.expiresAt
        ? new Intl.DateTimeFormat("en-IN", {
            day: "numeric",
            month: "short",
            hour: "numeric",
            minute: "2-digit",
            hour12: true,
            timeZone: "Asia/Kolkata",
        }).format(new Date(booking.expiresAt))
        : null;

    const reply = [

        "Lovely! Your seats have been temporarily reserved. 🎨",

        "",

        `*Booking reference:* ${booking.reference}`,

        `*Date:* ${formatDate(booking.date)}`,

        `*Time:* ${formatTime(booking.startTime)} – ${formatTime(booking.endTime)}`,

        `*Participants:* ${booking.totalParticipants}`,

        "",

        "*Selected activities:*",

        workshopDetails,

        "",

        `*Total amount:* ${formatCurrency(booking.totalAmount)}`,

        "*Status:* Pending payment",

        ...(expiryTime
            ? [`*Reservation expires:* ${expiryTime} IST`]
            : []),

        "",

        "Your booking is not yet confirmed. " +
        "Online payment is currently unavailable in this development version.",

    ].join("\n");

    return {
        handled: true,
        success: true,
        bookingReference: booking.reference,
        bookingStatus: booking.status,
        reply,
    };
}

// ==========================================
// ENTRY POINT FOR INCOMING TEXT MESSAGES
// ==========================================

export async function handleBookingActionMessage(
    db: D1Database,
    customerId: string,
    conversationId: string,
    message: string
): Promise<BookingActionResult> {

    const action = parseBookingAction(message);

    if (!action) {

        return {
            handled: false,
            success: false,
            reply: "",
        };
    }

    return await handleBookingAction(
        db,
        customerId,
        conversationId,
        action
    );
}
