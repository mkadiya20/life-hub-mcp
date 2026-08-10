/**
 * The `sleep` table: reads, and the manual melatonin columns. Deliberately outside the adapter
 * registry — sleep rows are keyed on `logical_date` with no ULID, carry no envelope, and are
 * written by the external Garmin sync, so none of the `Adapter<>` contract applies. Tool input
 * schemas live here rather than in index.ts, the way each adapter owns its own.
 */
import { z } from "zod";
import { melatoninNight } from "@/logical-date";
import { numOrNull, type Row, strOrNull } from "@/rows";
import { dateSchema, inputTextSchema } from "@/schema";

// The columns worth reading back. `garmin_calendar_date`, the `*_gmt` timestamps, `logged_at`
// and `source` are provenance rather than analysis inputs; `deep_pct`/`rem_pct`/`light_pct` are
// derivable from the stage seconds below.
const NUMERIC_COLUMNS = [
	"melatonin_mg",
	"total_sleep_s",
	"deep_s",
	"light_s",
	"rem_s",
	"awake_s",
	"awake_count",
	"unmeasurable_sleep_s",
	"bedtime_offset_min",
	"sleep_score",
	"sleep_need_baseline",
	"sleep_need_actual",
	"resting_hr",
	"avg_hr",
	"avg_overnight_hrv",
	"hrv_baseline",
	"hrv_weekly_avg",
	"avg_respiration",
	"avg_sleep_stress",
	"avg_spo2",
	"lowest_spo2",
	"restless_moments",
	"body_battery_change",
] as const;

const TEXT_COLUMNS = [
	"sleep_start_local",
	"sleep_end_local",
	"score_feedback",
	"sleep_need_feedback",
	"hrv_status",
	"sleep_window_confirmation_type",
	"melatonin_input_text",
] as const;

type NumericColumn = (typeof NUMERIC_COLUMNS)[number];
type TextColumn = (typeof TEXT_COLUMNS)[number];

/**
 * Garmin's configured normal-sleep window feeds its detection prior, so nights measured under
 * different windows are products of different measurement setups and are not directly
 * comparable. The window is not recoverable from the payload — `dailySleepDTO` has no field for
 * it and the `autoSleep*` timestamps are always null — so changes are recorded here.
 *
 * `effective_from` is the first WAKE date measured under that window: sleep is wake-dated, so an
 * evening reconfiguration first affects the night ending the next morning, the same relationship
 * `melatoninNight()` encodes. Ordered oldest first.
 */
export interface SleepWindowEpoch {
	/** First wake date measured under `window`. */
	effective_from: string;
	/** The configured window, as set on the watch. */
	window: string;
}

export const SLEEP_WINDOW_EPOCHS: readonly SleepWindowEpoch[] = [
	{ effective_from: "2026-07-18", window: "00:00-08:00" }, // first night of Garmin data
	{ effective_from: "2026-08-10", window: "03:00-11:00" },
];

/** The configured sleep window a night was measured under. */
export function sleepWindowFor(logicalDate: string): string {
	let epoch = SLEEP_WINDOW_EPOCHS[0];
	for (const candidate of SLEEP_WINDOW_EPOCHS) {
		if (candidate.effective_from <= logicalDate) epoch = candidate;
	}
	return epoch.window;
}

/**
 * One warning per epoch boundary the range crosses. A range inside a single epoch returns none,
 * so an ordinary read is unchanged.
 */
export function sleepWindowWarnings(startDate: string, endDate: string): string[] {
	const warnings: string[] = [];
	for (let i = 1; i < SLEEP_WINDOW_EPOCHS.length; i++) {
		const { effective_from, window } = SLEEP_WINDOW_EPOCHS[i];
		if (effective_from > startDate && effective_from <= endDate) {
			warnings.push(
				`Range spans a change in how sleep was measured: the Garmin sleep window went from ` +
					`${SLEEP_WINDOW_EPOCHS[i - 1].window} to ${window} on ${effective_from} (wake date). ` +
					`Nights on either side are not directly comparable — compare within a window, not across.`,
			);
		}
	}
	return warnings;
}

/**
 * One night. Every column is optional — see `sleepNightFromRow`. `configured_sleep_window` is
 * derived from the date rather than stored, so it is always present.
 */
export type SleepNight = { logical_date: string; configured_sleep_window: string } & Partial<
	Record<NumericColumn, number>
> &
	Partial<Record<TextColumn, string>>;

/**
 * Row -> night. A NULL column is left OFF the object rather than emitted as null, so a night
 * the watch missed reads as an absent measurement instead of a wall of nulls.
 */
export function sleepNightFromRow(row: Row): SleepNight {
	const logicalDate = String(row.logical_date);
	const night: SleepNight = {
		logical_date: logicalDate,
		configured_sleep_window: sleepWindowFor(logicalDate),
	};

	for (const col of NUMERIC_COLUMNS) {
		const value = numOrNull(row[col]);
		if (value !== undefined) night[col] = value;
	}
	for (const col of TEXT_COLUMNS) {
		const value = strOrNull(row[col]);
		if (value !== undefined) night[col] = value;
	}

	return night;
}

/** Nights whose logical (wake) date is in [startDate, endDate] inclusive, oldest first. */
export async function getSleepSummary(
	db: D1Database,
	startDate: string,
	endDate: string,
): Promise<SleepNight[]> {
	// An inverted range matches no rows, which is indistinguishable from a genuinely empty
	// stretch. Reject it so a transposed argument is a visible error, not an empty answer.
	if (startDate > endDate) {
		throw new Error(`start_date (${startDate}) is after end_date (${endDate})`);
	}
	const { results } = await db
		.prepare(
			"SELECT * FROM sleep WHERE logical_date >= ? AND logical_date <= ? ORDER BY logical_date",
		)
		.bind(startDate, endDate)
		.all<Row>();
	return results.map(sleepNightFromRow);
}

// Ceiling for a melatonin dose. Real doses run ~0.5–10mg, so this rejects a mistyped entry
// without constraining use. A dose is a number the user states, so nothing else bounds it.
export const MAX_MELATONIN_MG = 20;

/** A melatonin night: a wake date no later than the night now beginning. */
export const melatoninDateSchema = dateSchema.refine(
	(d) => d <= melatoninNight(),
	"date cannot be after the night now beginning — a dose cannot be taken for a future night",
);

export const logMelatoninInput = {
	dose_mg: z
		.number()
		.positive()
		.max(MAX_MELATONIN_MG)
		.describe(`Melatonin dose in milligrams (max ${MAX_MELATONIN_MG})`),
	date: melatoninDateSchema
		.optional()
		.describe(
			"Wake date (YYYY-MM-DD) of the night the dose applies to; defaults to the night now " +
				"beginning. Cannot be a later night than that.",
		),
	input_text: inputTextSchema.optional(),
};

/**
 * `cleared` — the dose is gone and the night's Garmin data is untouched.
 * `removed` — the row held nothing but the dose, so it went with it.
 * `absent` — that night had no dose to clear.
 */
export type ClearOutcome = "cleared" | "removed" | "absent";

/**
 * Clear a night's melatonin dose. Column-scoped: it nulls `melatonin_mg` and drops the row only
 * when nothing Garmin-sourced is in it. `sleep_end_gmt` is the test — the sync sets it on every
 * row it writes, so NULL there means the row exists only because a dose was logged against it.
 *
 * The UPDATE's `melatonin_mg IS NOT NULL` is load-bearing, not redundant: SQLite counts a
 * matched row as changed even when the value is identical, so without it every doseless night
 * would report `cleared`.
 */
export async function clearMelatonin(db: D1Database, date: string): Promise<ClearOutcome> {
	const [update, remove] = await db.batch([
		db
			.prepare(
				"UPDATE sleep SET melatonin_mg = NULL, melatonin_input_text = NULL " +
					"WHERE logical_date = ? AND melatonin_mg IS NOT NULL",
			)
			.bind(date),
		db
			.prepare(
				"DELETE FROM sleep WHERE logical_date = ? AND melatonin_mg IS NULL AND sleep_end_gmt IS NULL",
			)
			.bind(date),
	]);

	if ((update?.meta.changes ?? 0) === 0) return "absent";
	return (remove?.meta.changes ?? 0) > 0 ? "removed" : "cleared";
}
