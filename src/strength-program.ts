/**
 * The exercise list and the training program: reference data, edited in place.
 *
 * An exercise is tied to exactly one Garmin catalog name, and a strength set belongs to the
 * exercise whose name it carries. Muscles are read from the catalog by that name, never stored.
 * Coverage, the next workout and progress are all worked out here on read.
 *
 * Targets are the exception: the sync works them out, because it is the only half that can put
 * them on the watch, and stores what it published. This module shows that record and never
 * recomputes it.
 */
import { garminMuscles, isGarminExercise } from "@/garmin-exercises";
import type { Row, TableSchema } from "@/rows";
import { numOrNull, strOrNull } from "@/rows";
import { type StrengthSet, setFromRow } from "@/strength";

export type WeightKind = "added" | "bodyweight" | "assisted";

export interface Exercise {
	id: string;
	name: string;
	garmin_category: string;
	garmin_exercise: string;
	/** `assisted` means a recorded weight is help, not load, so a lower number is harder. */
	weight_kind: WeightKind;
	primary_muscles: string[];
	secondary_muscles: string[];
}

const GRAMS_PER_LB = 453.59237;

/** Why a target is what it is, as the sync recorded it. */
export interface SlotTarget {
	/** What the watch shows: the base, lighter after time away. Absent until there is one. */
	weight_lb?: number;
	/** The weight the progression rule arrived at. */
	base_lb?: number;
	reason: string;
	/** The last session could not be used as recorded; the target was left as it was. */
	flagged: boolean;
	/** Reps at the last session's working weight, e.g. `9/8/7`, and that weight. */
	last_reps?: string;
	last_weight_lb?: number;
	last_done?: string;
}

export interface ProgramSlot {
	/** 1-based place in the workout. */
	slot: number;
	exercise: Exercise;
	/** False when the slot is on one of its alternatives. */
	is_main: boolean;
	sets: number;
	reps_min: number;
	reps_max: number;
	/** The slot's other options, in order of preference. */
	alternatives: { id: string; name: string }[];
	/** `press` waits for the wearer between sets; `timed` moves on after `rest_s`. */
	rest: "press" | "timed";
	rest_s: number;
	/** Lighter sets come first on the watch; they never count toward progress. */
	warmup: boolean;
	/** The last set is done for as many reps as possible. */
	open_last_set: boolean;
	/** Absent until the sync has run. */
	target?: SlotTarget;
}

/** The copy of a workout that Life Hub keeps on Garmin. */
export interface WatchState {
	/** False until the sync has created the workout on Garmin. */
	on_watch: boolean;
	published_at?: string;
	/** Set while the last update failed; the watch still holds the version from `published_at`. */
	publish_error?: string;
	publish_failed_at?: string;
}

export interface ProgramWorkout {
	id: string;
	name: string;
	watch: WatchState;
	slots: ProgramSlot[];
}

export interface MuscleCoverage {
	muscle: string;
	/** Weekly sets from slots whose exercise has this as a primary muscle. */
	direct_sets: number;
	/** Weekly sets from slots whose exercise has it as a secondary muscle. */
	indirect_sets: number;
}

function exerciseFromRow(row: Row): Exercise {
	const category = String(row.garmin_category);
	const exercise = String(row.garmin_exercise);
	const muscles = garminMuscles(category, exercise);
	return {
		id: String(row.id),
		name: String(row.name),
		garmin_category: category,
		garmin_exercise: exercise,
		weight_kind: String(row.weight_kind) as WeightKind,
		primary_muscles: muscles?.primary ?? [],
		secondary_muscles: muscles?.secondary ?? [],
	};
}

/** Drop absent fields, so a missing value reads as missing instead of a wall of nulls. */
function present<T extends object>(fields: T): T {
	return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as T;
}

const lb = (grams: unknown): number | undefined => {
	const g = numOrNull(grams);
	return g === undefined ? undefined : Number((g / GRAMS_PER_LB).toFixed(1));
};

function targetFromRow(row: Row): SlotTarget {
	return present({
		weight_lb: lb(row.weight_g),
		base_lb: lb(row.base_weight_g),
		reason: String(row.reason),
		flagged: Number(row.flagged) === 1,
		last_reps: strOrNull(row.last_reps),
		last_weight_lb: lb(row.last_weight_g),
		last_done: strOrNull(row.last_done),
	});
}

function watchStateFromRow(row: Row): WatchState {
	return present({
		on_watch: numOrNull(row.garmin_workout_id) !== undefined,
		published_at: strOrNull(row.published_at),
		publish_error: strOrNull(row.publish_error),
		publish_failed_at: strOrNull(row.publish_failed_at),
	});
}

export async function listExercises(db: D1Database): Promise<Exercise[]> {
	const { results } = await db.prepare("SELECT * FROM exercises ORDER BY name").all<Row>();
	return results.map(exerciseFromRow);
}

/** The workouts in rotation order, each with its slots in order. */
export async function getProgram(db: D1Database): Promise<ProgramWorkout[]> {
	const [exercises, workouts, slots, options, targets] = await Promise.all([
		listExercises(db),
		db.prepare("SELECT * FROM program_workouts ORDER BY position").all<Row>(),
		db.prepare("SELECT * FROM program_slots ORDER BY workout_id, position").all<Row>(),
		db.prepare("SELECT * FROM program_slot_options ORDER BY workout_id, position, rank").all<Row>(),
		db.prepare("SELECT * FROM watch_targets").all<Row>(),
	]);
	const targetOf = new Map(targets.results.map((t) => [String(t.exercise_id), targetFromRow(t)]));
	const byId = new Map(exercises.map((e) => [e.id, e]));
	const exercise = (id: unknown): Exercise => {
		const found = byId.get(String(id));
		if (found === undefined) throw new Error(`Program names an unknown exercise: ${String(id)}`);
		return found;
	};

	return workouts.results.map((workout) => ({
		id: String(workout.id),
		name: String(workout.name),
		watch: watchStateFromRow(workout),
		slots: slots.results
			.filter((s) => s.workout_id === workout.id)
			.map((s) => {
				const slotOptions = options.results.filter(
					(o) => o.workout_id === s.workout_id && o.position === s.position,
				);
				return {
					slot: Number(s.position) + 1,
					exercise: exercise(s.exercise_id),
					is_main: slotOptions[0]?.exercise_id === s.exercise_id,
					sets: Number(s.sets),
					reps_min: Number(s.reps_min),
					reps_max: Number(s.reps_max),
					alternatives: slotOptions
						.filter((o) => o.exercise_id !== s.exercise_id)
						.map((o) => ({ id: String(o.exercise_id), name: exercise(o.exercise_id).name })),
					rest: s.rest_kind === "press" ? ("press" as const) : ("timed" as const),
					rest_s: Number(s.rest_s),
					warmup: Number(s.warmup) === 1,
					open_last_set: Number(s.open_last_set) === 1,
					...present({ target: targetOf.get(String(s.exercise_id)) }),
				};
			}),
	}));
}

/**
 * Weekly sets per muscle when `sessionsPerWeek` sessions are spread evenly over the workouts.
 * Most direct work first.
 */
export function muscleCoverage(
	workouts: ProgramWorkout[],
	sessionsPerWeek: number,
): MuscleCoverage[] {
	if (workouts.length === 0) return [];
	const timesPerWeek = sessionsPerWeek / workouts.length;
	const totals = new Map<string, { direct: number; indirect: number }>();
	const add = (muscle: string, kind: "direct" | "indirect", sets: number) => {
		const total = totals.get(muscle) ?? { direct: 0, indirect: 0 };
		total[kind] += sets * timesPerWeek;
		totals.set(muscle, total);
	};

	for (const workout of workouts) {
		for (const slot of workout.slots) {
			for (const muscle of slot.exercise.primary_muscles) add(muscle, "direct", slot.sets);
			for (const muscle of slot.exercise.secondary_muscles) add(muscle, "indirect", slot.sets);
		}
	}

	const round = (n: number) => Number(n.toFixed(1));
	return [...totals.entries()]
		.map(([muscle, t]) => ({
			muscle,
			direct_sets: round(t.direct),
			indirect_sets: round(t.indirect),
		}))
		.sort((a, b) => b.direct_sets - a.direct_sets || a.muscle.localeCompare(b.muscle));
}

/** The muscles at least one slot trains directly. */
function directMuscles(workouts: ProgramWorkout[]): Set<string> {
	return new Set(workouts.flatMap((w) => w.slots.flatMap((s) => s.exercise.primary_muscles)));
}

export interface NextWorkout {
	workout_id: string;
	name: string;
	/** The session the rotation was read from; absent when none matched and the first is due. */
	after?: { activity_id: number; logical_date: string; workout_id: string };
	/** True when that session was done from the workout itself, so there is no guessing. */
	exact?: boolean;
}

/** How many recent sets to read when working out which workout was done last. */
const RECENT_SETS = 400;

/**
 * The workout due next: the one after the most recent session's in rotation order. A session
 * done from one of the watch workouts is that workout. Any other counts as the workout whose
 * slot options account for most of its sets, on trusted labels only (a reviewed session, or a
 * set done from a workout step). Sessions matching none are skipped.
 */
export async function nextWorkout(
	db: D1Database,
	workouts: ProgramWorkout[],
): Promise<NextWorkout | undefined> {
	if (workouts.length === 0) return undefined;

	const workoutOf = new Map<string, string>();
	for (const workout of workouts) {
		for (const slot of workout.slots) {
			for (const option of [slot.exercise.id, ...slot.alternatives.map((a) => a.id)]) {
				workoutOf.set(option, workout.id);
			}
		}
	}

	const { results } = await db
		.prepare(
			"SELECT s.activity_id, s.logical_date, e.id AS exercise_id, " +
				"(SELECT w.id FROM program_workouts w WHERE w.garmin_workout_id = s.garmin_workout_id) " +
				"AS done_from " +
				"FROM strength_sets st " +
				"JOIN strength_sessions s ON s.activity_id = st.activity_id " +
				"JOIN exercises e ON e.garmin_category = st.garmin_category " +
				"AND e.garmin_exercise = st.garmin_exercise " +
				"WHERE s.reviewed_at IS NOT NULL OR st.wkt_step_index IS NOT NULL " +
				"ORDER BY s.start_gmt DESC, st.start_gmt LIMIT ?",
		)
		.bind(RECENT_SETS)
		.all<Row>();

	// Rows arrive newest session first, so the first session with a match decides.
	const first = { id: workouts[0].id, name: workouts[0].name };
	let current:
		| { activityId: number; date: string; doneFrom?: string; counts: Map<string, number> }
		| undefined;
	const decide = (): NextWorkout | undefined => {
		if (current === undefined || current.counts.size === 0) return undefined;
		const from = workouts.find((w) => w.id === current?.doneFrom);
		const done =
			from ??
			workouts.reduce((best, w) =>
				(current?.counts.get(w.id) ?? 0) > (current?.counts.get(best.id) ?? 0) ? w : best,
			);
		const next = workouts[(workouts.indexOf(done) + 1) % workouts.length];
		return {
			workout_id: next.id,
			name: next.name,
			after: { activity_id: current.activityId, logical_date: current.date, workout_id: done.id },
			...(from === undefined ? {} : { exact: true }),
		};
	};

	for (const row of results) {
		const activityId = Number(row.activity_id);
		if (current !== undefined && current.activityId !== activityId) {
			const decided = decide();
			if (decided !== undefined) return decided;
			current = undefined;
		}
		current ??= {
			activityId,
			date: String(row.logical_date),
			doneFrom: strOrNull(row.done_from),
			counts: new Map(),
		};
		const workoutId = workoutOf.get(String(row.exercise_id));
		if (workoutId !== undefined) {
			current.counts.set(workoutId, (current.counts.get(workoutId) ?? 0) + 1);
		}
	}
	return decide() ?? { workout_id: first.id, name: first.name };
}

export interface ExerciseSessionProgress {
	activity_id: number;
	logical_date: string;
	sets: StrengthSet[];
	/** The heaviest set's weight, or for an assisted exercise the least help used. */
	best_weight_lb?: number;
	total_reps?: number;
}

/**
 * One exercise across sessions in [startDate, endDate], oldest first. Only trusted labels count:
 * a reviewed session, or a set done from a workout step.
 */
export async function getExerciseProgress(
	db: D1Database,
	exerciseId: string,
	startDate: string,
	endDate: string,
): Promise<{ exercise: Exercise; sessions: ExerciseSessionProgress[] }> {
	const exercise = (await listExercises(db)).find((e) => e.id === exerciseId);
	if (exercise === undefined) throw new Error(`Exercise not found: ${exerciseId}`);

	const { results } = await db
		.prepare(
			"SELECT s.logical_date, st.* FROM strength_sets st " +
				"JOIN strength_sessions s ON s.activity_id = st.activity_id " +
				"WHERE st.garmin_category = ? AND st.garmin_exercise = ? " +
				"AND s.logical_date BETWEEN ? AND ? " +
				"AND (s.reviewed_at IS NOT NULL OR st.wkt_step_index IS NOT NULL) " +
				"ORDER BY s.start_gmt, st.start_gmt",
		)
		.bind(exercise.garmin_category, exercise.garmin_exercise, startDate, endDate)
		.all<Row>();

	const sessions: ExerciseSessionProgress[] = [];
	for (const row of results) {
		const activityId = Number(row.activity_id);
		let session = sessions[sessions.length - 1];
		if (session?.activity_id !== activityId) {
			session = { activity_id: activityId, logical_date: String(row.logical_date), sets: [] };
			sessions.push(session);
		}
		session.sets.push(setFromRow(row));
	}

	const pick = exercise.weight_kind === "assisted" ? Math.min : Math.max;
	for (const session of sessions) {
		const weights = session.sets.flatMap((s) => (s.weight_lb === undefined ? [] : [s.weight_lb]));
		const reps = session.sets.flatMap((s) => (s.reps === undefined ? [] : [s.reps]));
		if (weights.length > 0) session.best_weight_lb = pick(...weights);
		if (reps.length > 0) session.total_reps = reps.reduce((a, b) => a + b, 0);
	}
	return { exercise, sessions };
}

export interface NewExercise {
	name: string;
	garmin_category: string;
	garmin_exercise: string;
	weight_kind: WeightKind;
}

/** `Chest press machine` -> `chest_press_machine`. */
function slug(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
}

/** Add an exercise under an explicit Garmin name that no other exercise holds. */
export async function addExercise(db: D1Database, exercise: NewExercise): Promise<Exercise> {
	const name = exercise.name.trim();
	const id = slug(name);
	if (id === "") throw new Error("An exercise needs a name");
	if (!isGarminExercise(exercise.garmin_category, exercise.garmin_exercise)) {
		throw new Error(
			`Garmin has no exercise ${exercise.garmin_exercise} in category ${exercise.garmin_category}`,
		);
	}

	for (const existing of await listExercises(db)) {
		if (existing.id === id) throw new Error(`An exercise named ${existing.name} already exists`);
		if (
			existing.garmin_category === exercise.garmin_category &&
			existing.garmin_exercise === exercise.garmin_exercise
		) {
			throw new Error(
				`${existing.name} already uses ${exercise.garmin_category}/${exercise.garmin_exercise}; ` +
					"each exercise needs its own Garmin name",
			);
		}
	}

	const row = { ...exercise, id, name };
	await db
		.prepare(
			"INSERT INTO exercises (id, name, garmin_category, garmin_exercise, weight_kind) " +
				"VALUES (?, ?, ?, ?, ?)",
		)
		.bind(id, name, exercise.garmin_category, exercise.garmin_exercise, exercise.weight_kind)
		.run();
	return exerciseFromRow(row);
}

export interface SlotChange {
	workout_id: string;
	/** 1-based, as `ProgramSlot.slot`. */
	slot: number;
	/** Any listed exercise. One that is not yet an option of the slot becomes its last one. */
	exercise_id?: string;
	sets?: number;
	reps_min?: number;
	reps_max?: number;
}

/**
 * Change one slot's exercise, sets or rep range. Refused when a muscle the program trains
 * directly would be left with no direct slot.
 */
export async function updateSlot(db: D1Database, change: SlotChange): Promise<void> {
	const [workouts, exercises] = await Promise.all([getProgram(db), listExercises(db)]);
	const workout = workouts.find((w) => w.id === change.workout_id);
	if (workout === undefined) throw new Error(`No workout ${change.workout_id} in the program`);
	const slot = workout.slots.find((s) => s.slot === change.slot);
	if (slot === undefined) throw new Error(`${workout.name} has no slot ${change.slot}`);

	const sets = change.sets ?? slot.sets;
	const repsMin = change.reps_min ?? slot.reps_min;
	const repsMax = change.reps_max ?? slot.reps_max;
	if (!Number.isInteger(sets) || sets <= 0) throw new Error("Sets must be a whole number above 0");
	if (
		!Number.isInteger(repsMin) ||
		!Number.isInteger(repsMax) ||
		repsMin <= 0 ||
		repsMax < repsMin
	) {
		throw new Error(`Not a rep range: ${repsMin}-${repsMax}`);
	}

	const position = slot.slot - 1;
	const statements: D1PreparedStatement[] = [];
	let exercise = slot.exercise;
	if (change.exercise_id !== undefined && change.exercise_id !== slot.exercise.id) {
		const chosen = exercises.find((e) => e.id === change.exercise_id);
		if (chosen === undefined) throw new Error(`Exercise not found: ${change.exercise_id}`);
		exercise = chosen;

		const before = directMuscles(workouts);
		slot.exercise = chosen;
		const after = directMuscles(workouts);
		const lost = [...before].filter((m) => !after.has(m));
		if (lost.length > 0) {
			throw new Error(
				`Changing ${workout.name} slot ${slot.slot} to ${chosen.name} would leave ` +
					`${lost.join(", ")} with no direct work`,
			);
		}

		if (!slot.alternatives.some((a) => a.id === chosen.id)) {
			statements.push(
				db
					.prepare(
						"INSERT INTO program_slot_options (workout_id, position, rank, exercise_id) " +
							"SELECT ?, ?, COALESCE(MAX(rank), -1) + 1, ? FROM program_slot_options " +
							"WHERE workout_id = ? AND position = ?",
					)
					.bind(workout.id, position, chosen.id, workout.id, position),
			);
		}
	}

	statements.push(
		db
			.prepare(
				"UPDATE program_slots SET exercise_id = ?, sets = ?, reps_min = ?, reps_max = ? " +
					"WHERE workout_id = ? AND position = ?",
			)
			.bind(exercise.id, sets, repsMin, repsMax, workout.id, position),
	);
	await db.batch(statements);
}

export type WeightUnit = "lb" | "kg";

/**
 * Set an exercise's target weight by hand. The sync reads it as an event at this moment, so a
 * later session still moves the target on from it. Reaches the watch on the next run.
 */
export async function setExerciseTarget(
	db: D1Database,
	exerciseId: string,
	weight: number,
	unit: WeightUnit,
): Promise<void> {
	const exercise = (await listExercises(db)).find((e) => e.id === exerciseId);
	if (exercise === undefined) throw new Error(`Exercise not found: ${exerciseId}`);
	if (exercise.weight_kind === "bodyweight") {
		throw new Error(`${exercise.name} is a bodyweight exercise and has no weight target`);
	}
	if (!(weight > 0)) throw new Error("A target weight must be above 0");

	const grams = Math.round(weight * (unit === "lb" ? GRAMS_PER_LB : 1000));
	await db
		.prepare(
			"INSERT INTO exercise_target_overrides (exercise_id, weight_g, set_at) VALUES (?, ?, ?)",
		)
		.bind(exerciseId, grams, new Date().toISOString())
		.run();
}

const WATCH_UPDATES = "watch_updates";

/** Whether the sync may update the workouts on Garmin. Targets are worked out either way. */
export async function watchUpdatesOn(db: D1Database): Promise<boolean> {
	const { results } = await db
		.prepare("SELECT value FROM settings WHERE key = ?")
		.bind(WATCH_UPDATES)
		.all<Row>();
	return results[0]?.value === "on";
}

export async function setWatchUpdates(db: D1Database, on: boolean): Promise<void> {
	await db
		.prepare(
			"INSERT INTO settings (key, value) VALUES (?, ?) " +
				"ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		)
		.bind(WATCH_UPDATES, on ? "on" : "off")
		.run();
}

export const programSchema: TableSchema = {
	table: "exercises",
	purpose:
		"the wearer's exercises, each tied to one Garmin catalog name; a strength set belongs to the exercise whose (garmin_category, garmin_exercise) it carries",
	columns: [
		{ name: "id", type: "TEXT", note: "short slug; primary key" },
		{ name: "name", type: "TEXT", note: "what the wearer calls it" },
		{ name: "garmin_category", type: "TEXT" },
		{
			name: "garmin_exercise",
			type: "TEXT",
			note: "unique with garmin_category; join strength_sets on both",
		},
		{
			name: "weight_kind",
			type: "TEXT",
			note: "'added', 'bodyweight' or 'assisted'; assisted means the recorded weight is help, so lower is harder",
		},
	],
	children: [
		{
			table: "program_workouts",
			purpose: "the program's workouts; `position` is the rotation order",
			columns: [
				{ name: "id", type: "TEXT" },
				{ name: "name", type: "TEXT" },
				{ name: "position", type: "INTEGER" },
			],
		},
		{
			table: "program_slots",
			purpose: "one row per slot of a workout, with the exercise currently in use",
			columns: [
				{ name: "workout_id", type: "TEXT" },
				{ name: "position", type: "INTEGER", note: "0-based order within the workout" },
				{ name: "exercise_id", type: "TEXT", note: "FK to exercises" },
				{ name: "sets", type: "INTEGER" },
				{ name: "reps_min", type: "INTEGER" },
				{ name: "reps_max", type: "INTEGER" },
				{ name: "rest_kind", type: "TEXT", note: "'press' waits for the wearer; 'timed'" },
				{ name: "rest_s", type: "INTEGER", note: "used when rest_kind is 'timed'" },
				{ name: "warmup", type: "INTEGER", note: "1 = lighter sets first on the watch" },
				{
					name: "open_last_set",
					type: "INTEGER",
					note: "1 = last set for as many reps as possible",
				},
			],
		},
		{
			table: "program_slot_options",
			purpose: "a slot's exercises in order of preference; rank 0 is the main one",
			columns: [
				{ name: "workout_id", type: "TEXT" },
				{ name: "position", type: "INTEGER" },
				{ name: "rank", type: "INTEGER" },
				{ name: "exercise_id", type: "TEXT", note: "FK to exercises" },
			],
		},
		{
			table: "watch_targets",
			purpose:
				"each exercise's target as of the last sync run, written only by the sync and rewritten every run",
			columns: [
				{ name: "exercise_id", type: "TEXT", note: "FK to exercises; primary key" },
				{
					name: "base_weight_g",
					type: "REAL",
					note: "grams; what the rule arrived at; NULL if none",
				},
				{
					name: "weight_g",
					type: "REAL",
					note: "grams; what the watch shows, lighter after time away",
				},
				{ name: "reason", type: "TEXT" },
				{
					name: "flagged",
					type: "INTEGER",
					note: "1 = the last session could not be used as recorded",
				},
				{ name: "activity_id", type: "INTEGER", note: "the session the base was last read from" },
				{ name: "last_reps", type: "TEXT" },
				{ name: "last_weight_g", type: "REAL", note: "grams; the weight last_reps were done at" },
				{ name: "last_done", type: "TEXT", note: "UTC start of the last session that included it" },
				{ name: "computed_at", type: "TEXT" },
			],
		},
	],
	examples: [
		{
			question: "top weight per session for one exercise",
			sql: "SELECT s.logical_date, MAX(st.weight_g) / 453.59237 AS top_lb FROM strength_sets st JOIN strength_sessions s ON s.activity_id = st.activity_id JOIN exercises e ON e.garmin_category = st.garmin_category AND e.garmin_exercise = st.garmin_exercise WHERE e.id = 'barbell_bench_press' AND s.reviewed_at IS NOT NULL GROUP BY s.activity_id ORDER BY s.start_gmt",
		},
	],
};
