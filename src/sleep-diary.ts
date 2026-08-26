/**
 * The `sleep_diary` table: the behavioural record Garmin cannot observe. A daily record keyed on
 * the WAKE date, so it joins `sleep` on `logical_date`.
 *
 * Its own table rather than columns on `sleep`, because `sleep` writes no row for a night with no
 * main sleep block — and that is exactly the night `attempted` exists to record.
 *
 * The record is accreted through the day: a write names the fields it knows and leaves the rest,
 * which the column-scoped upsert in `daily-record.ts` gives for free.
 */
import { z } from "zod";
import type { DailyRow } from "@/daily-record";
import { dailyRecord } from "@/daily-record";
import { definedOnly } from "@/fields";
import { diaryNight, logicalDate } from "@/logical-date";
import type { Row, TableSchema } from "@/rows";
import { inputTextSchema, sleepNightDateSchema } from "@/schema";

const NUMERIC_COLUMNS = [
	"est_onset_latency_min",
	"remembered_awakenings",
	"est_awake_minutes",
	"daytime_rating",
] as const;

const TEXT_COLUMNS = [
	"got_into_bed",
	"attempted_sleep_at",
	"could_have_stopped_at",
	"delay_reason",
	"final_wake_at",
	"out_of_bed_at",
	"input_text",
] as const;

const BOOLEAN_COLUMNS = ["attempted"] as const;

const diaryRecord = dailyRecord("sleep_diary", NUMERIC_COLUMNS, TEXT_COLUMNS, BOOLEAN_COLUMNS);

const INTERVALS_TABLE = "sleep_diary_intervals";

export type IntervalKind = "return_to_bed" | "nap";

export interface DiaryInterval {
	start_at: string;
	end_at?: string;
	note?: string;
}

export type SleepDiary = DailyRow<
	(typeof NUMERIC_COLUMNS)[number],
	(typeof TEXT_COLUMNS)[number],
	(typeof BOOLEAN_COLUMNS)[number]
> & {
	returns_to_bed?: DiaryInterval[];
	naps?: DiaryInterval[];
};

/**
 * A moment, with its offset. Diary times straddle midnight — into bed at 11pm, awake at 9am — so
 * a bare time of day could not be ordered. Matches `sleep.sleep_start_local`.
 */
export const timestampSchema = z
	.string()
	.refine((v) => !Number.isNaN(Date.parse(v)) && /[+-]\d{2}:?\d{2}|Z$/.test(v), {
		message: "must be an ISO 8601 timestamp WITH offset, e.g. 2026-08-10T23:47:00-04:00",
	});

const intervalSchema = z.object({
	start_at: timestampSchema,
	end_at: timestampSchema.optional().describe("omit if still in progress or not recalled"),
	note: z.string().min(1).optional(),
});

export const logSleepDiaryInput = {
	date: sleepNightDateSchema
		.optional()
		.describe(
			"Wake date (YYYY-MM-DD) of the night being described. Worked out from the timestamps in " +
				"this call, or from the current time when it carries none, so it is needed only for a " +
				"night neither points at.",
		),
	attempted: z
		.boolean()
		.optional()
		.describe(
			"Was sleep actually attempted? false means the night was spent awake without trying — " +
				"the one thing the watch cannot tell from a night it simply failed to measure. " +
				"Required for a night with nothing stored yet; omit it when adding to a night that " +
				"already has a diary, rather than restating a value you would be guessing at.",
		),
	got_into_bed: timestampSchema.optional().describe("When the user got into bed"),
	attempted_sleep_at: timestampSchema
		.optional()
		.describe("When the attempt began (lights out), ISO 8601 with offset"),
	could_have_stopped_at: timestampSchema
		.optional()
		.describe(
			"When whatever delayed sleep could realistically have been stopped. The gap to " +
				"attempted_sleep_at is the delay that was chosen rather than forced.",
		),
	delay_reason: z
		.string()
		.min(1)
		.optional()
		.describe("What delayed sleep, in the user's own words"),
	est_onset_latency_min: z
		.number()
		.int()
		.nonnegative()
		.optional()
		.describe("Subjective minutes from attempting sleep to falling asleep"),
	remembered_awakenings: z.number().int().nonnegative().optional(),
	est_awake_minutes: z
		.number()
		.int()
		.nonnegative()
		.optional()
		.describe("Subjective total minutes awake during the night"),
	final_wake_at: timestampSchema.optional().describe("When the user woke for the last time"),
	out_of_bed_at: timestampSchema
		.optional()
		.describe("When the user finally got out of bed, ISO 8601 with offset"),
	daytime_rating: z
		.number()
		.int()
		.min(1)
		.max(5)
		.optional()
		.describe(
			"How restored the following day felt, 1 (worst) to 5 (best). This rates the day AFTER " +
				"the night, so it belongs to the night that ended that morning — rating today files " +
				"against last night, not the night about to start.",
		),
	returns_to_bed: z
		.array(intervalSchema)
		.optional()
		.describe("Times back in bed after getting up. Supplying this REPLACES the stored set"),
	naps: z
		.array(intervalSchema)
		.optional()
		.describe("Daytime sleeps. Supplying this REPLACES the stored set"),
	input_text: inputTextSchema.optional(),
};

/**
 * Timestamps that pin a write to a night, most tightly bounding first: being asleep bounds a
 * night harder than being in bed. `could_have_stopped_at` is deliberately absent — the moment a
 * delay could have ended can sit hours before bed, or in the afternoon.
 */
const NIGHT_ANCHORS = [
	"attempted_sleep_at",
	"final_wake_at",
	"got_into_bed",
	"out_of_bed_at",
] as const;

/**
 * Fields that can only be known once the night is over.
 *
 * They decide the night differently from everything else. `diaryNight` reads the evening as the
 * night about to begin, which is right for a diary being filled in at bedtime and wrong for one
 * looking back — rating today at 9pm describes the night that ended this morning, not the one
 * starting tonight. The 6am rule names that night, at every hour these fields are plausibly
 * written.
 *
 * `delay_reason` is not here. At 9pm "I got distracted" reads equally as tonight or last night,
 * so it keeps the evening default rather than guessing.
 */
const RETROSPECTIVE_FIELDS = [
	"est_onset_latency_min",
	"remembered_awakenings",
	"est_awake_minutes",
	"daytime_rating",
] as const;

/**
 * The wake date a write describes: read off a timestamp the write carries, or off the clock when
 * it carries none.
 *
 * Preferring the write's own instants matters most in the evening, where the clock alone names
 * the night about to begin — right for a diary being filled in at bedtime, wrong for one
 * recalling last night at 7pm. The instant says which night without having to guess.
 *
 * With no instant to go on, which clock rule applies depends on whether the write is looking
 * forward or back. See `RETROSPECTIVE_FIELDS`.
 */
export function nightFor(write: Record<string, unknown>, now: Date = new Date()): string {
	for (const field of NIGHT_ANCHORS) {
		const value = write[field];
		if (typeof value === "string") return diaryNight(new Date(value));
	}
	if (RETROSPECTIVE_FIELDS.some((field) => write[field] !== undefined)) {
		return logicalDate(now);
	}
	return diaryNight(now);
}

/** The columns a diary write owns. Everything else on the row is envelope. */
const OWNED = [...NUMERIC_COLUMNS, ...TEXT_COLUMNS, ...BOOLEAN_COLUMNS] as readonly string[];

export interface DiaryWrite {
	attempted?: boolean;
	[field: string]: unknown;
}

/** The night's moments, in the only order they can occur. */
const ORDERED_MOMENTS = [
	"got_into_bed",
	"attempted_sleep_at",
	"final_wake_at",
	"out_of_bed_at",
] as const;

/**
 * Reject a record whose moments cannot have happened in that order.
 *
 * Checked against the MERGED record, not just the incoming fields: the diary is filled in across
 * the day, so a call carrying only `final_wake_at` has to be judged against the
 * `attempted_sleep_at` already stored. Validating the call alone would let two individually
 * valid writes leave an impossible night behind.
 *
 * Absent values are skipped rather than assumed — a partial diary is the normal case.
 */
export function assertDiaryOrdering(diary: Record<string, unknown>): void {
	const at = (field: string): number | undefined => {
		const value = diary[field];
		return typeof value === "string" ? Date.parse(value) : undefined;
	};

	const present: { field: string; ms: number }[] = [];
	for (const field of ORDERED_MOMENTS) {
		const ms = at(field);
		if (ms !== undefined) present.push({ field, ms });
	}
	for (let i = 1; i < present.length; i++) {
		if (present[i].ms < present[i - 1].ms) {
			throw new Error(`${present[i].field} is before ${present[i - 1].field}`);
		}
	}

	const stopped = at("could_have_stopped_at");
	const attempted = at("attempted_sleep_at");
	if (stopped !== undefined && attempted !== undefined && stopped > attempted) {
		throw new Error("could_have_stopped_at is after attempted_sleep_at");
	}
}

/**
 * A night nobody tried to sleep on cannot carry the moment the attempt began.
 *
 * Judged against the merged record like ordering is, so flipping `attempted` to false is checked
 * against a timestamp already stored rather than only against the call. The error names the way
 * out, because the two writes have to happen in one order: clear the timestamp, then say the
 * attempt never happened.
 *
 * Only `attempted_sleep_at` is forbidden. Lying awake all night without trying to sleep is a real
 * night, so `est_awake_minutes`, `remembered_awakenings` and `final_wake_at` stay legal.
 */
export function assertAttemptedConsistent(diary: Record<string, unknown>): void {
	if (diary.attempted === false && typeof diary.attempted_sleep_at === "string") {
		throw new Error(
			"attempted is false but attempted_sleep_at is set — clear attempted_sleep_at first",
		);
	}
}

function assertIntervals(intervals: Partial<Record<IntervalKind, DiaryInterval[]>>): void {
	for (const [kind, list] of Object.entries(intervals)) {
		for (const { start_at, end_at } of list ?? []) {
			if (end_at !== undefined && Date.parse(end_at) < Date.parse(start_at)) {
				throw new Error(`${kind} interval ends before it starts`);
			}
		}
	}
}

/**
 * Upsert one night's diary, replacing an interval kind only when that array is supplied — an
 * omitted array leaves what is already stored, which is what makes the record accretable.
 *
 * Order inside the batch matters: D1 enforces the intervals' foreign key, so the parent row must
 * exist before its intervals are inserted.
 */
export async function logSleepDiary(
	db: D1Database,
	date: string,
	write: DiaryWrite,
	intervals?: Partial<Record<IntervalKind, DiaryInterval[]>>,
): Promise<void> {
	if (intervals) assertIntervals(intervals);

	// Merge over what is already stored before judging order — see assertDiaryOrdering.
	const stored = (await readDiaries(db, date, date)).get(date);
	if (stored === undefined && write.attempted === undefined) {
		throw new Error(`${date} has no diary yet, so this write must say whether sleep was attempted`);
	}
	const merged = { ...stored, ...definedOnly(write) };
	assertDiaryOrdering(merged);
	assertAttemptedConsistent(merged);

	const values: Record<string, unknown> = { updated_at: new Date().toISOString() };
	for (const field of OWNED) {
		if (write[field] === undefined) continue;
		values[field] = field === "attempted" ? (write[field] ? 1 : 0) : write[field];
	}

	const statements = [
		diaryRecord.upsertStatement(db, date, values, {
			logged_at: new Date().toISOString(),
			source: "claude",
		}),
	];

	for (const [kind, list] of Object.entries(intervals ?? {})) {
		if (list === undefined) continue;
		statements.push(
			db
				.prepare(`DELETE FROM ${INTERVALS_TABLE} WHERE logical_date = ? AND kind = ?`)
				.bind(date, kind),
		);
		list.forEach((interval, seq) => {
			statements.push(
				db
					.prepare(
						`INSERT INTO ${INTERVALS_TABLE} (logical_date, kind, seq, start_at, end_at, note) ` +
							"VALUES (?, ?, ?, ?, ?, ?)",
					)
					.bind(date, kind, seq, interval.start_at, interval.end_at ?? null, interval.note ?? null),
			);
		});
	}

	await db.batch(statements);
}

/** Diaries whose wake date is in [startDate, endDate] inclusive, keyed by date. */
export async function readDiaries(
	db: D1Database,
	startDate: string,
	endDate: string,
): Promise<Map<string, SleepDiary>> {
	const rows = await diaryRecord.readRange(db, startDate, endDate);
	const byDate = new Map<string, SleepDiary>(
		rows.map((row) => [String(row.logical_date), diaryRecord.fromRow(row)]),
	);
	if (byDate.size === 0) return byDate;

	const { results } = await db
		.prepare(
			`SELECT * FROM ${INTERVALS_TABLE} WHERE logical_date >= ? AND logical_date <= ? ` +
				"ORDER BY logical_date, kind, seq",
		)
		.bind(startDate, endDate)
		.all<Row>();

	for (const row of results) {
		const diary = byDate.get(String(row.logical_date));
		if (!diary) continue;
		const key = row.kind === "nap" ? "naps" : "returns_to_bed";
		(diary[key] ??= []).push({
			start_at: String(row.start_at),
			...(row.end_at === null ? {} : { end_at: String(row.end_at) }),
			...(row.note === null ? {} : { note: String(row.note) }),
		});
	}
	return byDate;
}

/**
 * Columns `clear_sleep_diary` may null.
 *
 * `attempted` is not among them and cannot be: it is NOT NULL, and it is the row's reason to
 * exist — a diary night without it records nothing `sleep` does not already record. Deleting the
 * night is how it gets undone.
 */
export const CLEARABLE_COLUMNS = [...NUMERIC_COLUMNS, ...TEXT_COLUMNS] as const;

/**
 * Everything `clear_sleep_diary` accepts: the row's own columns plus the two interval arrays.
 *
 * The arrays are here even though `log_sleep_diary` can already empty them by being passed `[]`.
 * Removal should have one obvious answer — a caller reaching for the clear tool to drop naps is
 * making the natural guess, and rejecting it teaches nothing.
 */
export const CLEARABLE_FIELDS = [...CLEARABLE_COLUMNS, "returns_to_bed", "naps"] as const;

/** Tool-facing array names, and the `kind` each is stored under. */
const INTERVAL_FIELDS: Record<string, IntervalKind> = {
	returns_to_bed: "return_to_bed",
	naps: "nap",
};

export type DiaryClearOutcome = "cleared" | "absent";

/**
 * Remove the named fields from one night, leaving the rest of the record alone. Columns are
 * nulled; the interval arrays are deleted outright.
 *
 * Nothing is re-validated afterwards: every rule the diary has forbids a combination of present
 * values, so removing values can only ever satisfy more of them.
 */
export async function clearSleepDiary(
	db: D1Database,
	date: string,
	fields: readonly string[],
): Promise<DiaryClearOutcome> {
	const kinds = fields.flatMap((f) => (f in INTERVAL_FIELDS ? [INTERVAL_FIELDS[f]] : []));
	const columns = fields.filter((f) => !(f in INTERVAL_FIELDS));

	let changed = false;

	if (kinds.length > 0) {
		const results = await db.batch(
			kinds.map((kind) =>
				db
					.prepare(`DELETE FROM ${INTERVALS_TABLE} WHERE logical_date = ? AND kind = ?`)
					.bind(date, kind),
			),
		);
		changed = results.some((r) => (r?.meta.changes ?? 0) > 0);
	}

	if (columns.length > 0) {
		// No `orphanWhen`, so the row is never dropped here and `removed` cannot come back.
		const outcome = await diaryRecord.clear(db, date, { columns });
		changed = changed || outcome !== "absent";
	}

	return changed ? "cleared" : "absent";
}

/** Remove a night entirely. Its intervals go too, cascaded by D1; `sleep` is a separate table. */
export async function deleteSleepDiary(
	db: D1Database,
	date: string,
): Promise<"deleted" | "absent"> {
	return (await diaryRecord.deleteRow(db, date)) ? "deleted" : "absent";
}

export const sleepDiarySchema: TableSchema = {
	table: "sleep_diary",
	purpose:
		"one row per night, WAKE-dated: the behavioural record the watch cannot observe. A night " +
		"here with no matching `sleep` row is a night sleep was never achieved",
	columns: diaryRecord.schemaColumns(),
	children: [
		{
			table: INTERVALS_TABLE,
			purpose: "returns to bed and naps for a night; same shape, told apart by `kind`",
			columns: [
				{ name: "logical_date", type: "TEXT", note: "FK -> sleep_diary.logical_date" },
				{ name: "kind", type: "TEXT", note: "return_to_bed | nap" },
				{ name: "seq", type: "INTEGER", note: "order within kind" },
				{ name: "start_at", type: "TEXT", note: "ISO 8601 with offset" },
				{ name: "end_at", type: "TEXT", note: "ISO 8601 with offset, or NULL" },
				{ name: "note", type: "TEXT" },
			],
		},
	],
	examples: [
		{
			question: "nights sleep was never attempted",
			sql: "SELECT logical_date, delay_reason FROM sleep_diary WHERE attempted = 0 ORDER BY logical_date",
		},
	],
};
