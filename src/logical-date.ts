/**
 * Logical-date rule. America/Toronto, day runs 6am→6am, so a meal
 * logged before 6am belongs to the previous date.
 *
 * Conversion goes through the IANA timezone (DST-aware), never a fixed offset: Toronto's
 * DST switch is at 2am, inside the midnight–6am window, so offset math misfiles twice a year.
 */

export const TIMEZONE = "America/Toronto";
const DAY_START_HOUR = 6;
const NIGHT_ANCHOR_HOUR = 18;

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
 * Wake date of the night an instant belongs to — the key into `sleep` and `sleep_diary`, which
 * are keyed by the morning a night ended.
 *
 * Anchored at 18:00 Toronto, the same anchor `bedtime_offset_min` uses on the Garmin side: from
 * 6pm you are inside the night that ends tomorrow, and every earlier hour still belongs to the
 * night that ended this morning.
 *
 * One rule serves both callers. Applied to `now` it names the night a diary written now is
 * about; applied to one of that night's own timestamps it names the night the timestamp falls
 * in, so a write carrying an instant needs no inference from the clock at all.
 *
 * The hours before 6am read two ways and both give today. "Still awake at 3am" will end its
 * sleep today; "woke early at 5am" already did.
 */
export function diaryNight(instant: Date = new Date()): string {
	const wall = toTorontoWallClock(instant);
	const today = formatCalendarDate(wall.year, wall.month, wall.day);
	return wall.hour >= NIGHT_ANCHOR_HOUR ? nextCalendarDate(today) : today;
}

export interface TorontoClock {
	/** Calendar date in Toronto — the wall date, NOT the 6am logical date. */
	date: string;
	/** Hour, 0–23. */
	hour: number;
	/** Day of week, 0 = Sunday. */
	weekday: number;
}

/**
 * What time it is in Toronto. Scheduling reads this rather than a UTC cron expression, because a
 * fixed expression names a different local hour either side of a DST switch.
 */
export function torontoClock(instant: Date = new Date()): TorontoClock {
	const wall = toTorontoWallClock(instant);
	return {
		date: formatCalendarDate(wall.year, wall.month, wall.day),
		hour: wall.hour,
		// Calendar math only, no timezone: the date is already Toronto's.
		weekday: new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay(),
	};
}

/**
 * HHMMSS in Toronto wall-clock time — the real logging time, NOT shifted by the 6am rule.
 * A 12:30am log keeps "003000" even though its logical date is the previous day.
 */
export function logicalTimeStamp(instant: Date = new Date()): string {
	const wall = toTorontoWallClock(instant);
	return `${pad2(wall.hour)}${pad2(wall.minute)}${pad2(wall.second)}`;
}
