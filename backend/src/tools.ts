import { getWorkshops, getStudioInfo } from "./catalogue";
import { checkAvailability } from "./availability";
import {
    createBookingIntent,
    getActiveBookingIntent,
} from "./booking-intent";
import type { BookingItemInput } from "./booking";

export interface ToolContext {
    customerId: string;
    conversationId: string;
}

export const tools = [
    {
        type: "function" as const,
        function: {
            name: "get_studio_info",
            description:
                "Get verified studio location, opening hours and operating days.",
            parameters: {
                type: "object",
                properties: {},
                required: [],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "get_workshops",
            description:
                "Retrieve active workshops, prices, descriptions, durations and tags.",
            parameters: {
                type: "object",
                properties: {},
                required: [],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "get_eligible_workshops",
            description:
                "Find workshops within a total group budget or per-person budget.",
            parameters: {
                type: "object",
                properties: {
                    participants: {
                        type: "integer",
                        minimum: 1,
                    },
                    budget: {
                        type: "number",
                        minimum: 0,
                        description: "Budget in INR.",
                    },
                    budget_type: {
                        type: "string",
                        enum: ["total", "per_person"],
                    },
                },
                required: [
                    "participants",
                    "budget",
                    "budget_type",
                ],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "calculate_price",
            description:
                "Calculate the exact total price of a workshop for a group.",
            parameters: {
                type: "object",
                properties: {
                    workshop_id: {
                        type: "integer",
                    },
                    participants: {
                        type: "integer",
                        minimum: 1,
                    },
                },
                required: [
                    "workshop_id",
                    "participants",
                ],
            },
        },
    },
    {
        type: "function" as const,
        function: {
            name: "check_availability",
            description:
                "Check available studio time slots and remaining seats for a specific date and group size. Does not create a reservation.",
            parameters: {
                type: "object",
                properties: {
                    date: {
                        type: "string",
                        description:
                            "Booking date in YYYY-MM-DD format, interpreted in Asia/Kolkata.",
                    },
                    participants: {
                        type: "integer",
                        minimum: 1,
                        description:
                            "Total number of people attending.",
                    },
                },
                required: [
                    "date",
                    "participants",
                ],
            },
        },
    },

    {
        type: "function" as const,
        function: {
            name: "get_active_booking_proposal",
            description:
                "Retrieve the current customer's active booking proposal when they want to approve, review, or receive confirmation instructions for it. " +
                "Understand their intent in any language. Do not create a replacement merely because the customer agrees to the existing proposal. " +
                "This read-only tool does not reserve seats, approve, decline, extend, or modify a proposal.",
            parameters: {
                type: "object",
                properties: {},
                required: [],
                additionalProperties: false,
            },
        },
    },

    // ==========================================
    // NEW: BOOKING PROPOSAL TOOL
    // ==========================================

    {
        type: "function" as const,
        function: {
            name: "create_booking_proposal",
            description:
                "Create a temporary booking quotation when the customer explicitly wants to proceed with a booking and has provided the date, start time, selected workshops and participant counts. " +
                "Use verified workshop IDs from the catalogue. " +
                "Do not use for general enquiries or recommendations. " +
                "This tool does not reserve seats, confirm bookings or process payments. " +
                "A new proposal replaces any previous pending proposal for the customer. " +
                "If an active proposal exists and the customer merely approves or reviews it, use get_active_booking_proposal instead. Only replace it when the customer requests changed booking details or explicitly requests a new quote.",
            parameters: {
                type: "object",
                properties: {
                    booking_date: {
                        type: "string",
                        description:
                            "Customer-selected booking date in YYYY-MM-DD format, Asia/Kolkata timezone.",
                    },
                    start_time: {
                        type: "string",
                        description:
                            "Customer-selected slot start time in 24-hour HH:MM format.",
                    },
                    items: {
                        type: "array",
                        minItems: 1,
                        maxItems: 50,
                        description:
                            "Selected workshops and participant counts. Each participant is counted towards studio capacity.",
                        items: {
                            type: "object",
                            properties: {
                                workshop_id: {
                                    type: "integer",
                                    minimum: 1,
                                    description:
                                        "Verified workshop ID from the catalogue.",
                                },
                                participants: {
                                    type: "integer",
                                    minimum: 1,
                                    maximum: 10000,
                                },
                            },
                            required: [
                                "workshop_id",
                                "participants",
                            ],
                            additionalProperties: false,
                        },
                    },
                    notes: {
                        type: "string",
                        maxLength: 1000,
                        description:
                            "Optional special requirements explicitly provided by the customer.",
                    },
                },
                required: [
                    "booking_date",
                    "start_time",
                    "items",
                ],
                additionalProperties: false,
            },
        },
    },
];

function validParticipants(
    value: unknown
): value is number {
    return (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value > 0 &&
        value <= 10000
    );
}

export async function executeTool(
    db: D1Database,
    name: string,
    args: Record<string, unknown>,
    context?: ToolContext
) {
    switch (name) {

        // ==========================================
        // STUDIO INFORMATION
        // ==========================================

        case "get_studio_info": {

            const studio = await getStudioInfo(db);

            return {
                success: true,
                studio,
            };
        }

        // ==========================================
        // WORKSHOP CATALOGUE
        // ==========================================

        case "get_workshops": {

            const workshops = await getWorkshops(db);

            return {
                success: true,
                currency: "INR",
                pricing_unit: "per_person",
                workshops,
            };
        }

        // ==========================================
        // BUDGET RECOMMENDATIONS
        // ==========================================

        case "get_eligible_workshops": {

            const participants = args.participants;
            const budget = args.budget;
            const budgetType = args.budget_type;

            if (!validParticipants(participants)) {
                return {
                    success: false,
                    error: "Invalid participant count",
                };
            }

            if (
                typeof budget !== "number" ||
                !Number.isFinite(budget) ||
                budget < 0
            ) {
                return {
                    success: false,
                    error: "Invalid budget",
                };
            }

            if (
                budgetType !== "total" &&
                budgetType !== "per_person"
            ) {
                return {
                    success: false,
                    error: "Invalid budget type",
                };
            }

            const budgetPaise =
                Math.round(budget * 100);

            const totalBudgetPaise =
                budgetType === "per_person"
                    ? budgetPaise * participants
                    : budgetPaise;

            if (
                !Number.isSafeInteger(budgetPaise) ||
                !Number.isSafeInteger(totalBudgetPaise)
            ) {
                return {
                    success: false,
                    error: "Budget exceeds supported range",
                };
            }

            const workshops = await getWorkshops(db);

            const eligible = workshops
                .filter(
                    workshop =>
                        workshop.pricePaise * participants
                        <= totalBudgetPaise
                )
                .map(workshop => ({
                    id: workshop.id,
                    name: workshop.name,
                    description: workshop.description,
                    tags: workshop.tags,
                    durationMinutes:
                        workshop.durationMinutes,
                    pricePerPerson: workshop.price,
                    participants,
                    totalPrice:
                        (workshop.pricePaise * participants)
                        / 100,
                }));

            return {
                success: true,
                currency: "INR",
                participants,
                budgetType,
                totalBudget: totalBudgetPaise / 100,
                count: eligible.length,
                workshops: eligible,
            };
        }

        // ==========================================
        // PRICE CALCULATION
        // ==========================================

        case "calculate_price": {

            const participants = args.participants;
            const workshopId = args.workshop_id;

            if (!validParticipants(participants)) {
                return {
                    success: false,
                    error: "Invalid participant count",
                };
            }

            if (
                typeof workshopId !== "number" ||
                !Number.isSafeInteger(workshopId)
            ) {
                return {
                    success: false,
                    error: "Invalid workshop ID",
                };
            }

            const workshops = await getWorkshops(db);

            const workshop = workshops.find(
                item => item.id === workshopId
            );

            if (!workshop) {
                return {
                    success: false,
                    error: "Workshop not found or inactive",
                };
            }

            return {
                success: true,
                currency: "INR",
                workshop: workshop.name,
                participants,
                pricePerPerson: workshop.price,
                totalPrice:
                    (workshop.pricePaise * participants)
                    / 100,
            };
        }

        // ==========================================
        // AVAILABILITY CHECK
        // ==========================================

        case "check_availability": {

            const date = args.date;
            const participants = args.participants;

            if (typeof date !== "string") {
                return {
                    success: false,
                    error: "Invalid booking date",
                };
            }

            if (!validParticipants(participants)) {
                return {
                    success: false,
                    error: "Invalid participant count",
                };
            }

            return await checkAvailability(
                db,
                date,
                participants
            );
        }

        // ==========================================
        // BOOKING PROPOSAL CREATION
        // ==========================================

        case "get_active_booking_proposal": {
            if (!context?.customerId || !context.conversationId) {
                return {
                    success: false,
                    error: "MISSING_CUSTOMER_CONTEXT",
                };
            }

            if (Object.keys(args).length !== 0) {
                return {
                    success: false,
                    error: "INVALID_ARGUMENTS",
                };
            }

            const result = await getActiveBookingIntent(
                db,
                context.customerId,
                context.conversationId
            );

            if (!result.success) {
                return result;
            }

            return {
                success: true,
                proposal: result.intent,
                requiresCustomerApproval: true,
                seatsReserved: false,
                paymentCompleted: false,
                message:
                    "Existing active proposal retrieved. No booking state was changed.",
            };
        }

        case "create_booking_proposal": {

            // Customer identity must come from the
            // trusted backend conversation handler.

            if (
                !context ||
                !context.customerId ||
                !context.conversationId
            ) {
                return {
                    success: false,
                    error: "MISSING_CUSTOMER_CONTEXT",
                    message:
                        "Booking proposals are unavailable in this conversation.",
                };
            }

            const allowedKeys = new Set([
                "booking_date",
                "start_time",
                "items",
                "notes",
            ]);

            if (
                Object.keys(args).some(
                    key => !allowedKeys.has(key)
                )
            ) {
                return {
                    success: false,
                    error: "INVALID_ARGUMENTS",
                    message:
                        "Unexpected booking proposal arguments.",
                };
            }

            const bookingDate = args.booking_date;
            const startTime = args.start_time;
            const rawItems = args.items;
            const notes = args.notes;

            // Validate booking date.

            if (
                typeof bookingDate !== "string" ||
                !/^\d{4}-\d{2}-\d{2}$/.test(
                    bookingDate
                )
            ) {
                return {
                    success: false,
                    error: "INVALID_BOOKING_DATE",
                    message:
                        "Provide a booking date in YYYY-MM-DD format.",
                };
            }

            // Validate slot start time.

            if (
                typeof startTime !== "string" ||
                !/^([01]\d|2[0-3]):[0-5]\d$/.test(
                    startTime
                )
            ) {
                return {
                    success: false,
                    error: "INVALID_START_TIME",
                    message:
                        "Provide a valid start time in HH:MM format.",
                };
            }

            // Validate workshop selections.

            if (
                !Array.isArray(rawItems) ||
                rawItems.length === 0 ||
                rawItems.length > 50
            ) {
                return {
                    success: false,
                    error: "INVALID_WORKSHOP_SELECTION",
                    message:
                        "Select at least one valid workshop.",
                };
            }

            // Validate optional notes.

            if (
                notes !== undefined &&
                (
                    typeof notes !== "string" ||
                    notes.length > 1000
                )
            ) {
                return {
                    success: false,
                    error: "INVALID_NOTES",
                    message:
                        "Booking notes are invalid.",
                };
            }

            const items: BookingItemInput[] = [];

            for (const rawItem of rawItems) {

                if (
                    !rawItem ||
                    typeof rawItem !== "object" ||
                    Array.isArray(rawItem)
                ) {
                    return {
                        success: false,
                        error: "INVALID_WORKSHOP_ITEM",
                    };
                }

                const item = rawItem as
                    Record<string, unknown>;

                if (
                    Object.keys(item).some(
                        key =>
                            key !== "workshop_id" &&
                            key !== "participants"
                    )
                ) {
                    return {
                        success: false,
                        error: "INVALID_ITEM_ARGUMENTS",
                    };
                }

                const workshopId = item.workshop_id;
                const participants = item.participants;

                if (
                    typeof workshopId !== "number" ||
                    !Number.isSafeInteger(workshopId) ||
                    workshopId <= 0
                ) {
                    return {
                        success: false,
                        error: "INVALID_WORKSHOP_ID",
                        message:
                            "Use a valid workshop ID from the catalogue.",
                    };
                }

                if (!validParticipants(participants)) {
                    return {
                        success: false,
                        error: "INVALID_PARTICIPANTS",
                        message:
                            "Provide a valid participant count.",
                    };
                }

                items.push({
                    workshopId,
                    participants,
                });
            }

            // The booking engine calculates authoritative
            // prices and validates availability.
            //
            // The model cannot supply prices, booking status,
            // customer IDs or confirmation codes.

            const result = await createBookingIntent(
                db,
                {
                    customerId: context.customerId,
                    conversationId:
                        context.conversationId,
                    bookingDate,
                    startTime,
                    items,
                    notes:
                        typeof notes === "string"
                            ? notes.trim() || undefined
                            : undefined,
                }
            );

            if (!result.success) {
                return result;
            }

            return {
                success: true,
                proposal: result.intent,
                requiresCustomerApproval: true,
                seatsReserved: false,
                paymentCompleted: false,
                message:
                    "Booking proposal created successfully. " +
                    "The customer must explicitly approve this proposal before seats can be reserved.",
            };
        }

        // ==========================================
        // UNKNOWN TOOL
        // ==========================================

        default:

            return {
                success: false,
                error: "Unknown tool",
            };
    }
}
