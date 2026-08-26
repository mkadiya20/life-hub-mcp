/**
 * The `sleep` table: reads, and the manual melatonin columns. Deliberately outside the adapter
 * registry — sleep rows are keyed on `logical_date` with no ULID, carry no envelope, and are
 * written by the external Garmin sync, so none of the `Adapter<>` contract applies. Tool input
 * schemas live here rather than in index.ts, the way each adapter owns its own.
 */
import { z } from "zod";
import type { ClearOutcome, DailyRow } from "@/daily-record";
import { torontoClock } from "@/logical-date";
import { dailyRecord } from "@/daily-record";
import type { Row, TableSchema } from "@/rows";
import type { SleepDiary } from "@/sleep-diary";
import { readDiaries } from "@/sleep-diary";
import { inputTextSchema, sleepNightDateSchema } from "@/schema";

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

const sleepRecord = dailyRecord("sleep", NUMERIC_COLUMNS, TEXT_COLUMNS);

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
export type SleepNight = DailyRow<
	(typeof NUMERIC_COLUMNS)[number],
	(typeof TEXT_COLUMNS)[number]
> & { configured_sleep_window: string; diary?: SleepDiary; awaiting_sync?: true };

/**
 * Row -> night. A NULL column is left OFF the object rather than emitted as null, so a night
 * the watch missed reads as an absent measurement instead of a wall of nulls.
 */
export function sleepNightFromRow(row: Row): SleepNight {
	const night = sleepRecord.fromRow(row);
	return { ...night, configured_sleep_window: sleepWindowFor(night.logical_date) };
}

/**
 * Nights the Garmin sync may still fill in. It re-fetches a trailing window on every run
 * (`--backfill 3` in `.github/workflows/garmin-sync.yml`), so a night younger than this has not
 * had the sync's final answer yet.
 *
 * Keep in step with that flag. Reading it too small calls a night empty before the sync has
 * finished with it, which is the one mistake this exists to prevent.
 */
const BACKFILL_NIGHTS = 3;

/** Whether the sync still has attempts left at a wake date. */
function awaitingSync(date: string, today: string): boolean {
	const night = Date.parse(`${date}T00:00:00Z`);
	const now = Date.parse(`${today}T00:00:00Z`);
	if (Number.isNaN(night) || Number.isNaN(now)) return false;
	return (now - night) / 86_400_000 < BACKFILL_NIGHTS;
}

/** Nights whose logical (wake) date is in [startDate, endDate] inclusive, oldest first. */
/**
 * Nights in [startDate, endDate] inclusive, oldest first, each with its diary where one exists.
 *
 * The union matters: a night sleep was never achieved has NO `sleep` row, and that is precisely
 * the night the diary's `attempted` records. Driving this off the `sleep` table alone would hide
 * exactly the nights worth looking at.
 *
 * A diary night with no `sleep` row is marked `awaiting_sync` while the sync could still fill it.
 * Without that mark the night sleep was never achieved and the night logged before this morning's
 * sync ran are the same shape — and the first is the diary's most valuable signal while the
 * second is routine.
 */
export async function getSleepSummary(
	db: D1Database,
	startDate: string,
	endDate: string,
	now: Date = new Date(),
): Promise<SleepNight[]> {
	const [rows, diaries] = await Promise.all([
		sleepRecord.readRange(db, startDate, endDate),
		readDiaries(db, startDate, endDate),
	]);

	const nights = new Map<string, SleepNight>();
	for (const row of rows) {
		const night = sleepNightFromRow(row);
		nights.set(night.logical_date, night);
	}
	const today = torontoClock(now).date;
	for (const [date, diary] of diaries) {
		const measured = nights.get(date);
		const night: SleepNight = measured ?? {
			logical_date: date,
			configured_sleep_window: sleepWindowFor(date),
			...(awaitingSync(date, today) && { awaiting_sync: true as const }),
		};
		nights.set(date, { ...night, diary });
	}

	return [...nights.values()].sort((a, b) => a.logical_date.localeCompare(b.logical_date));
}

// Ceiling for a melatonin dose. Real doses run ~0.5–10mg, so this rejects a mistyped entry
// without constraining use. A dose is a number the user states, so nothing else bounds it.
export const MAX_MELATONIN_MG = 20;

/** A melatonin night: a wake date no later than the night now beginning. */
export const melatoninDateSchema = sleepNightDateSchema;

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

/** The columns the melatonin tools own. The Garmin sync owns everything else on the table. */
const MELATONIN_COLUMNS = ["melatonin_mg", "melatonin_input_text"] as const;

/**
 * Record a dose. Column-scoped: only the melatonin columns appear in the UPDATE clause, so a
 * night the sync has already written keeps every Garmin value. `garmin_calendar_date` is a
 * placeholder satisfying NOT NULL on a partial row; the sync overwrites it when it reaches
 * that night.
 */
export async function logMelatonin(
	db: D1Database,
	date: string,
	dose_mg: number,
	input_text?: string,
): Promise<void> {
	await sleepRecord.upsert(
		db,
		date,
		{ melatonin_mg: dose_mg, melatonin_input_text: input_text ?? null },
		{ garmin_calendar_date: date, logged_at: new Date().toISOString(), source: "claude" },
	);
}

/**
 * Clear a night's dose and its audit text, dropping the row only when nothing Garmin-sourced is
 * in it. `sleep_end_gmt` is the test — the sync sets it on every row it writes, so NULL there
 * means the row exists only because a dose was logged against it.
 */
export function clearMelatonin(db: D1Database, date: string): Promise<ClearOutcome> {
	return sleepRecord.clear(db, date, {
		columns: MELATONIN_COLUMNS,
		presentColumn: "melatonin_mg",
		orphanWhen: "sleep_end_gmt IS NULL",
	});
}

export type { ClearOutcome };

export const sleepSchema: TableSchema = {
	table: "sleep",
	purpose:
		"one row per night, keyed on the WAKE date — not the 6am-Toronto rule the log tables use",
	columns: sleepRecord.schemaColumns(),
	examples: [
		{
			question: "sleep score against melatonin dose, only nights with a dose",
			sql: "SELECT logical_date, melatonin_mg, sleep_score, total_sleep_s FROM sleep WHERE melatonin_mg IS NOT NULL ORDER BY logical_date",
		},
	],
};
