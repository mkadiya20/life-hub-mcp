import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { getStrengthSession, reopenStrengthSession, reviewStrengthSession } from "@/strength";

/**
 * The review writes, run against SQLite with the migrations applied: the statements are what
 * can be wrong here, and a fake that records them would not notice.
 */
function sqliteD1(sqlite: DatabaseSync): D1Database {
	const prepare = (sql: string) => ({
		bind: (...params: SQLInputValue[]) => ({
			all: () => Promise.resolve({ results: sqlite.prepare(sql).all(...params) }),
			run: () => {
				const { changes } = sqlite.prepare(sql).run(...params);
				return Promise.resolve({ meta: { changes: Number(changes) } });
			},
		}),
	});
	const batch = async (statements: { run: () => Promise<unknown> }[]) => {
		sqlite.exec("BEGIN");
		try {
			const results = [];
			for (const statement of statements) results.push(await statement.run());
			sqlite.exec("COMMIT");
			return results;
		} catch (error) {
			sqlite.exec("ROLLBACK");
			throw error;
		}
	};
	return { prepare, batch } as unknown as D1Database;
}

const SESSION = 24555510933;
const A = "2026-09-30T14:32:03+00:00";
const B = "2026-09-30T14:36:35+00:00";
const C = "2026-09-30T14:40:15+00:00";

let sqlite: DatabaseSync;
let db: D1Database;

function addSession(activityId: number, sets: string[]) {
	sqlite
		.prepare(
			"INSERT INTO strength_sessions (activity_id, logical_date, start_gmt, logged_at) " +
				"VALUES (?, '2026-09-30', ?, '2026-10-01T00:00:00+00:00')",
		)
		.run(activityId, A);
	for (const start of sets) {
		sqlite
			.prepare(
				"INSERT INTO strength_sets (activity_id, start_gmt, reps, weight_g, garmin_category, " +
					"garmin_exercise, garmin_probability) VALUES (?, ?, 12, 22687, 'UNKNOWN', NULL, 41.5)",
			)
			.run(activityId, start);
	}
}

const stored = (sql: string, ...params: SQLInputValue[]) => sqlite.prepare(sql).all(...params);

beforeEach(() => {
	sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON");
	for (const migration of ["0008_strength.sql", "0009_strength_review.sql"]) {
		sqlite.exec(readFileSync(`migrations/${migration}`, "utf8"));
	}
	db = sqliteD1(sqlite);
	addSession(SESSION, [A, B, C]);
});

describe("reviewStrengthSession", () => {
	it("renames the sets a correction names and leaves the rest", async () => {
		await reviewStrengthSession(db, SESSION, {
			corrections: [{ set_ids: [A, B], category: "ROW", exercise: "SEATED_CABLE_ROW" }],
		});

		expect(
			stored(
				"SELECT start_gmt, garmin_category, garmin_exercise, garmin_probability, reps " +
					"FROM strength_sets ORDER BY start_gmt",
			),
		).toEqual([
			{
				start_gmt: A,
				garmin_category: "ROW",
				garmin_exercise: "SEATED_CABLE_ROW",
				garmin_probability: null,
				reps: 12,
			},
			{
				start_gmt: B,
				garmin_category: "ROW",
				garmin_exercise: "SEATED_CABLE_ROW",
				garmin_probability: null,
				reps: 12,
			},
			{
				start_gmt: C,
				garmin_category: "UNKNOWN",
				garmin_exercise: null,
				garmin_probability: 41.5,
				reps: 12,
			},
		]);
	});

	it("accepts a category alone as the label", async () => {
		sqlite.exec("UPDATE strength_sets SET garmin_exercise = 'BARBELL_DEADLIFT'");

		await reviewStrengthSession(db, SESSION, {
			corrections: [{ set_ids: [A], category: "CURL" }],
		});

		expect(
			stored("SELECT garmin_category, garmin_exercise FROM strength_sets WHERE start_gmt = ?", A),
		).toEqual([{ garmin_category: "CURL", garmin_exercise: null }]);
	});

	it("corrects reps and stores a weight in grams from either unit", async () => {
		await reviewStrengthSession(db, SESSION, {
			corrections: [
				{ set_ids: [A], reps: 9, weight: 50, unit: "lb" },
				{ set_ids: [B], weight: 20, unit: "kg" },
			],
		});

		expect(stored("SELECT reps, weight_g FROM strength_sets ORDER BY start_gmt")).toEqual([
			{ reps: 9, weight_g: 22680 },
			{ reps: 12, weight_g: 20000 },
			{ reps: 12, weight_g: 22687 },
		]);
	});

	it("clears a weight to NULL, never to zero", async () => {
		await reviewStrengthSession(db, SESSION, { corrections: [{ set_ids: [A], weight: null }] });

		expect(stored("SELECT weight_g FROM strength_sets WHERE start_gmt = ?", A)).toEqual([
			{ weight_g: null },
		]);
	});

	it("marks the session reviewed and saves the note", async () => {
		await reviewStrengthSession(db, SESSION, { note: "  shoulder felt off  " });

		const session = await getStrengthSession(db, SESSION);
		expect(session?.reviewed).toBe(true);
		expect(session?.needs_review).toBe(false);
		expect(session?.note).toBe("shoulder felt off");
	});

	it("marks the session reviewed when given nothing to change", async () => {
		await reviewStrengthSession(db, SESSION, {});

		expect((await getStrengthSession(db, SESSION))?.exercises[0].label_source).toBe("confirmed");
	});

	it("keeps the stored note when a later review gives none, and clears it on an empty one", async () => {
		await reviewStrengthSession(db, SESSION, { note: "first" });
		await reviewStrengthSession(db, SESSION, { corrections: [{ set_ids: [A], reps: 10 }] });
		expect((await getStrengthSession(db, SESSION))?.note).toBe("first");

		await reviewStrengthSession(db, SESSION, { note: "" });
		expect(stored("SELECT note FROM strength_sessions")).toEqual([{ note: null }]);
	});

	it("stays inside its own session", async () => {
		addSession(2, [A]);

		await reviewStrengthSession(db, SESSION, {
			corrections: [{ set_ids: [A], reps: 5 }],
		});

		expect(stored("SELECT reps FROM strength_sets WHERE activity_id = 2")).toEqual([{ reps: 12 }]);
		expect(stored("SELECT reviewed_at FROM strength_sessions WHERE activity_id = 2")).toEqual([
			{ reviewed_at: null },
		]);
	});

	describe("refuses, and writes nothing,", () => {
		const untouched = () => {
			expect(stored("SELECT DISTINCT reps, garmin_category FROM strength_sets")).toEqual([
				{ reps: 12, garmin_category: "UNKNOWN" },
			]);
			expect(stored("SELECT reviewed_at, note FROM strength_sessions")).toEqual([
				{ reviewed_at: null, note: null },
			]);
		};
		const valid = { set_ids: [A], reps: 5 };

		it("an unknown session", async () => {
			await expect(reviewStrengthSession(db, 999, { note: "x" })).rejects.toThrow(
				"Strength session not found: 999",
			);
		});

		it("a set from another session", async () => {
			const foreign = "2026-09-29T10:00:00+00:00";
			addSession(2, [foreign]);

			await expect(
				reviewStrengthSession(db, SESSION, {
					corrections: [valid, { set_ids: [foreign], reps: 5 }],
				}),
			).rejects.toThrow(`has no set ${foreign}`);
			expect(stored("SELECT reps FROM strength_sets WHERE activity_id = ?", SESSION)).toEqual([
				{ reps: 12 },
				{ reps: 12 },
				{ reps: 12 },
			]);
		});

		it.each([
			["a category Garmin does not have", { set_ids: [B], category: "CHEST_MACHINE" }, "category"],
			[
				"an exercise outside its category",
				{ set_ids: [B], category: "ROW", exercise: "LAT_PULLDOWN" },
				"no exercise LAT_PULLDOWN in category ROW",
			],
			["an exercise with no category", { set_ids: [B], exercise: "LAT_PULLDOWN" }, "category"],
			["a weight with no unit", { set_ids: [B], weight: 50 }, "unit"],
			["a weight of zero", { set_ids: [B], weight: 0, unit: "lb" as const }, "above 0"],
			["zero reps", { set_ids: [B], reps: 0 }, "Reps"],
			["a correction that changes nothing", { set_ids: [B] }, "has to change"],
			["a correction naming no sets", { set_ids: [], reps: 5 }, "name its sets"],
		])("%s", async (_name, bad, message) => {
			await expect(
				reviewStrengthSession(db, SESSION, { corrections: [valid, bad], note: "x" }),
			).rejects.toThrow(message);
			untouched();
		});
	});
});

describe("reopenStrengthSession", () => {
	it("clears the reviewed mark and keeps the note and the corrections", async () => {
		await reviewStrengthSession(db, SESSION, {
			corrections: [{ set_ids: [A], reps: 9 }],
			note: "kept",
		});

		expect(await reopenStrengthSession(db, SESSION)).toBe(true);

		const session = await getStrengthSession(db, SESSION);
		expect(session?.reviewed).toBe(false);
		expect(session?.needs_review).toBe(true);
		expect(session?.note).toBe("kept");
		expect(stored("SELECT reps FROM strength_sets WHERE start_gmt = ?", A)).toEqual([{ reps: 9 }]);
	});

	it("reports a session it does not have", async () => {
		expect(await reopenStrengthSession(db, 999)).toBe(false);
	});
});

describe("getStrengthSession", () => {
	it("returns undefined for an unknown activity", async () => {
		expect(await getStrengthSession(db, 999)).toBeUndefined();
	});
});
