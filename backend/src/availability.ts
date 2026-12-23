
type StudioSettings = {
    openingTime: string;
    closingTime: string;
    timezone: string;
    operatingDays: number[];
    slotDuration: number;
    slotInterval: number;
    capacity: number;
    advanceBookingDays: number;
    minimumNotice: number;
    reservationExpiry: number;
    paymentRequired: boolean;
};

type ExistingBooking = {
    start_time: string;
    end_time: string;
    total_participants: number;
};

export type AvailableSlot = {
    startTime: string;
    endTime: string;
    capacity: number;
    bookedSeats: number;
    availableSeats: number;
    available: boolean;
};

export async function getStudioSettings(
    db: D1Database
): Promise<StudioSettings> {
    const result = await db.prepare(`
        SELECT key, value
        FROM studio_settings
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

    const config: StudioSettings = {
        openingTime: settings.opening_time,
        closingTime: settings.closing_time,
        timezone: settings.timezone,
        operatingDays: JSON.parse(
            settings.operating_days
        ),
        slotDuration: Number(
            settings.slot_duration_minutes
        ),
        slotInterval: Number(
            settings.slot_interval_minutes
        ),
        capacity: Number(
            settings.studio_capacity
        ),
        advanceBookingDays: Number(
            settings.advance_booking_days
        ),
        minimumNotice: Number(
            settings.minimum_notice_minutes
        ),
        reservationExpiry: Number(
            settings.reservation_expiry_minutes
        ),
        paymentRequired:
            settings.payment_required === "true",
    };

    const positiveIntegers = [
        config.slotDuration,
        config.slotInterval,
        config.capacity,
        config.reservationExpiry,
    ];

    if (
        positiveIntegers.some(
            value =>
                !Number.isSafeInteger(value) ||
                value <= 0
        ) ||
        !Number.isSafeInteger(
            config.advanceBookingDays
        ) ||
        config.advanceBookingDays < 0 ||
        !Number.isSafeInteger(
            config.minimumNotice
        ) ||
        config.minimumNotice < 0 ||
        !Array.isArray(config.operatingDays) ||
        config.operatingDays.some(
            day =>
                !Number.isInteger(day) ||
                day < 1 ||
                day > 7
        ) ||
        config.timezone !== "Asia/Kolkata" ||
        !["true", "false"].includes(
            settings.payment_required
        ) ||
        timeToMinutes(config.closingTime) <=
            timeToMinutes(config.openingTime)
    ) {
        throw new Error("Invalid studio settings");
    }

    return config;
}

function timeToMinutes(time: string): number {
    if (
        typeof time !== "string" ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)
    ) {
        throw new Error("Invalid time format");
    }

    const [hours, minutes] =
        time.split(":").map(Number);

    return hours * 60 + minutes;
}

function minutesToTime(minutes: number): string {
    const hours = Math.floor(minutes / 60);
    const remaining = minutes % 60;

    return (
        String(hours).padStart(2, "0") +
        ":" +
        String(remaining).padStart(2, "0")
    );
}

export function getStudioDate(
    now: Date = new Date()
): string {
    // India uses UTC+05:30 throughout the year.
    const local = new Date(
        now.getTime() + 330 * 60 * 1000
    );

    return local.toISOString().slice(0, 10);
}

function addDays(
    date: string,
    days: number
): string {
    const value = new Date(
        `${date}T00:00:00Z`
    );

    value.setUTCDate(
        value.getUTCDate() + days
    );

    return value.toISOString().slice(0, 10);
}

function validDate(date: string): boolean {
    if (
        typeof date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date)
    ) {
        return false;
    }

    const parsed = new Date(
        `${date}T00:00:00Z`
    );

    return (
        !Number.isNaN(parsed.getTime()) &&
        parsed.toISOString().slice(0, 10) === date
    );
}

function getDayOfWeek(date: string): number {
    const day = new Date(
        `${date}T00:00:00Z`
    ).getUTCDay();

    return day === 0 ? 7 : day;
}

function slotTimestamp(
    date: string,
    time: string
): number {
    return new Date(
        `${date}T${time}:00+05:30`
    ).getTime();
}

function peakOccupiedSeats(
    bookings: ExistingBooking[],
    slotStart: number,
    slotEnd: number
): number {
    const events: {
        minute: number;
        change: number;
    }[] = [];

    for (const booking of bookings) {
        const start = Math.max(
            slotStart,
            timeToMinutes(booking.start_time)
        );

        const end = Math.min(
            slotEnd,
            timeToMinutes(booking.end_time)
        );

        if (start < end) {
            events.push({
                minute: start,
                change: booking.total_participants,
            });

            events.push({
                minute: end,
                change: -booking.total_participants,
            });
        }
    }

    // Departures are processed before arrivals
    // when both occur at the same time.
    events.sort(
        (a, b) =>
            a.minute - b.minute ||
            a.change - b.change
    );

    let occupied = 0;
    let peak = 0;

    for (const event of events) {
        occupied += event.change;
        peak = Math.max(peak, occupied);
    }

    return peak;
}

export async function checkAvailability(
    db: D1Database,
    date: string,
    participants: number
) {
    if (!validDate(date)) {
        return {
            success: false,
            error: "Invalid date. Use YYYY-MM-DD.",
        };
    }

    if (
        !Number.isSafeInteger(participants) ||
        participants <= 0
    ) {
        return {
            success: false,
            error: "Invalid participant count",
        };
    }

    const settings = await getStudioSettings(db);

    const now = new Date();
    const today = getStudioDate(now);

    const latestDate = addDays(
        today,
        settings.advanceBookingDays
    );

    if (date < today) {
        return {
            success: false,
            error: "Cannot book a past date",
        };
    }

    if (date > latestDate) {
        return {
            success: false,
            error:
                "Date exceeds the advance booking window",
            latestBookingDate: latestDate,
        };
    }

    if (participants > settings.capacity) {
        return {
            success: false,
            error:
                "Group exceeds the studio capacity",
            maximumParticipants: settings.capacity,
        };
    }

    const day = getDayOfWeek(date);

    if (!settings.operatingDays.includes(day)) {
        return {
            success: true,
            date,
            participants,
            available: false,
            reason: "Studio is closed on this day",
            slots: [],
        };
    }

    const bookings = await db.prepare(`
        SELECT
            start_time,
            end_time,
            total_participants
        FROM bookings
        WHERE booking_date = ?
        AND (
            status = 'confirmed'
            OR (
                status = 'pending_payment'
                AND datetime(expires_at) >
                    CURRENT_TIMESTAMP
            )
        )
    `).bind(date).all<ExistingBooking>();

    const opening = timeToMinutes(
        settings.openingTime
    );

    const closing = timeToMinutes(
        settings.closingTime
    );

    const earliestAllowed =
        now.getTime() +
        settings.minimumNotice * 60 * 1000;

    const slots: AvailableSlot[] = [];

    for (
        let start = opening;
        start + settings.slotDuration <= closing;
        start += settings.slotInterval
    ) {
        const end =
            start + settings.slotDuration;

        const startTime = minutesToTime(start);
        const endTime = minutesToTime(end);

        if (
            slotTimestamp(date, startTime) <
            earliestAllowed
        ) {
            continue;
        }

        const bookedSeats = peakOccupiedSeats(
            bookings.results,
            start,
            end
        );

        const availableSeats = Math.max(
            0,
            settings.capacity - bookedSeats
        );

        slots.push({
            startTime,
            endTime,
            capacity: settings.capacity,
            bookedSeats,
            availableSeats,
            available:
                availableSeats >= participants,
        });
    }

    const availableSlots = slots.filter(
        slot => slot.available
    );

    return {
        success: true,
        date,
        timezone: settings.timezone,
        participants,
        studioCapacity: settings.capacity,
        slotDurationMinutes:
            settings.slotDuration,
        available: availableSlots.length > 0,
        totalSlots: slots.length,
        availableSlotCount:
            availableSlots.length,
        slots,
    };
}
