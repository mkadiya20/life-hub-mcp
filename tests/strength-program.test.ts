import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { catalog } from "@/catalog";
import { isGarminExercise } from "@/garmin-exercises";
import { registry } from "@/registry";
import { getStrengthSession } from "@/strength";
import {
	addExercise,
	getExerciseProgress,
	getProgram,
	listExercises,
	muscleCoverage,
	nextWorkout,
	setExerciseTarget,
	setWatchUpdates,
	updateSlot,
	watchUpdatesOn,
} from "@/strength-program";
import { STRENGTH_MIGRATIONS, sqliteD1 } from "./helpers/sqlite-d1";

let sqlite: DatabaseSync;
let db: D1Database;

beforeEach(() => {
	({ sqlite, db } = sqliteD1(STRENGTH_MIGRATIONS));
});

let clock = 0;

/** A session whose sets carry the given Garmin labels, one set per entry. */
function addSession(
	activityId: number,
	date: string,
	sets: { label: [string, string | null]; reps?: number; weightLb?: number; step?: number }[],
	{ reviewed = true, timeZone = "America/New_York" } = {},
) {
	sqlite
		.prepare(
			"INSERT INTO strength_sessions (activity_id, logical_date, start_gmt, time_zone, " +
				"logged_at, reviewed_at) VALUES (?, ?, ?, ?, 'x', ?)",
		)
		.run(activityId, date, `${date}T15:00:00+00:00`, timeZone, reviewed ? "2026-10-11" : null);
	for (const set of sets) {
		clock += 1;
		sqlite
			.prepare(
				"INSERT INTO strength_sets (activity_id, start_gmt, reps, weight_g, garmin_category, " +
					"garmin_exercise, wkt_step_index) VALUES (?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				activityId,
				`${date}T15:${String(clock % 60).padStart(2, "0")}:${String(clock).padStart(4, "0")}`,
				set.reps ?? 10,
				set.weightLb === undefined ? null : set.weightLb * 453.59237,
				set.label[0],
				set.label[1],
				set.step ?? null,
			);
	}
}

const BENCH: [string, string] = ["BENCH_PRESS", "BARBELL_BENCH_PRESS"];
const ROW: [string, string] = ["ROW", "SEATED_CABLE_ROW"];
const DEADLIFT: [string, string] = ["DEADLIFT", "BARBELL_DEADLIFT"];
const LEG_PRESS: [string, string] = ["SQUAT", "LEG_PRESS"];

describe("the seeded exercise list", () => {
	it("ties every exercise to a specific entry in Garmin's catalog", async () => {
		const exercises = await listExercises(db);

		expect(exercises).toHaveLength(36);
		for (const e of exercises) {
			expect(isGarminExercise(e.garmin_category, e.garmin_exercise), e.id).toBe(true);
			expect(e.primary_muscles.length, e.id).toBeGreaterThan(0);
		}
	});

	it("reads muscles from Garmin's catalog", async () => {
		const bench = (await listExercises(db)).find((e) => e.id === "barbell_bench_press");

		expect(bench?.primary_muscles).toEqual(["CHEST"]);
		expect(bench?.secondary_muscles).toEqual(["SHOULDERS", "TRICEPS"]);
	});

	it("refuses a second exercise on a Garmin name at the database", () => {
		expect(() =>
			sqlite.exec(
				"INSERT INTO exercises (id, name, garmin_category, garmin_exercise, weight_kind) " +
					"VALUES ('x', 'X', 'BENCH_PRESS', 'BARBELL_BENCH_PRESS', 'added')",
			),
		).toThrow(/UNIQUE/);
	});
});

describe("getProgram", () => {
	it("returns the workouts in rotation order with their slots in order", async () => {
		const [upper, lower] = await getProgram(db);

		expect([upper.id, lower.id]).toEqual(["upper", "lower"]);
		expect(upper.slots.map((s) => s.exercise.id)).toEqual([
			"barbell_bench_press",
			"barbell_shoulder_press",
			"seated_cable_row",
			"lat_pulldown",
			"dumbbell_lateral_raise",
			"barbell_curl",
			"triceps_pushdown",
		]);
		expect(lower.slots.map((s) => [s.slot, s.exercise.id, s.sets, s.reps_min, s.reps_max])).toEqual(
			[
				[1, "barbell_deadlift", 3, 5, 8],
				[2, "leg_press", 3, 8, 12],
				[3, "leg_curl", 2, 10, 15],
				[4, "standing_calf_raise", 2, 10, 20],
				[5, "ab_crunch_machine", 2, 10, 15],
			],
		);
	});

	it("lists a slot's alternatives in order, without the exercise in use", async () => {
		const [upper] = await getProgram(db);

		expect(upper.slots[0].is_main).toBe(true);
		expect(upper.slots[0].alternatives).toEqual([
			{ id: "dumbbell_bench_press", name: "Dumbbell bench press" },
			{ id: "smith_machine_bench_press", name: "Smith machine bench press" },
		]);
	});

	it("gives every alternative the primary muscles of its slot's main exercise", async () => {
		const exercises = new Map((await listExercises(db)).map((e) => [e.id, e]));

		for (const workout of await getProgram(db)) {
			for (const slot of workout.slots) {
				for (const alternative of slot.alternatives) {
					const shared = exercises
						.get(alternative.id)
						?.primary_muscles.filter((m) => slot.exercise.primary_muscles.includes(m));
					expect(shared?.length, `${slot.exercise.id} -> ${alternative.id}`).toBeGreaterThan(0);
				}
			}
		}
	});
});

describe("muscleCoverage", () => {
	it("counts weekly direct and indirect sets with sessions spread over the workouts", async () => {
		const coverage = new Map(
			muscleCoverage(await getProgram(db), 4).map((c) => [c.muscle, c] as const),
		);

		// Bench 3 sets, twice a week.
		expect(coverage.get("CHEST")).toMatchObject({ direct_sets: 6 });
		// Leg press 3 sets direct; deadlift 3 sets indirect.
		expect(coverage.get("QUADS")).toMatchObject({ direct_sets: 6, indirect_sets: 6 });
		// Deadlift 3 + leg curl 2.
		expect(coverage.get("HAMSTRINGS")).toMatchObject({ direct_sets: 10 });
		// Pushdown 2 direct; bench 3 + shoulder press 2 indirect.
		expect(coverage.get("TRICEPS")).toMatchObject({ direct_sets: 4, indirect_sets: 10 });
	});

	it("trains every major muscle group directly", async () => {
		const direct = muscleCoverage(await getProgram(db), 4)
			.filter((c) => c.direct_sets > 0)
			.map((c) => c.muscle);

		expect(direct).toEqual(
			expect.arrayContaining([
				"ABS",
				"BICEPS",
				"CALVES",
				"CHEST",
				"HAMSTRINGS",
				"LATS",
				"LOWER_BACK",
				"QUADS",
				"SHOULDERS",
				"TRAPS",
				"TRICEPS",
			]),
		);
	});

	it("scales with sessions per week", async () => {
		const chest = (n: number, workouts: Awaited<ReturnType<typeof getProgram>>) =>
			muscleCoverage(workouts, n).find((c) => c.muscle === "CHEST")?.direct_sets;
		const workouts = await getProgram(db);

		expect(chest(2, workouts)).toBe(3);
		expect(chest(3, workouts)).toBe(4.5);
	});
});

describe("nextWorkout", () => {
	it("starts the rotation when no session matches", async () => {
		expect(await nextWorkout(db, await getProgram(db))).toEqual({
			workout_id: "upper",
			name: "Upper",
		});
	});

	it("names the workout after the most recent session's", async () => {
		addSession(1, "2026-10-01", [{ label: DEADLIFT }, { label: LEG_PRESS }]);
		addSession(2, "2026-10-03", [{ label: BENCH }, { label: ROW }]);

		expect(await nextWorkout(db, await getProgram(db))).toEqual({
			workout_id: "lower",
			name: "Lower",
			after: { activity_id: 2, logical_date: "2026-10-03", workout_id: "upper" },
		});
	});

	it("wraps round to the first workout", async () => {
		addSession(1, "2026-10-03", [{ label: DEADLIFT }]);

		expect((await nextWorkout(db, await getProgram(db)))?.workout_id).toBe("upper");
	});

	it("goes by where most of a mixed session's sets belong", async () => {
		addSession(1, "2026-10-03", [{ label: BENCH }, { label: DEADLIFT }, { label: LEG_PRESS }]);

		expect((await nextWorkout(db, await getProgram(db)))?.after?.workout_id).toBe("lower");
	});

	it("counts a set done as one of a slot's alternatives", async () => {
		addSession(1, "2026-10-03", [{ label: ["DEADLIFT", "ROMANIAN_DEADLIFT"] }]);

		expect((await nextWorkout(db, await getProgram(db)))?.after?.workout_id).toBe("lower");
	});

	it("skips a session that matches no workout", async () => {
		addSession(1, "2026-10-01", [{ label: BENCH }]);
		addSession(2, "2026-10-03", [{ label: ["FLYE", "DUMBBELL_FLYE"] }, { label: ["CURL", null] }]);

		expect((await nextWorkout(db, await getProgram(db)))?.after?.activity_id).toBe(1);
	});

	it("ignores the watch's guesses in an unreviewed session, but not its workout steps", async () => {
		addSession(1, "2026-10-01", [{ label: DEADLIFT }]);
		addSession(2, "2026-10-03", [{ label: BENCH }], { reviewed: false });
		expect((await nextWorkout(db, await getProgram(db)))?.after?.activity_id).toBe(1);

		addSession(3, "2026-10-05", [{ label: BENCH, step: 0 }], { reviewed: false });
		expect((await nextWorkout(db, await getProgram(db)))?.after?.activity_id).toBe(3);
	});
});

describe("getExerciseProgress", () => {
	it("returns one exercise's sets per session, oldest first, with the best weight", async () => {
		addSession(2, "2026-10-03", [
			{ label: BENCH, reps: 10, weightLb: 95 },
			{ label: BENCH, reps: 8, weightLb: 100 },
			{ label: ROW, reps: 12, weightLb: 80 },
		]);
		addSession(1, "2026-10-01", [{ label: BENCH, reps: 9, weightLb: 95 }]);

		const { exercise, sessions } = await getExerciseProgress(
			db,
			"barbell_bench_press",
			"2026-10-01",
			"2026-10-31",
		);

		expect(exercise.name).toBe("Barbell bench press");
		expect(
			sessions.map((s) => [s.logical_date, s.sets.length, s.best_weight_lb, s.total_reps]),
		).toEqual([
			["2026-10-01", 1, 95, 9],
			["2026-10-03", 2, 100, 18],
		]);
	});

	it("takes the least help as the best set of an assisted exercise", async () => {
		const dip: [string, string] = ["TRICEPS_EXTENSION", "BODY_WEIGHT_DIP"];
		addSession(1, "2026-10-01", [
			{ label: dip, weightLb: 30 },
			{ label: dip, weightLb: 20 },
		]);

		const { sessions } = await getExerciseProgress(db, "assisted_dip", "2026-10-01", "2026-10-01");

		expect(sessions[0].best_weight_lb).toBe(20);
	});

	it("leaves the best weight off when no set recorded one", async () => {
		addSession(1, "2026-10-01", [{ label: ["PULL_UP", "PULL_UP"], reps: 6 }]);

		const { sessions } = await getExerciseProgress(db, "pull_up", "2026-10-01", "2026-10-01");

		expect(sessions[0]).not.toHaveProperty("best_weight_lb");
		expect(sessions[0].total_reps).toBe(6);
	});

	it("respects the date range and leaves out untrusted labels", async () => {
		addSession(1, "2026-09-30", [{ label: BENCH }]);
		addSession(2, "2026-10-02", [{ label: BENCH }], { reviewed: false });
		addSession(3, "2026-10-03", [{ label: BENCH, step: 0 }], { reviewed: false });

		const { sessions } = await getExerciseProgress(
			db,
			"barbell_bench_press",
			"2026-10-01",
			"2026-10-31",
		);

		expect(sessions.map((s) => s.activity_id)).toEqual([3]);
	});

	it("rejects an exercise that is not on the list", async () => {
		await expect(getExerciseProgress(db, "nope", "2026-10-01", "2026-10-31")).rejects.toThrow(
			"Exercise not found: nope",
		);
	});
});

describe("addExercise", () => {
	const chestPress = {
		name: "Chest press machine",
		garmin_category: "BENCH_PRESS",
		garmin_exercise: "NEUTRAL_GRIP_DUMBBELL_BENCH_PRESS",
		weight_kind: "added" as const,
	};

	it("adds a row with an id made from its name and Garmin's muscles", async () => {
		const added = await addExercise(db, chestPress);

		expect(added).toMatchObject({ id: "chest_press_machine", primary_muscles: ["CHEST"] });
		expect((await listExercises(db)).map((e) => e.id)).toContain("chest_press_machine");
	});

	it.each([
		[
			"a name outside Garmin's catalog",
			{ garmin_exercise: "CHEST_PRESS_MACHINE" },
			"Garmin has no",
		],
		[
			"a Garmin name another exercise holds",
			{ garmin_exercise: "BARBELL_BENCH_PRESS" },
			"already uses",
		],
		["a name already on the list", { name: "Barbell Bench Press" }, "already exists"],
		["an empty name", { name: "  " }, "needs a name"],
	])("refuses %s", async (_case, over, message) => {
		await expect(addExercise(db, { ...chestPress, ...over })).rejects.toThrow(message);
		expect(await listExercises(db)).toHaveLength(36);
	});
});

describe("updateSlot", () => {
	const slot = async (workoutId: string, n: number) =>
		(await getProgram(db)).find((w) => w.id === workoutId)?.slots[n - 1];

	it("moves a slot onto an alternative and keeps the main one as an option", async () => {
		await updateSlot(db, { workout_id: "upper", slot: 3, exercise_id: "dumbbell_row" });

		const row = await slot("upper", 3);
		expect(row?.exercise.id).toBe("dumbbell_row");
		expect(row?.is_main).toBe(false);
		expect(row?.alternatives.map((a) => a.id)).toEqual(["seated_cable_row", "barbell_row"]);
	});

	it("moves back the same way", async () => {
		await updateSlot(db, { workout_id: "upper", slot: 3, exercise_id: "dumbbell_row" });
		await updateSlot(db, { workout_id: "upper", slot: 3, exercise_id: "seated_cable_row" });

		expect(await slot("upper", 3)).toMatchObject({ is_main: true });
		expect(sqlite.prepare("SELECT COUNT(*) AS n FROM program_slot_options").get()).toEqual({
			n: 35,
		});
	});

	it("adds an exercise from outside the slot as its last option", async () => {
		await updateSlot(db, { workout_id: "upper", slot: 4, exercise_id: "barbell_row" });

		const pulldown = await slot("upper", 4);
		expect(pulldown?.exercise.id).toBe("barbell_row");
		expect(pulldown?.alternatives.map((a) => a.id)).toEqual([
			"lat_pulldown",
			"close_grip_lat_pulldown",
			"pull_up",
		]);
	});

	it("changes sets and the rep range and nothing else", async () => {
		await updateSlot(db, { workout_id: "lower", slot: 2, sets: 4, reps_max: 15 });

		expect(await slot("lower", 2)).toMatchObject({
			exercise: { id: "leg_press" },
			sets: 4,
			reps_min: 8,
			reps_max: 15,
		});
	});

	it("refuses a change that leaves a muscle with no direct work", async () => {
		await expect(
			updateSlot(db, { workout_id: "lower", slot: 4, exercise_id: "leg_curl" }),
		).rejects.toThrow("would leave CALVES with no direct work");

		expect((await slot("lower", 4))?.exercise.id).toBe("standing_calf_raise");
	});

	it("allows a change when another slot still covers the muscle", async () => {
		// Hamstrings stay covered by the deadlift.
		await updateSlot(db, { workout_id: "lower", slot: 3, exercise_id: "seated_calf_raise" });

		expect((await slot("lower", 3))?.exercise.id).toBe("seated_calf_raise");
	});

	it.each([
		["an unknown workout", { workout_id: "push", slot: 1 }, "No workout push"],
		["an unknown slot", { workout_id: "upper", slot: 9 }, "has no slot 9"],
		["an unknown exercise", { workout_id: "upper", slot: 1, exercise_id: "nope" }, "not found"],
		["zero sets", { workout_id: "upper", slot: 1, sets: 0 }, "Sets"],
		["an inverted rep range", { workout_id: "upper", slot: 1, reps_min: 12 }, "Not a rep range"],
	])("refuses %s", async (_case, change, message) => {
		const before = JSON.stringify(await getProgram(db));

		await expect(updateSlot(db, change)).rejects.toThrow(message);
		expect(JSON.stringify(await getProgram(db))).toBe(before);
	});
});

describe("a session read against the exercise list", () => {
	it("carries the wearer's name where the label is on the list", async () => {
		addSession(1, "2026-10-01", [
			{ label: ["CRUNCH", "WEIGHTED_CRUNCH"] },
			{ label: ["CRUNCH", null] },
		]);

		const session = await getStrengthSession(db, 1);

		expect(session?.exercises.map((e) => e.name)).toEqual(["Ab crunch machine", undefined]);
	});
});

describe("the label tidy migration", () => {
	it("moves the three category-only labels in reviewed sessions and spares the rest", async () => {
		addSession(1, "2026-08-03", [
			{ label: ["SHOULDER_PRESS", null] },
			{ label: ["LATERAL_RAISE", null] },
			{ label: ["CRUNCH", null] },
			{ label: ["CURL", null] },
		]);
		addSession(
			2,
			"2026-09-22",
			[{ label: ["CRUNCH", null] }, { label: ["SHOULDER_PRESS", null] }],
			{
				timeZone: "Asia/Kolkata",
			},
		);
		addSession(3, "2026-09-30", [{ label: ["LATERAL_RAISE", null] }], { reviewed: false });

		const { readFileSync } = await import("node:fs");
		sqlite.exec(readFileSync("migrations/0011_strength_label_tidy.sql", "utf8"));

		expect(
			sqlite
				.prepare(
					"SELECT activity_id, garmin_category, garmin_exercise FROM strength_sets " +
						"ORDER BY activity_id, garmin_category",
				)
				.all(),
		).toEqual([
			{ activity_id: 1, garmin_category: "CRUNCH", garmin_exercise: "WEIGHTED_CRUNCH" },
			{ activity_id: 1, garmin_category: "CURL", garmin_exercise: null },
			{
				activity_id: 1,
				garmin_category: "LATERAL_RAISE",
				garmin_exercise: "DUMBBELL_LATERAL_RAISE",
			},
			{
				activity_id: 1,
				garmin_category: "SHOULDER_PRESS",
				garmin_exercise: "BARBELL_SHOULDER_PRESS",
			},
			{ activity_id: 2, garmin_category: "CRUNCH", garmin_exercise: null },
			{
				activity_id: 2,
				garmin_category: "SHOULDER_PRESS",
				garmin_exercise: "BARBELL_SHOULDER_PRESS",
			},
			{ activity_id: 3, garmin_category: "LATERAL_RAISE", garmin_exercise: null },
		]);
	});
});

describe("what the sync published", () => {
	const upperSlot = async (n: number) => (await getProgram(db))[0].slots[n - 1];

	it("shows how each slot is laid out on the watch", async () => {
		const [upper, lower] = await getProgram(db);

		expect(upper.slots.map((s) => s.rest)).toEqual([
			"press",
			"press",
			"timed",
			"timed",
			"timed",
			"timed",
			"timed",
		]);
		expect(upper.slots.filter((s) => s.warmup).map((s) => s.exercise.id)).toEqual([
			"barbell_bench_press",
		]);
		expect(lower.slots.filter((s) => s.open_last_set).map((s) => s.exercise.id)).toEqual([
			"leg_curl",
			"standing_calf_raise",
			"ab_crunch_machine",
		]);
	});

	it("has no target and is not on the watch before the sync has run", async () => {
		const [upper] = await getProgram(db);

		expect(upper.slots[0]).not.toHaveProperty("target");
		expect(upper.watch).toEqual({ on_watch: false });
	});

	it("shows a slot's target in pounds with its reason", async () => {
		sqlite.exec(
			"INSERT INTO watch_targets (exercise_id, base_weight_g, weight_g, reason, flagged, " +
				"activity_id, last_reps, last_weight_g, last_done, computed_at) VALUES " +
				"('barbell_bench_press', 40823.3, 31751.5, 'history', 0, 7, '10/9', 40823.3, " +
				"'2026-09-23T10:00:00+00:00', 'x')",
		);

		expect((await upperSlot(1)).target).toEqual({
			weight_lb: 70,
			base_lb: 90,
			reason: "history",
			flagged: false,
			last_reps: "10/9",
			last_weight_lb: 90,
			last_done: "2026-09-23T10:00:00+00:00",
		});
	});

	it("shows a target with no weight yet, and a flag", async () => {
		sqlite.exec(
			"INSERT INTO watch_targets (exercise_id, reason, flagged, computed_at) " +
				"VALUES ('barbell_bench_press', 'missing_weight', 1, 'x')",
		);

		expect((await upperSlot(1)).target).toEqual({ reason: "missing_weight", flagged: true });
	});

	it("follows the slot onto an alternative, which has its own target", async () => {
		sqlite.exec(
			"INSERT INTO watch_targets (exercise_id, weight_g, reason, flagged, computed_at) " +
				"VALUES ('dumbbell_row', 18143.7, 'manual', 0, 'x')",
		);
		await updateSlot(db, { workout_id: "upper", slot: 3, exercise_id: "dumbbell_row" });

		expect((await upperSlot(3)).target?.weight_lb).toBe(40);
	});

	it("reports a failed update beside the last good one", async () => {
		sqlite.exec(
			"UPDATE program_workouts SET garmin_workout_id = 9001, published_at = 'p', " +
				"publish_error = 'RuntimeError: no', publish_failed_at = 'f' WHERE id = 'upper'",
		);

		expect((await getProgram(db))[0].watch).toEqual({
			on_watch: true,
			published_at: "p",
			publish_error: "RuntimeError: no",
			publish_failed_at: "f",
		});
	});
});

describe("nextWorkout from a watch workout", () => {
	it("is exact when the last session was done from one, whatever its sets look like", async () => {
		sqlite.exec("UPDATE program_workouts SET garmin_workout_id = 9002 WHERE id = 'lower'");
		addSession(1, "2026-10-01", [{ label: BENCH }, { label: ROW }]);
		// Mostly upper exercises by label, but done from the Lower workout.
		addSession(
			2,
			"2026-10-03",
			[
				{ label: BENCH, step: 0 },
				{ label: DEADLIFT, step: 3 },
			],
			{
				reviewed: false,
			},
		);
		sqlite.exec("UPDATE strength_sessions SET garmin_workout_id = 9002 WHERE activity_id = 2");

		expect(await nextWorkout(db, await getProgram(db))).toEqual({
			workout_id: "upper",
			name: "Upper",
			after: { activity_id: 2, logical_date: "2026-10-03", workout_id: "lower" },
			exact: true,
		});
	});

	it("is not marked exact for a session done from some other workout", async () => {
		addSession(1, "2026-10-03", [{ label: DEADLIFT }]);
		sqlite.exec("UPDATE strength_sessions SET garmin_workout_id = 5 WHERE activity_id = 1");

		expect(await nextWorkout(db, await getProgram(db))).not.toHaveProperty("exact");
	});
});

describe("setExerciseTarget", () => {
	const overrides = () =>
		sqlite.prepare("SELECT exercise_id, weight_g FROM exercise_target_overrides").all();

	it("records the weight in grams from either unit, as a new event each time", async () => {
		await setExerciseTarget(db, "barbell_bench_press", 85, "lb");
		await setExerciseTarget(db, "barbell_bench_press", 40, "kg");

		expect(overrides()).toEqual([
			{ exercise_id: "barbell_bench_press", weight_g: 38555 },
			{ exercise_id: "barbell_bench_press", weight_g: 40000 },
		]);
	});

	it.each([
		["an unknown exercise", "nope", 50, "not found"],
		["a bodyweight exercise", "pull_up", 50, "bodyweight"],
		["a weight of zero", "barbell_bench_press", 0, "above 0"],
	])("refuses %s", async (_case, id, weight, message) => {
		await expect(setExerciseTarget(db, id, weight, "lb")).rejects.toThrow(message);
		expect(overrides()).toEqual([]);
	});
});

describe("the watch update switch", () => {
	it("starts off, and turns on and off", async () => {
		expect(await watchUpdatesOn(db)).toBe(false);

		await setWatchUpdates(db, true);
		expect(await watchUpdatesOn(db)).toBe(true);

		await setWatchUpdates(db, false);
		expect(await watchUpdatesOn(db)).toBe(false);
		expect(sqlite.prepare("SELECT COUNT(*) AS n FROM settings").get()).toEqual({ n: 1 });
	});
});

describe("where the program is registered", () => {
	it("appears in the catalog as reference data with its tables", () => {
		const entry = catalog.find((e) => e.schema.table === "exercises");

		expect(entry?.kind).toBe("reference");
		expect(entry?.schema.children?.map((c) => c.table)).toEqual([
			"program_workouts",
			"program_slots",
			"program_slot_options",
			"watch_targets",
		]);
	});

	it("stays out of the adapter registry", () => {
		expect(Object.values(registry).map((a) => a.schema.table)).not.toContain("exercises");
	});
});
