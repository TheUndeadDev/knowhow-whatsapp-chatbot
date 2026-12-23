import { workshops } from "./catalogue";

export type RecommendationCriteria = {
    participants?: number;
    budget?: number;
    budgetType?: "total" | "per_person";
    occasion?: string;
    interests?: string[];
    limit?: number;
};

const occasionTags: Record<string, string[]> = {
    date: ["couples", "romantic", "cute", "relaxing"],
    romantic: ["couples", "romantic", "cute", "relaxing"],
    romantic_date: ["couples", "romantic", "cute", "relaxing"],
    date_night: ["couples", "romantic", "cute", "relaxing"],
    couple: ["couples", "romantic", "cute", "relaxing"],
    couples: ["couples", "romantic", "cute", "relaxing"],
    anniversary: ["couples", "romantic", "keepsake"],
    birthday: ["creative", "cute", "customization"],
    family: ["kids", "creative", "painting"],
    kids: ["kids", "cute", "painting"],
    corporate: ["creative", "painting", "customization"],
    team_building: ["creative", "painting", "customization"],
    friends: ["creative", "trendy", "fashion"],
    solo: ["relaxing", "personal", "creative"],
    casual: ["creative", "relaxing", "painting"],
};

export function recommendWorkshops(
    criteria: RecommendationCriteria = {}
) {
    const participants = criteria.participants ?? 1;
    const budget = criteria.budget;
    const budgetType = criteria.budgetType ?? "total";
    const limit = criteria.limit ?? workshops.length;

    // Validate recommendation criteria
    if (
        !Number.isSafeInteger(participants) ||
        participants <= 0
    ) {
        throw new Error("Invalid participant count");
    }

    if (
        budget !== undefined &&
        (!Number.isFinite(budget) || budget <= 0)
    ) {
        throw new Error("Invalid budget");
    }

    if (!Number.isSafeInteger(limit) || limit <= 0) {
        throw new Error("Invalid recommendation limit");
    }

    // Convert budget to total group budget
    const totalBudget =
        budget === undefined
            ? undefined
            : budgetType === "per_person"
                ? budget * participants
                : budget;

    // Normalize occasion
    const occasion = criteria.occasion
        ?.trim()
        .toLowerCase()
        .replace(/[\s-]+/g, "_") ?? "";

    // Identify relevant workshop tags
    const preferredTags = new Set([
        ...(occasionTags[occasion] ?? []),
        ...(criteria.interests ?? []).map(
            interest => interest.trim().toLowerCase()
        ),
    ]);

    // Filter, calculate and rank workshops
    const recommendations = workshops
        .map(workshop => {
            const totalPrice =
                workshop.price * participants;

            const matchedTags = workshop.tags.filter(
                tag => preferredTags.has(tag.toLowerCase())
            );

            return {
                id: workshop.id,
                name: workshop.name,
                pricePerPerson: workshop.price,
                participants,
                totalPrice,
                tags: workshop.tags,
                matchedTags,
                relevanceScore: matchedTags.length,
                remainingBudget:
                    totalBudget === undefined
                        ? null
                        : totalBudget - totalPrice,
            };
        })

        // Strict budget enforcement
        .filter(workshop =>
            totalBudget === undefined ||
            workshop.totalPrice <= totalBudget
        )

        // Rank relevant workshops first
        .sort((a, b) =>
            b.relevanceScore - a.relevanceScore ||
            a.totalPrice - b.totalPrice
        )

        .slice(0, limit);

    return {
        participants,
        budget: budget ?? null,
        budgetType,
        totalBudget: totalBudget ?? null,
        occasion: occasion || null,
        total: recommendations.length,
        recommendations,
    };
}