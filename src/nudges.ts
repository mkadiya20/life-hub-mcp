/**
 * Scheduled nudges into Discord.
 *
 * Every nudge asks for something Life Hub cannot capture on its own, and every nudge stays quiet
 * when the thing it would ask for is already recorded. That silence is the whole design: a
 * reminder that fires whether or not it is needed gets muted, and a muted channel takes the
 * logging with it.
 *
 * Nothing here is normative. The daily messages ask what happened; they never say what should
 * have. The weekly recap is where the user's own pattern is reflected back, described rather
 * than prescribed.
 */
import { diaryNight, logicalDate, type TorontoClock, torontoClock } from "@/logical-date";
import type { Row } from "@/rows";
import { readDiaries } from "@/sleep-diary";
import { postToDiscord } from "@/discord";

/** Toronto hours each daily nudge fires at, and the weekly slot. */
const DIARY_HOUR = 1;
const WAKE_HOUR = 13;
const NUTRITION_HOUR = 21;
const WEEKLY_HOUR = 12;
const SUNDAY = 0;

/** Minutes after 18:00 that `sleep.bedtime_offset_min` counts from. */
const BEDTIME_ANCHOR_HOUR = 18;

export interface Nudge {
	name: string;
	/** Whether this nudge belongs at the given Toronto reading. */
	due(clock: TorontoClock): boolean;
	/** What to say, or null when there is nothing worth saying. */
	message(db: D1Database, now: Date): Promise<string | null>;
}

async function firstRow(db: D1Database, sql: string, ...params: unknown[]): Promise<Row | null> {
	const { results } = await db
		.prepare(sql)
		.bind(...params)
		.all<Row>();
	return results[0] ?? null;
}

/**
 * Ask for tonight's diary, before the night has happened.
 *
 * Fires at 01:00 rather than a conventional bedtime because measured onset runs 00:27–06:43. The
 * night it names is the one now in progress — `diaryNight` anchors at 18:00, so every hour from
 * the evening through the small hours resolves to the same night.
 */
const diaryPrompt: Nudge = {
	name: "diary-prompt",
	due: (clock) => clock.hour === DIARY_HOUR,

	async message(db, now) {
		const night = diaryNight(now);
		const stored = (await readDiaries(db, night, night)).get(night);
		if (stored !== undefined) return null;

		return (
			"**Tonight's sleep diary**\n" +
			"Did you attempt sleep, when did you get into bed, and what delayed it? " +
			"Any one of those is worth having — the rest can be filled in tomorrow."
		);
	},
};

/**
 * Ask how the night went, once it has.
 *
 * Fires at 13:00 because measured wake runs 08:46–14:54; an earlier slot would arrive before
 * waking on most days. Asks for the whole night when nothing was logged overnight, and only for
 * the missing end of it otherwise.
 */
const wakeFollowUp: Nudge = {
	name: "wake-follow-up",
	due: (clock) => clock.hour === WAKE_HOUR,

	async message(db, now) {
		const night = diaryNight(now);
		const stored = (await readDiaries(db, night, night)).get(night);
		if (stored?.final_wake_at !== undefined && stored?.out_of_bed_at !== undefined) return null;

		if (stored === undefined) {
			return (
				"**Last night**\n" +
				"Nothing logged for it yet. Did you attempt sleep, and roughly when did you get up?"
			);
		}
		return "**Last night**\nWhen did you finally wake, and when did you actually get out of bed?";
	},
};

/**
 * Ask whether the day's food was logged, against the 6am-Toronto logical date the meal tables
 * use — not the wake date the sleep tables use.
 */
const nutritionCheck: Nudge = {
	name: "nutrition-check",
	due: (clock) => clock.hour === NUTRITION_HOUR,

	async message(db, now) {
		const day = logicalDate(now);
		const logged = await firstRow(db, "SELECT 1 AS present FROM meals WHERE logical_date = ?", day);
		if (logged !== null) return null;

		return "**Nothing logged today**\nWhat did you eat? Even a rough account beats an empty day.";
	},
};

/** Days since a date, or null when there is none. */
function daysSince(date: unknown, today: string): number | null {
	if (typeof date !== "string") return null;
	const then = Date.parse(`${date}T00:00:00Z`);
	const now = Date.parse(`${today}T00:00:00Z`);
	if (Number.isNaN(then) || Number.isNaN(now)) return null;
	return Math.round((now - then) / 86_400_000);
}

/** `bedtime_offset_min` back to a wall-clock time. 561 counts from 18:00, so it reads 03:21. */
function offsetToClock(minutes: number): string {
	const total = Math.round(BEDTIME_ANCHOR_HOUR * 60 + minutes) % (24 * 60);
	const hour = Math.floor(total / 60);
	const minute = total % 60;
	return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** Seven days back from a calendar date, inclusive of neither end's surprises. */
function weekBefore(date: string): string {
	const [year, month, day] = date.split("-").map(Number);
	const d = new Date(Date.UTC(year, month - 1, day));
	d.setUTCDate(d.getUTCDate() - 6);
	return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/**
 * The week, described.
 *
 * Carries the weight and vitals reminder — both are worth a weekly rhythm rather than a daily one
 * — and reflects the week's sleep back without setting a target. A rolling target would ratify
 * whatever schedule it measured; a description does not pretend to.
 */
const weeklyCheckIn: Nudge = {
	name: "weekly-check-in",
	due: (clock) => clock.weekday === SUNDAY && clock.hour === WEEKLY_HOUR,

	async message(db, now) {
		const today = torontoClock(now).date;
		const from = weekBefore(today);

		const { results: nights } = await db
			.prepare(
				"SELECT logical_date, bedtime_offset_min FROM sleep " +
					"WHERE logical_date >= ? AND logical_date <= ? AND bedtime_offset_min IS NOT NULL " +
					"ORDER BY logical_date",
			)
			.bind(from, today)
			.all<Row>();

		const diaries = await readDiaries(db, from, today);
		const lastWeight = await firstRow(db, "SELECT MAX(logical_date) AS d FROM weight");
		const lastVitals = await firstRow(db, "SELECT MAX(logical_date) AS d FROM vitals");

		const lines = ["**This week**"];

		const offsets = nights
			.map((n) => Number(n.bedtime_offset_min))
			.filter((n) => Number.isFinite(n));
		if (offsets.length < 2) {
			lines.push(
				`Sleep: ${offsets.length} night${offsets.length === 1 ? "" : "s"} measured — too few to describe.`,
			);
		} else {
			const earliest = offsetToClock(Math.min(...offsets));
			const latest = offsetToClock(Math.max(...offsets));
			lines.push(
				`Sleep: ${offsets.length} nights measured, onset median ${offsetToClock(median(offsets))}, ` +
					`range ${earliest}–${latest}.`,
			);
		}

		lines.push(
			`Diary: ${diaries.size} of ${offsets.length || 7} night${diaries.size === 1 ? "" : "s"} written up.`,
		);

		const weightAge = daysSince(lastWeight?.d, today);
		const vitalsAge = daysSince(lastVitals?.d, today);
		lines.push(
			`Weight: ${weightAge === null ? "never logged" : `last logged ${weightAge} day${weightAge === 1 ? "" : "s"} ago`}.`,
		);
		lines.push(
			`Vitals: ${vitalsAge === null ? "never logged" : `last logged ${vitalsAge} day${vitalsAge === 1 ? "" : "s"} ago`}.`,
		);

		return lines.join("\n");
	},
};

export const NUDGES: readonly Nudge[] = [diaryPrompt, wakeFollowUp, nutritionCheck, weeklyCheckIn];

/**
 * Post whatever is due now. Returns the names of the nudges that actually said something, which
 * is what the tests assert on and what the scheduled handler logs.
 *
 * One nudge failing does not stop the others: they are independent, and a broken query in a
 * weekly recap should not silence a nightly prompt.
 */
export async function runDueNudges(env: Env, now: Date = new Date()): Promise<string[]> {
	const clock = torontoClock(now);
	const sent: string[] = [];

	for (const nudge of NUDGES) {
		if (!nudge.due(clock)) continue;
		try {
			const content = await nudge.message(env.DB, now);
			if (content === null) continue;
			if (await postToDiscord(env, content)) sent.push(nudge.name);
		} catch (error) {
			console.error(`Nudge ${nudge.name} failed`, error);
		}
	}
	return sent;
}
