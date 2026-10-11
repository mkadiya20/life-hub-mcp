/**
 * Strength sessions: reads over `strength_sessions` and `strength_sets`. Outside the adapter
 * registry — a session is identified by Garmin's `activityId`, carries no envelope, and is
 * written by the external Garmin sync, so none of the `Adapter<>` contract applies and a generic
 * delete would be undone by the next sync.
 *
 * Nothing derived is stored. Set counts, rep totals and volume are worked out here.
 *
 * A session's sets have one owner at a time. The sync writes them until the session is reviewed;
 * from then on a review writes over Garmin's values and the sync skips them. That is why every
 * write here sets `reviewed_at`, and only reopening clears it.
 */
import { isGarminCategory, isGarminExercise } from "@/garmin-exercises";
import type { Row, TableSchema } from "@/rows";
import { numOrNull, strOrNull } from "@/rows";

const GRAMS_PER_KG = 1000;
const GRAMS_PER_LB = 453.59237;

/**
 * Where an exercise label came from. A set done from a Garmin workout step carries the exercise
 * the workout named. In a reviewed session every other label has been confirmed or corrected by
 * the wearer. Otherwise it is the watch's guess from wrist motion, and is often wrong.
 */
export type LabelSource = "workout" | "confirmed" | "detected";

export interface StrengthSet {
	/** The set's `start_gmt`: its key within the session, and what a correction points at. */
	set_id: string;
	reps?: number;
	weight_kg?: number;
	weight_lb?: number;
	duration_s?: number;
	rest_after_s?: number;
}

export interface StrengthExercise {
	/** The wearer's own name for it, when the label is on the exercise list. */
	name?: string;
	category?: string;
	exercise?: string;
	label_source: LabelSource;
	sets: StrengthSet[];
	set_count: number;
	total_reps?: number;
	volume_kg?: number;
}

export interface StrengthSession {
	activity_id: number;
	logical_date: string;
	start_gmt: string;
	start_local?: string;
	time_zone?: string;
	name?: string;
	duration_s?: number;
	avg_hr?: number;
	max_hr?: number;
	calories?: number;
	from_workout: boolean;
	feel?: number;
	effort?: number;
	reviewed: boolean;
	/** Not reviewed, and at least one label is the watch's guess. */
	needs_review: boolean;
	note?: string;
	exercises: StrengthExercise[];
	set_count: number;
	total_reps?: number;
}

/** Drop absent fields, so an unmeasured value reads as missing instead of a wall of nulls. */
function present<T extends object>(fields: T): T {
	return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as T;
}

const round = (value: number, places: number): number => Number(value.toFixed(places));

export function setFromRow(row: Row): StrengthSet {
	const grams = numOrNull(row.weight_g);
	return present({
		set_id: String(row.start_gmt),
		reps: numOrNull(row.reps),
		weight_kg: grams === undefined ? undefined : round(grams / GRAMS_PER_KG, 2),
		weight_lb: grams === undefined ? undefined : round(grams / GRAMS_PER_LB, 1),
		duration_s: numOrNull(row.duration_s),
		rest_after_s: numOrNull(row.rest_after_s),
	});
}

function sum(values: (number | undefined)[]): number | undefined {
	const known = values.filter((v): v is number => v !== undefined);
	return known.length === 0 ? undefined : known.reduce((a, b) => a + b, 0);
}

/** Consecutive sets sharing a label are one exercise; the same label later is a new one. */
/** Key for looking an exercise name up by its Garmin label. */
const labelKey = (category: unknown, exercise: unknown): string => `${category}/${exercise}`;

export function groupExercises(
	setRows: Row[],
	reviewed = false,
	names: Map<string, string> = new Map(),
): StrengthExercise[] {
	const groups: {
		category?: string;
		exercise?: string;
		labelSource: LabelSource;
		sets: StrengthSet[];
	}[] = [];

	for (const row of setRows) {
		const category = strOrNull(row.garmin_category);
		const exercise = strOrNull(row.garmin_exercise);
		const guessed: LabelSource = reviewed ? "confirmed" : "detected";
		const labelSource: LabelSource =
			numOrNull(row.wkt_step_index) === undefined ? guessed : "workout";

		const last = groups[groups.length - 1];
		const sameExercise =
			last !== undefined &&
			last.category === category &&
			last.exercise === exercise &&
			last.labelSource === labelSource;
		if (sameExercise) {
			last.sets.push(setFromRow(row));
		} else {
			groups.push({ category, exercise, labelSource, sets: [setFromRow(row)] });
		}
	}

	return groups.map(({ category, exercise, labelSource, sets }) => {
		const volume = sum(
			sets.map((s) =>
				s.reps === undefined || s.weight_kg === undefined ? undefined : s.reps * s.weight_kg,
			),
		);
		return {
			...present({ name: names.get(labelKey(category, exercise)), category, exercise }),
			label_source: labelSource,
			sets,
			set_count: sets.length,
			...present({
				total_reps: sum(sets.map((s) => s.reps)),
				volume_kg: volume === undefined ? undefined : round(volume, 1),
			}),
		};
	});
}

export function strengthSessionFromRows(
	session: Row,
	setRows: Row[],
	names: Map<string, string> = new Map(),
): StrengthSession {
	const reviewed = strOrNull(session.reviewed_at) !== undefined;
	const exercises = groupExercises(setRows, reviewed, names);
	// Garmin stores effort as 10–100 in steps of 10; the watch asks on a 1–10 scale.
	const effort = numOrNull(session.effort);
	return {
		activity_id: Number(session.activity_id),
		logical_date: String(session.logical_date),
		start_gmt: String(session.start_gmt),
		...present({
			start_local: strOrNull(session.start_local),
			time_zone: strOrNull(session.time_zone),
			name: strOrNull(session.name),
			duration_s: numOrNull(session.duration_s),
			avg_hr: numOrNull(session.avg_hr),
			max_hr: numOrNull(session.max_hr),
			calories: numOrNull(session.calories),
		}),
		from_workout: numOrNull(session.garmin_workout_id) !== undefined,
		...present({
			feel: numOrNull(session.feel),
			effort: effort === undefined ? undefined : effort / 10,
		}),
		reviewed,
		needs_review: !reviewed && exercises.some((e) => e.label_source === "detected"),
		...present({ note: strOrNull(session.note) }),
		exercises,
		set_count: setRows.length,
		...present({ total_reps: sum(exercises.map((e) => e.total_reps)) }),
	};
}

/** The exercise list's names, keyed by Garmin label. */
function exerciseNames(db: D1Database) {
	return db.prepare("SELECT name, garmin_category, garmin_exercise FROM exercises").all<Row>();
}

function attachSets(sessions: Row[], sets: Row[], exercises: Row[]): StrengthSession[] {
	const names = new Map(
		exercises.map((e) => [labelKey(e.garmin_category, e.garmin_exercise), String(e.name)]),
	);
	const setsBySession = new Map<number, Row[]>();
	for (const row of sets) {
		const id = Number(row.activity_id);
		setsBySession.set(id, [...(setsBySession.get(id) ?? []), row]);
	}
	return sessions.map((s) =>
		strengthSessionFromRows(s, setsBySession.get(Number(s.activity_id)) ?? [], names),
	);
}

/**
 * Sessions whose `logical_date` falls in [startDate, endDate], oldest first, with their sets.
 * `needsReviewOnly` keeps the ones still waiting for a review.
 */
export async function getStrengthSessions(
	db: D1Database,
	startDate: string,
	endDate: string,
	needsReviewOnly = false,
): Promise<StrengthSession[]> {
	const [exercises, sessions, sets] = await Promise.all([
		exerciseNames(db),
		db
			.prepare(
				"SELECT * FROM strength_sessions WHERE logical_date BETWEEN ? AND ? ORDER BY start_gmt",
			)
			.bind(startDate, endDate)
			.all<Row>(),
		db
			.prepare(
				"SELECT st.* FROM strength_sets st " +
					"JOIN strength_sessions s ON s.activity_id = st.activity_id " +
					"WHERE s.logical_date BETWEEN ? AND ? ORDER BY st.activity_id, st.start_gmt",
			)
			.bind(startDate, endDate)
			.all<Row>(),
	]);

	const all = attachSets(sessions.results, sets.results, exercises.results);
	return needsReviewOnly ? all.filter((s) => s.needs_review) : all;
}

/** One session with its sets, or undefined when Life Hub has no such activity. */
export async function getStrengthSession(
	db: D1Database,
	activityId: number,
): Promise<StrengthSession | undefined> {
	const [exercises, sessions, sets] = await Promise.all([
		exerciseNames(db),
		db.prepare("SELECT * FROM strength_sessions WHERE activity_id = ?").bind(activityId).all<Row>(),
		db
			.prepare("SELECT * FROM strength_sets WHERE activity_id = ? ORDER BY start_gmt")
			.bind(activityId)
			.all<Row>(),
	]);
	return attachSets(sessions.results, sets.results, exercises.results)[0];
}

export type WeightUnit = "lb" | "kg";

/** One change applied to every set named in `set_ids`. Fields left out are left as they are. */
export interface SetCorrection {
	set_ids: string[];
	/** A Garmin category. Given alone, it clears the exercise within it. */
	category?: string;
	exercise?: string;
	reps?: number;
	/** In `unit`. `null` clears the weight, for a bodyweight set recorded with one. */
	weight?: number | null;
	unit?: WeightUnit;
}

export interface StrengthReview {
	corrections?: SetCorrection[];
	/** An empty note clears the stored one. */
	note?: string;
}

/** The columns one correction writes, or a thrown reason it cannot be applied. */
function correctionColumns(correction: SetCorrection): Row {
	const { category, exercise, reps, weight, unit } = correction;
	const columns: Row = {};

	if (category === undefined && exercise !== undefined) {
		throw new Error(`Exercise ${exercise} needs its category`);
	}
	if (category !== undefined) {
		if (!isGarminCategory(category)) {
			throw new Error(`Not a Garmin exercise category: ${category}`);
		}
		if (!isGarminExercise(category, exercise)) {
			throw new Error(`Garmin has no exercise ${exercise} in category ${category}`);
		}
		columns.garmin_category = category;
		columns.garmin_exercise = exercise ?? null;
		// Garmin's confidence described the label this one replaces.
		columns.garmin_probability = null;
	}

	if (reps !== undefined) {
		if (!Number.isInteger(reps) || reps <= 0)
			throw new Error("Reps must be a whole number above 0");
		columns.reps = reps;
	}

	if (weight === null) {
		columns.weight_g = null;
	} else if (weight !== undefined) {
		if (unit === undefined) throw new Error("A weight needs its unit, lb or kg");
		if (!(weight > 0)) throw new Error("A weight must be above 0; pass null for no weight");
		columns.weight_g = Math.round(weight * (unit === "lb" ? GRAMS_PER_LB : GRAMS_PER_KG));
	}

	if (Object.keys(columns).length === 0) {
		throw new Error("A correction has to change the exercise, the reps or the weight");
	}
	return columns;
}

async function storedSetIds(db: D1Database, activityId: number): Promise<Set<string> | undefined> {
	const [sessions, sets] = await Promise.all([
		db
			.prepare("SELECT activity_id FROM strength_sessions WHERE activity_id = ?")
			.bind(activityId)
			.all<Row>(),
		db
			.prepare("SELECT start_gmt FROM strength_sets WHERE activity_id = ?")
			.bind(activityId)
			.all<Row>(),
	]);
	if (sessions.results.length === 0) return undefined;
	return new Set(sets.results.map((r) => String(r.start_gmt)));
}

/**
 * Correct a session's sets, save its note and mark it reviewed, as one batch. Nothing is written
 * unless every correction is valid. A review with no corrections confirms the session as recorded.
 */
export async function reviewStrengthSession(
	db: D1Database,
	activityId: number,
	review: StrengthReview,
): Promise<void> {
	const known = await storedSetIds(db, activityId);
	if (known === undefined) throw new Error(`Strength session not found: ${activityId}`);

	const corrections = review.corrections ?? [];
	const updates = corrections.map((correction) => {
		if (correction.set_ids.length === 0) throw new Error("A correction has to name its sets");
		for (const id of correction.set_ids) {
			if (!known.has(id)) throw new Error(`Session ${activityId} has no set ${id}`);
		}
		return { setIds: correction.set_ids, columns: correctionColumns(correction) };
	});

	const statements = updates.map(({ setIds, columns }) =>
		db
			.prepare(
				`UPDATE strength_sets SET ${Object.keys(columns)
					.map((c) => `${c} = ?`)
					.join(", ")} ` +
					"WHERE activity_id = ? AND start_gmt IN (SELECT value FROM json_each(?))",
			)
			.bind(...Object.values(columns), activityId, JSON.stringify(setIds)),
	);

	const reviewedAt = new Date().toISOString();
	if (review.note === undefined) {
		statements.push(
			db
				.prepare("UPDATE strength_sessions SET reviewed_at = ? WHERE activity_id = ?")
				.bind(reviewedAt, activityId),
		);
	} else {
		const note = review.note.trim();
		statements.push(
			db
				.prepare("UPDATE strength_sessions SET reviewed_at = ?, note = ? WHERE activity_id = ?")
				.bind(reviewedAt, note === "" ? null : note, activityId),
		);
	}

	await db.batch(statements);
}

/** Hand a session's sets back to the sync. Returns false when there is no such session. */
export async function reopenStrengthSession(db: D1Database, activityId: number): Promise<boolean> {
	const result = await db
		.prepare("UPDATE strength_sessions SET reviewed_at = NULL WHERE activity_id = ?")
		.bind(activityId)
		.run();
	return result.meta.changes > 0;
}

export const strengthSchema: TableSchema = {
	table: "strength_sessions",
	purpose:
		"one row per Garmin strength session, keyed on Garmin's activityId and written by the sync",
	columns: [
		{ name: "activity_id", type: "INTEGER", note: "Garmin activityId; primary key" },
		{
			name: "logical_date",
			type: "TEXT",
			note: "YYYY-MM-DD, 6am-Toronto day of the session's start; the join key",
		},
		{ name: "start_gmt", type: "TEXT", note: "true UTC instant, ISO 8601" },
		{
			name: "start_local",
			type: "TEXT",
			note: "the watch's wall clock, in `time_zone`; follows the wearer when travelling",
		},
		{ name: "time_zone", type: "TEXT", note: "IANA zone the watch was in" },
		{ name: "name", type: "TEXT" },
		{ name: "duration_s", type: "REAL" },
		{ name: "avg_hr", type: "REAL" },
		{ name: "max_hr", type: "REAL" },
		{ name: "calories", type: "REAL" },
		{
			name: "garmin_workout_id",
			type: "INTEGER",
			note: "NULL unless the session was done from a Garmin workout",
		},
		{ name: "feel", type: "INTEGER", note: "0-100, higher is stronger; NULL if unanswered" },
		{
			name: "effort",
			type: "INTEGER",
			note: "10-100 in steps of 10 (the watch's 1-10 scale x10); NULL if unanswered",
		},
		{ name: "logged_at", type: "TEXT", note: "UTC ISO 8601 of the sync run that last wrote it" },
		{ name: "source", type: "TEXT", note: "always 'garmin'" },
		{ name: "note", type: "TEXT", note: "the wearer's own words on the session; NULL if none" },
		{
			name: "reviewed_at",
			type: "TEXT",
			note: "UTC ISO 8601 of the review; NULL = not reviewed. Once set, the session's sets hold the wearer's corrections and the sync leaves them alone",
		},
	],
	children: [
		{
			table: "strength_sets",
			purpose:
				"one row per working set; rests are folded into `rest_after_s`. Order by `start_gmt`",
			columns: [
				{ name: "activity_id", type: "INTEGER", note: "FK to strength_sessions" },
				{
					name: "start_gmt",
					type: "TEXT",
					note: "identity within the session. A set added by hand in Garmin Connect carries the time it was added, not performed",
				},
				{ name: "duration_s", type: "REAL" },
				{ name: "rest_after_s", type: "REAL", note: "NULL after the last set" },
				{ name: "reps", type: "INTEGER", note: "NULL when none was recorded" },
				{
					name: "weight_g",
					type: "REAL",
					note: "grams; NULL means bodyweight or not entered, not zero",
				},
				{
					name: "garmin_category",
					type: "TEXT",
					note: "movement family, e.g. BENCH_PRESS; 'UNKNOWN' when the watch could not tell. Corrected in place by a review",
				},
				{ name: "garmin_exercise", type: "TEXT", note: "variant within the category; often NULL" },
				{ name: "garmin_probability", type: "REAL" },
				{
					name: "wkt_step_index",
					type: "INTEGER",
					note: "non-NULL when the set came from a workout step, which makes its label exact; NULL means the label is the watch's guess unless the session is reviewed",
				},
			],
		},
	],
	examples: [
		{
			question: "working sets per week",
			sql: "SELECT strftime('%Y-%W', s.logical_date) AS week, COUNT(*) AS sets FROM strength_sets st JOIN strength_sessions s ON s.activity_id = st.activity_id GROUP BY week ORDER BY week",
		},
	],
};
