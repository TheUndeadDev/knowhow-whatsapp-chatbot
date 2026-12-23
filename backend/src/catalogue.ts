
export type Workshop = {
    id: number;
    name: string;
    description: string | null;
    price: number;
    pricePaise: number;
    durationMinutes: number;
    tags: string[];
};

type WorkshopRow = {
    id: number;
    name: string;
    description: string | null;
    price_paise: number;
    duration_minutes: number;
    tags: string;
};

export async function getWorkshops(
    db: D1Database
): Promise<Workshop[]> {
    const result = await db.prepare(`
        SELECT
            id,
            name,
            description,
            price_paise,
            duration_minutes,
            tags
        FROM workshops
        WHERE is_active = 1
        ORDER BY id
    `).all<WorkshopRow>();

    return result.results.map(row => ({
        id: row.id,
        name: row.name,
        description: row.description,
        price: row.price_paise / 100,
        pricePaise: row.price_paise,
        durationMinutes: row.duration_minutes,
        tags: JSON.parse(row.tags) as string[],
    }));
}

export async function getStudioInfo(
    db: D1Database
) {
    const result = await db.prepare(`
        SELECT key, value
        FROM studio_settings
        WHERE key IN (
            'opening_time',
            'closing_time',
            'timezone',
            'operating_days'
        )
    `).all<{
        key: string;
        value: string;
    }>();

    const settings = Object.fromEntries(
        result.results.map(row => [
            row.key,
            row.value,
        ])
    );

    return {
        name: "Know How Art Studio",
        location: "Jayanagar, Bengaluru",
        openingTime: settings.opening_time,
        closingTime: settings.closing_time,
        timezone: settings.timezone,
        operatingDays: JSON.parse(
            settings.operating_days
        ),
        currency: "INR",
    };
}
