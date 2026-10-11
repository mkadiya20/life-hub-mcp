import { describe, expect, it } from "vitest";
import { catalog } from "@/catalog";
import { registry } from "@/registry";
import type { Row } from "@/rows";
import { getStrengthSessions, groupExercises, strengthSessionFromRows } from "@/strength";

/** A session as the sync writes it: done from a workout, self-evaluation answered. */
const sessionRow: Row = {
	activity_id: 24555510933,
	logical_date: "2026-09-30",
	start_gmt: "2026-09-30T14:32:03+00:00",
	start_local: "2026-09-30T20:02:03",
	time_zone: "Asia/Kolkata",
	name: "Push",
	duration_s: 2196.8,
	avg_hr: 117,
	max_hr: 149,
	calories: 246,
	garmin_workout_id: 1709350172,
	feel: 75,
	effort: 30,
	logged_at: "2026-10-01T18:00:00+00:00",
	source: "garmin",
};

const setRow = (over: Row = {}): Row => ({
	activity_id: 24555510933,
	start_gmt: "2026-09-30T14:32:03+00:00",
	duration_s: 60,
	rest_after_s: 150,
	reps: 12,
	weight_g: 22687,
	garmin_category: "BENCH_PRESS",
	garmin_exercise: "DUMBBELL_BENCH_PRESS",
	garmin_probability: 99.6,
	wkt_step_index: 0,
	...over,
});

describe("groupExercises", () => {
	it("gives the weight in both units, from grams", () => {
		const [exercise] = groupExercises([setRow()]);

		expect(exercise.sets[0]).toEqual({
			set_id: "2026-09-30T14:32:03+00:00",
			reps: 12,
			weight_kg: 22.69,
			weight_lb: 50,
			duration_s: 60,
			rest_after_s: 150,
		});
	});

	it("groups consecutive sets with the same label into one exercise", () => {
		const exercises = groupExercises([
			setRow({ reps: 12 }),
			setRow({ reps: 10 }),
			setRow({ reps: 8 }),
			setRow({ garmin_category: "LATERAL_RAISE", garmin_exercise: null, weight_g: 4540 }),
		]);

		expect(exercises.map((e) => [e.category, e.set_count])).toEqual([
			["BENCH_PRESS", 3],
			["LATERAL_RAISE", 1],
		]);
		expect(exercises[0].total_reps).toBe(30);
		expect(exercises[1]).not.toHaveProperty("exercise");
	});

	it("starts a new exercise when a label comes back later", () => {
		const exercises = groupExercises([
			setRow(),
			setRow({ garmin_category: "CURL", garmin_exercise: null }),
			setRow(),
		]);

		expect(exercises.map((e) => e.category)).toEqual(["BENCH_PRESS", "CURL", "BENCH_PRESS"]);
	});

	it("marks a label from a workout step as exact and any other as detected", () => {
		const exercises = groupExercises([
			setRow({ wkt_step_index: 0 }),
			setRow({ wkt_step_index: null }),
		]);

		expect(exercises.map((e) => e.label_source)).toEqual(["workout", "detected"]);
	});

	it("reads a guessed label as confirmed once the session is reviewed", () => {
		const exercises = groupExercises(
			[setRow({ wkt_step_index: 0 }), setRow({ wkt_step_index: null })],
			true,
		);

		expect(exercises.map((e) => e.label_source)).toEqual(["workout", "confirmed"]);
	});

	it("adds the wearer's name for a label on the exercise list, and none otherwise", () => {
		const names = new Map([["BENCH_PRESS/DUMBBELL_BENCH_PRESS", "Dumbbell bench press"]]);
		const exercises = groupExercises(
			[setRow(), setRow({ garmin_category: "CURL", garmin_exercise: null })],
			false,
			names,
		);

		expect(exercises[0].name).toBe("Dumbbell bench press");
		expect(exercises[1]).not.toHaveProperty("name");
	});

	it("keeps Garmin's UNKNOWN rather than inventing a label", () => {
		const [exercise] = groupExercises([
			setRow({ garmin_category: "UNKNOWN", garmin_exercise: null, wkt_step_index: null }),
		]);

		expect(exercise.category).toBe("UNKNOWN");
		expect(exercise.label_source).toBe("detected");
	});

	it("reads a NULL weight as absent, never as zero", () => {
		const [exercise] = groupExercises([setRow({ weight_g: null, reps: 10 })]);

		expect(exercise.sets[0]).not.toHaveProperty("weight_kg");
		expect(exercise.sets[0]).not.toHaveProperty("weight_lb");
		expect(exercise).not.toHaveProperty("volume_kg");
		expect(exercise.total_reps).toBe(10);
	});

	it("sums volume over the sets that have both reps and weight", () => {
		const [exercise] = groupExercises([
			setRow({ reps: 10, weight_g: 20000 }),
			setRow({ reps: 8, weight_g: 20000 }),
			setRow({ reps: null, weight_g: 20000 }),
			setRow({ reps: 5, weight_g: null }),
		]);

		expect(exercise.volume_kg).toBe(360);
		expect(exercise.total_reps).toBe(23);
		expect(exercise.set_count).toBe(4);
	});

	it("omits totals when no set recorded reps", () => {
		const [exercise] = groupExercises([setRow({ reps: null, weight_g: null })]);

		expect(exercise).not.toHaveProperty("total_reps");
		expect(exercise.set_count).toBe(1);
	});
});

describe("strengthSessionFromRows", () => {
	it("maps a session done from a workout", () => {
		expect(strengthSessionFromRows(sessionRow, [setRow()])).toEqual({
			activity_id: 24555510933,
			logical_date: "2026-09-30",
			start_gmt: "2026-09-30T14:32:03+00:00",
			start_local: "2026-09-30T20:02:03",
			time_zone: "Asia/Kolkata",
			name: "Push",
			duration_s: 2196.8,
			avg_hr: 117,
			max_hr: 149,
			calories: 246,
			from_workout: true,
			feel: 75,
			effort: 3,
			reviewed: false,
			needs_review: false,
			exercises: [
				{
					category: "BENCH_PRESS",
					exercise: "DUMBBELL_BENCH_PRESS",
					label_source: "workout",
					sets: [
						{
							set_id: "2026-09-30T14:32:03+00:00",
							reps: 12,
							weight_kg: 22.69,
							weight_lb: 50,
							duration_s: 60,
							rest_after_s: 150,
						},
					],
					set_count: 1,
					total_reps: 12,
					volume_kg: 272.3,
				},
			],
			set_count: 1,
			total_reps: 12,
		});
	});

	it("leaves unanswered and unmeasured fields off instead of reporting zero", () => {
		const session = strengthSessionFromRows(
			{
				...sessionRow,
				garmin_workout_id: null,
				feel: null,
				effort: null,
				avg_hr: null,
				time_zone: null,
			},
			[],
		);

		expect(session.from_workout).toBe(false);
		for (const field of ["feel", "effort", "avg_hr", "time_zone", "total_reps"]) {
			expect(session).not.toHaveProperty(field);
		}
		expect(session.exercises).toEqual([]);
		expect(session.set_count).toBe(0);
	});

	it("needs review while any label is the watch's guess", () => {
		const session = strengthSessionFromRows(sessionRow, [
			setRow(),
			setRow({ wkt_step_index: null }),
		]);

		expect(session.needs_review).toBe(true);
		expect(session.reviewed).toBe(false);
	});

	it("stops needing review, and carries its note, once reviewed", () => {
		const session = strengthSessionFromRows(
			{ ...sessionRow, reviewed_at: "2026-10-02T00:00:00.000Z", note: "shoulder felt off" },
			[setRow({ wkt_step_index: null })],
		);

		expect(session.reviewed).toBe(true);
		expect(session.needs_review).toBe(false);
		expect(session.note).toBe("shoulder felt off");
		expect(session.exercises[0].label_source).toBe("confirmed");
		expect(session).not.toHaveProperty("reviewed_at");
	});

	it("does not expose sync provenance", () => {
		const session = strengthSessionFromRows(sessionRow, []);

		expect(session).not.toHaveProperty("logged_at");
		expect(session).not.toHaveProperty("source");
		expect(session).not.toHaveProperty("garmin_workout_id");
	});
});

/** Dispatches by table so the reads getStrengthSessions makes can resolve in any order. */
function fakeDb(rows: { sessions: Row[]; sets: Row[] }) {
	const bound: unknown[][] = [];
	const db = {
		prepare(sql: string) {
			if (sql.includes("FROM exercises")) return { all: () => Promise.resolve({ results: [] }) };
			const results = sql.includes("FROM strength_sets") ? rows.sets : rows.sessions;
			return {
				bind: (...params: unknown[]) => {
					bound.push(params);
					return { all: () => Promise.resolve({ results }) };
				},
			};
		},
	};
	return { db: db as unknown as D1Database, bound };
}

describe("getStrengthSessions", () => {
	it("attaches each session's own sets and bounds both reads by the date range", async () => {
		const { db, bound } = fakeDb({
			sessions: [
				{ ...sessionRow, activity_id: 1, start_gmt: "2026-09-29T14:00:00+00:00" },
				{ ...sessionRow, activity_id: 2 },
			],
			sets: [
				setRow({ activity_id: 1, reps: 5 }),
				setRow({ activity_id: 2, reps: 12 }),
				setRow({ activity_id: 2, reps: 10 }),
			],
		});

		const sessions = await getStrengthSessions(db, "2026-09-29", "2026-09-30");

		expect(sessions.map((s) => [s.activity_id, s.set_count, s.total_reps])).toEqual([
			[1, 1, 5],
			[2, 2, 22],
		]);
		expect(bound).toEqual([
			["2026-09-29", "2026-09-30"],
			["2026-09-29", "2026-09-30"],
		]);
	});

	it("can return only the sessions waiting for a review", async () => {
		const { db } = fakeDb({
			sessions: [
				{ ...sessionRow, activity_id: 1 },
				{ ...sessionRow, activity_id: 2 },
				{ ...sessionRow, activity_id: 3, reviewed_at: "2026-10-02T00:00:00.000Z" },
			],
			sets: [
				setRow({ activity_id: 1 }),
				setRow({ activity_id: 2, wkt_step_index: null }),
				setRow({ activity_id: 3, wkt_step_index: null }),
			],
		});

		const waiting = await getStrengthSessions(db, "2026-09-30", "2026-09-30", true);

		expect(waiting.map((s) => s.activity_id)).toEqual([2]);
	});

	it("returns a session that has no sets", async () => {
		const { db } = fakeDb({ sessions: [sessionRow], sets: [] });

		const [session] = await getStrengthSessions(db, "2026-09-30", "2026-09-30");

		expect(session.exercises).toEqual([]);
	});

	it("returns nothing for a range with no sessions", async () => {
		const { db } = fakeDb({ sessions: [], sets: [] });

		expect(await getStrengthSessions(db, "2026-01-01", "2026-01-02")).toEqual([]);
	});
});

describe("where strength sessions are registered", () => {
	it("appears in the catalog as a synced kind", () => {
		const entry = catalog.find((e) => e.schema.table === "strength_sessions");

		expect(entry?.kind).toBe("synced");
		expect(entry?.schema.children?.map((c) => c.table)).toEqual(["strength_sets"]);
	});

	it("stays out of the adapter registry, so get_entries and delete_entry cannot reach it", () => {
		const tables = Object.values(registry).map((a) => a.schema.table);

		expect(tables).not.toContain("strength_sessions");
		expect(tables).not.toContain("strength_sets");
	});
});
