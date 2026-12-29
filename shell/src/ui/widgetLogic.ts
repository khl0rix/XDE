/**
 * Pure Notification Center widget logic (no GI imports, unit-testable).
 *
 * macOS widget geometry the cards follow (Notification Center column is
 * 356px wide here): medium card spans both columns, small cards sit in a
 * 2-column grid with 10px gutters, 22px corner radius, 14px padding.
 */
export const WIDGET_GUTTER = 10;
export const WIDGET_RADIUS = 22;
export const WIDGET_MEDIUM_HEIGHT = 136;
export const WIDGET_SMALL_HEIGHT = 106;

/** Monday-first weekday initials, matching the existing week strip. */
export const WEEKDAY_LETTERS: readonly string[] = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

export interface MonthCell {
    readonly day: number;
    readonly inMonth: boolean;
    readonly isToday: boolean;
}

function daysInMonth(year: number, month: number): number {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Monday-first weekday (0 = Monday) of a Gregorian date, timezone-free. */
export function weekdayMon0(year: number, month: number, day: number): number {
    const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay(); // 0 = Sunday
    return (dow + 6) % 7;
}

/**
 * 6×7 mini-calendar grid for `year`/`month` (month 1–12), Monday-first,
 * padded with the neighbouring months' days like the macOS Calendar widget.
 */
export function monthGrid(
    year: number,
    month: number,
    today: { year: number; month: number; day: number },
): MonthCell[] {
    const lead = weekdayMon0(year, month, 1);
    const prevMonth = month === 1 ? 12 : month - 1;
    const prevYear = month === 1 ? year - 1 : year;
    const prevDays = daysInMonth(prevYear, prevMonth);
    const thisDays = daysInMonth(year, month);
    const cells: MonthCell[] = [];
    for (let i = 0; i < 42; i++) {
        const offset = i - lead; // 0-based day-of-month index
        if (offset < 0) {
            cells.push({ day: prevDays + offset + 1, inMonth: false, isToday: false });
        } else if (offset < thisDays) {
            const day = offset + 1;
            cells.push({
                day,
                inMonth: true,
                isToday: today.year === year && today.month === month && today.day === day,
            });
        } else {
            cells.push({ day: offset - thisDays + 1, inMonth: false, isToday: false });
        }
    }
    return cells;
}

/** macOS clock text: no leading zero on the hour, 12h drops AM/PM in widgets. */
export function clockText(hour: number, minute: number, use24h: boolean): string {
    const m = String(Math.max(0, Math.min(59, minute))).padStart(2, '0');
    if (use24h)
        return `${hour}:${m}`;
    const h12 = hour % 12 === 0 ? 12 : hour % 12;
    return `${h12}:${m}`;
}

export function dateLine(weekdayName: string, monthName: string, day: number): string {
    return `${weekdayName}, ${monthName} ${day}`;
}

export interface BatteryWidgetInput {
    readonly pct: number;
    readonly charging: boolean;
    readonly fullyCharged: boolean;
    /** Seconds to full (charging) or to empty (discharging); 0 = unknown. */
    readonly seconds: number;
    readonly present: boolean;
    readonly profileLabel: string;
    readonly uptimeSeconds: number;
}

export function durationText(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0)
        return '';
    const totalMinutes = Math.round(seconds / 60);
    if (totalMinutes < 60)
        return `${Math.max(1, totalMinutes)}m`;
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function uptimeText(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0)
        return '—';
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    if (days > 0)
        return `${days}d ${hours}h`;
    const minutes = Math.floor((seconds % 3600) / 60);
    if (hours > 0)
        return `${hours}h ${minutes}m`;
    return `${Math.max(1, minutes)}m`;
}

/** Big value + sub-line for the Battery/System widget. */
export function batteryWidgetText(input: BatteryWidgetInput): { big: string; sub: string } {
    if (!input.present) {
        return {
            big: uptimeText(input.uptimeSeconds),
            sub: `Uptime · AC Power · ${input.profileLabel}`,
        };
    }
    const pct = Math.max(0, Math.min(100, Math.round(input.pct)));
    const dur = durationText(input.seconds);
    let state: string;
    if (input.charging)
        state = dur ? `Charging · ${dur} to full` : 'Charging';
    else if (input.fullyCharged)
        state = 'Fully Charged';
    else
        state = dur ? `${dur} remaining` : 'On Battery';
    return { big: `${pct}%`, sub: `${state} · ${input.profileLabel}` };
}

export interface WeatherWidgetInput {
    readonly locationName: string;
    /** Current temperature in °C, null when the provider has no reading yet. */
    readonly tempC: number | null;
    readonly condition: string;
    readonly highC: number | null;
    readonly lowC: number | null;
}

/** Big value + sub-line + location for the Weather widget (placeholder-safe). */
export function weatherWidgetText(
    input: WeatherWidgetInput | null,
): { big: string; sub: string; location: string } {
    if (!input || input.tempC === null || !Number.isFinite(input.tempC)) {
        return {
            big: '--°',
            sub: 'Weather unavailable',
            location: input?.locationName || 'Set a location in Weather',
        };
    }
    const parts: string[] = [];
    if (input.condition)
        parts.push(input.condition);
    if (input.highC !== null && input.lowC !== null &&
        Number.isFinite(input.highC) && Number.isFinite(input.lowC))
        parts.push(`H:${Math.round(input.highC)}°  L:${Math.round(input.lowC)}°`);
    return {
        big: `${Math.round(input.tempC)}°`,
        sub: parts.join(' · ') || '—',
        location: input.locationName || 'Current Location',
    };
}
