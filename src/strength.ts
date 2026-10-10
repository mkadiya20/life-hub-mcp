/**
 * Strength sessions: reads over `strength_sessions` and `strength_sets`. Outside the adapter
 * registry — a session is identified by Garmin's `activityId`, carries no envelope, and is
 * written by the external Garmin sync, so none of the `Adapter<>` contract applies and a generic
 * delete would be undone by the next sync.
 *
 * Nothing derived is stored. Set counts, rep totals and volume are worked out here.
 */
import type { Row, TableSchema } from "@/rows";
import { numOrNull, strOrNull } from "@/rows";

const GRAMS_PER_KG = 1000;
const GRAMS_PER_LB = 453.59237;

/**
 * Where an exercise label came from. A set done from a Garmin workout step carries the exercise
 * the workout named. Any other label is the watch's guess from wrist motion, and is often wrong.
 */
export type LabelSource = "workout" | "detected";

export interface StrengthSet {
	reps?: number;
	weight_kg?: number;
	weight_lb?: number;
	duration_s?: number;
	rest_after_s?: number;
}

export interface StrengthExercise {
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
	exercises: StrengthExercise[];
	set_count: number;
	total_reps?: number;
}

/** Drop absent fields, so an unmeasured value reads as missing instead of a wall of nulls. */
function present<T extends object>(fields: T): T {
	return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as T;
}

const round = (value: number, places: number): number => Number(value.toFixed(places));

function setFromRow(row: Row): StrengthSet {
	const grams = numOrNull(row.weight_g);
	return present({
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
export function groupExercises(setRows: Row[]): StrengthExercise[] {
	const groups: {
		category?: string;
		exercise?: string;
		labelSource: LabelSource;
		sets: StrengthSet[];
	}[] = [];

	for (const row of setRows) {
		const category = strOrNull(row.garmin_category);
		const exercise = strOrNull(row.garmin_exercise);
		const labelSource: LabelSource =
			numOrNull(row.wkt_step_index) === undefined ? "detected" : "workout";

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
			...present({ category, exercise }),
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

export function strengthSessionFromRows(session: Row, setRows: Row[]): StrengthSession {
	const exercises = groupExercises(setRows);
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
		exercises,
		set_count: setRows.length,
		...present({ total_reps: sum(exercises.map((e) => e.total_reps)) }),
	};
}

/** Sessions whose `logical_date` falls in [startDate, endDate], oldest first, with their sets. */
export async function getStrengthSessions(
	db: D1Database,
	startDate: string,
	endDate: string,
): Promise<StrengthSession[]> {
	const [sessions, sets] = await Promise.all([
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

	const setsBySession = new Map<number, Row[]>();
	for (const row of sets.results) {
		const id = Number(row.activity_id);
		setsBySession.set(id, [...(setsBySession.get(id) ?? []), row]);
	}
	return sessions.results.map((s) =>
		strengthSessionFromRows(s, setsBySession.get(Number(s.activity_id)) ?? []),
	);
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
					note: "movement family, e.g. BENCH_PRESS; 'UNKNOWN' when the watch could not tell",
				},
				{ name: "garmin_exercise", type: "TEXT", note: "variant within the category; often NULL" },
				{ name: "garmin_probability", type: "REAL" },
				{
					name: "wkt_step_index",
					type: "INTEGER",
					note: "non-NULL when the set came from a workout step, which makes its label exact; NULL means the label is the watch's guess",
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
