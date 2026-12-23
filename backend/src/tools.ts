
import { getWorkshops, getStudioInfo } from "./catalogue";
import { checkAvailability } from "./availability";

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
    args: Record<string, unknown>
) {
    switch (name) {

        case "get_studio_info": {
            const studio = await getStudioInfo(db);

            return {
                success: true,
                studio,
            };
        }

        case "get_workshops": {
            const workshops = await getWorkshops(db);

            return {
                success: true,
                currency: "INR",
                pricing_unit: "per_person",
                workshops,
            };
        }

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

        default:
            return {
                success: false,
                error: "Unknown tool",
            };
    }
}
