
import { workshops, studio } from "./catalogue";

export const tools = [
    {
        type: "function" as const,
        function: {
            name: "get_studio_info",
            description:
                "Get verified studio location and opening hours.",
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
                "Retrieve the complete workshop catalogue, including prices and activity tags.",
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
                "Find all workshops within the customer's total group budget.",
            parameters: {
                type: "object",
                properties: {
                    participants: {
                        type: "integer",
                        minimum: 1,
                    },
                    total_budget: {
                        type: "number",
                        minimum: 0,
                    },
                },
                required: [
                    "participants",
                    "total_budget",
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

export function executeTool(
    name: string,
    args: Record<string, unknown>
) {
    switch (name) {
        case "get_studio_info":
            return {
                success: true,
                studio,
            };

        case "get_workshops":
            return {
                success: true,
                currency: "INR",
                pricing_unit: "per_person",
                workshops,
            };

        case "get_eligible_workshops": {
            const participants = args.participants;
            const budget = args.total_budget;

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
                    error: "Invalid total budget",
                };
            }

            const eligible = workshops
                .map(workshop => ({
                    ...workshop,
                    pricePerPerson: workshop.price,
                    participants,
                    totalPrice:
                        workshop.price * participants,
                }))
                .filter(
                    workshop =>
                        workshop.totalPrice <= budget
                );

            return {
                success: true,
                currency: "INR",
                participants,
                totalBudget: budget,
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

            const workshop = workshops.find(
                w => w.id === workshopId
            );

            if (!workshop) {
                return {
                    success: false,
                    error: "Workshop not found",
                };
            }

            return {
                success: true,
                currency: "INR",
                workshop: workshop.name,
                participants,
                pricePerPerson: workshop.price,
                totalPrice:
                    workshop.price * participants,
            };
        }

        default:
            return {
                success: false,
                error: "Unknown tool",
            };
    }
}
