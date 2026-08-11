/**
 * Logical-date rule. America/Toronto, day runs 6am→6am, so a meal
 * logged before 6am belongs to the previous date.
 *
 * Conversion goes through the IANA timezone (DST-aware), never a fixed offset: Toronto's
 * DST switch is at 2am, inside the midnight–6am window, so offset math misfiles twice a year.
 */

export const TIMEZONE = "America/Toronto";
const DAY_START_HOUR = 6;

interface WallClock {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
}

function toTorontoWallClock(instant: Date): WallClock {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: TIMEZONE,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hour12: false,
	}).formatToParts(instant);

	const get = (type: Intl.DateTimeFormatPartTypes): number => {
		const value = parts.find((p) => p.type === type)?.value;
		if (value === undefined) {
			throw new Error(`Missing "${type}" when formatting instant for ${TIMEZONE}`);
		}
		return Number(value);
	};

	const rawHour = get("hour"); // Intl can emit "24" at midnight under hour12:false
	return {
		year: get("year"),
		month: get("month"),
		day: get("day"),
		hour: rawHour === 24 ? 0 : rawHour,
		minute: get("minute"),
		second: get("second"),
	};
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

function formatCalendarDate(year: number, month: number, day: number): string {
	return `${year}-${pad2(month)}-${pad2(day)}`;
}

// UTC math is used only for calendar rollover (month/year/leap-year); no timezone involved.
function previousCalendarDate(year: number, month: number, day: number): string {
	const d = new Date(Date.UTC(year, month - 1, day));
	d.setUTCDate(d.getUTCDate() - 1);
	return formatCalendarDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

function nextCalendarDate(date: string): string {
	const [year, month, day] = date.split("-").map(Number);
	const d = new Date(Date.UTC(year, month - 1, day));
	d.setUTCDate(d.getUTCDate() + 1);
	return formatCalendarDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/** Logical date (YYYY-MM-DD) for an instant, applying the 6am rule. Defaults to now. */
export function logicalDate(instant: Date = new Date()): string {
	const wall = toTorontoWallClock(instant);
	if (wall.hour < DAY_START_HOUR) {
		return previousCalendarDate(wall.year, wall.month, wall.day);
	}
	return formatCalendarDate(wall.year, wall.month, wall.day);
}

/**
 * Wake date of the night a dose taken now precedes — the key into `sleep`, which is keyed by
 * wake date, not the 6am rule. The two disagree by a day at every realistic dose time: the 6am
 * rule already pulls a post-midnight instant back, so both an 11pm and a 1am dose share a
 * logical date, and the night they precede is the day after it.
 */
export function melatoninNight(instant: Date = new Date()): string {
	return nextCalendarDate(logicalDate(instant));
}

/**
 * Wake date of the night that most recently ended — the default night a sleep diary describes.
 *
 * This returns `logicalDate()` and that is deliberate, not the 6am rule leaking into wake-dated
 * data. The two coincide: the 6am day you are currently in began at the wake date of the night
 * before it. At 9am, 11pm and 2am alike, `logicalDate()` names the night that just finished.
 *
 * The exception is waking BEFORE 6am, where "still awake from yesterday" and "woke early" want
 * different answers and nothing in the clock distinguishes them. Recorded sleep onset runs
 * 02:00–05:00, so that window is almost always the former. Pass an explicit date when logging
 * straight after an early wake.
 */
export function lastCompletedNight(instant: Date = new Date()): string {
	return logicalDate(instant);
}

/**
 * HHMMSS in Toronto wall-clock time — the real logging time, NOT shifted by the 6am rule.
 * A 12:30am log keeps "003000" even though its logical date is the previous day.
 */
export function logicalTimeStamp(instant: Date = new Date()): string {
	const wall = toTorontoWallClock(instant);
	return `${pad2(wall.hour)}${pad2(wall.minute)}${pad2(wall.second)}`;
}
