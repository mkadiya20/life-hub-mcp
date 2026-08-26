import { describe, expect, it } from "vitest";
import type { Row } from "@/rows";
import {
	assertAttemptedConsistent,
	assertDiaryOrdering,
	CLEARABLE_COLUMNS,
	CLEARABLE_FIELDS,
	clearSleepDiary,
	deleteSleepDiary,
	logSleepDiary,
	logSleepDiaryInput,
	nightFor,
	readDiaries,
	timestampSchema,
} from "@/sleep-diary";

interface Statement {
	sql: string;
	params: unknown[];
}

function fakeDb(rowsByQuery: Row[][] = []) {
	const statements: Statement[] = [];
	let reads = 0;
	const db = {
		prepare(sql: string) {
			const statement: Statement = { sql, params: [] };
			return {
				bind(...params: unknown[]) {
					statement.params = params;
					statements.push(statement);
					return {
						...statement,
						all: () => Promise.resolve({ results: rowsByQuery[reads++] ?? [] }),
						run: () => Promise.resolve({ meta: { changes: 1 } }),
					};
				},
			};
		},
		batch: (stmts: unknown[]) => Promise.resolve(stmts.map(() => ({ meta: { changes: 1 } }))),
	};
	return { db: db as unknown as D1Database, statements };
}

const upsertOf = (s: Statement[]) => s.find((st) => st.sql.startsWith("INSERT INTO sleep_diary "));
const assigned = (sql: string) =>
	(sql.match(/DO UPDATE SET (.*)$/s)?.[1] ?? "").split(",").map((a) => a.trim().split(/\s*=/)[0]);

describe("nightFor — which night a write is about", () => {
	const at = (iso: string): Date => new Date(iso);
	const bedtime = at("2026-08-11T23:00:00-04:00");
	const afternoon = at("2026-08-11T14:00:00-04:00");

	it("uses the clock when the write carries no timestamp", () => {
		expect(nightFor({ attempted: true }, bedtime)).toBe("2026-08-12");
		expect(nightFor({ attempted: true }, afternoon)).toBe("2026-08-11");
	});

	it("logging at bedtime names the night about to begin, not the one that ended", () => {
		expect(nightFor({ attempted: true, got_into_bed: "2026-08-11T23:47:00-04:00" }, bedtime)).toBe(
			"2026-08-12",
		);
	});

	it("filling the diary in past midnight stays on the same night", () => {
		const pastMidnight = at("2026-08-12T00:12:00-04:00");
		expect(nightFor({ attempted: true }, pastMidnight)).toBe("2026-08-12");
	});

	// The clock alone would say the night about to begin; the instant says otherwise.
	it("prefers the write's own instant over the clock when they disagree", () => {
		const write = { attempted: true, got_into_bed: "2026-08-10T23:30:00-04:00" };
		expect(nightFor(write, bedtime)).toBe("2026-08-11");
		expect(nightFor({ attempted: true }, bedtime)).toBe("2026-08-12");
	});

	it("reads a morning-only write off its wake timestamp", () => {
		const evening = at("2026-08-11T20:00:00-04:00");
		expect(nightFor({ attempted: true, out_of_bed_at: "2026-08-11T08:20:00-04:00" }, evening)).toBe(
			"2026-08-11",
		);
	});

	it("takes the sleep attempt over looser bounds when both are present", () => {
		const write = {
			attempted: true,
			got_into_bed: "2026-08-11T17:30:00-04:00",
			attempted_sleep_at: "2026-08-11T23:10:00-04:00",
		};
		expect(nightFor(write, afternoon)).toBe("2026-08-12");
	});

	// An evening that could have ended hours before bed would drag the night back a day.
	it("ignores could_have_stopped_at", () => {
		const write = { attempted: true, could_have_stopped_at: "2026-08-11T16:00:00-04:00" };
		expect(nightFor(write, bedtime)).toBe("2026-08-12");
	});
});

describe("a minimal diary", () => {
	it("stores with attempted alone", async () => {
		const { db, statements } = fakeDb();
		await logSleepDiary(db, "2026-08-11", { attempted: true });

		const upsert = upsertOf(statements);
		expect(upsert?.sql).toContain("ON CONFLICT(logical_date)");
		expect(upsert?.params[0]).toBe("2026-08-11");
	});

	it("stores a boolean as the 0/1 SQLite actually has", async () => {
		const { db, statements } = fakeDb();
		await logSleepDiary(db, "2026-08-11", { attempted: false });
		expect(upsertOf(statements)?.params).toContain(0);
	});

	it("writes no interval statements when none are supplied", async () => {
		const { db, statements } = fakeDb();
		await logSleepDiary(db, "2026-08-11", { attempted: true });
		expect(statements.filter((s) => s.sql.includes("sleep_diary_intervals"))).toHaveLength(0);
	});
});

describe("a partial diary accretes rather than replacing", () => {
	it("names only the fields given, so an omitted one keeps its stored value", async () => {
		const { db, statements } = fakeDb();
		await logSleepDiary(db, "2026-08-11", { attempted: true, daytime_rating: 4 });

		// updated_at always moves; the point is that untouched columns are absent entirely.
		const columns = assigned(upsertOf(statements)?.sql ?? "");
		expect(columns).toContain("daytime_rating");
		expect(columns).toContain("attempted");
		expect(columns).not.toContain("out_of_bed_at");
		expect(columns).not.toContain("input_text");
	});

	it("never reassigns the key or the first-write stamp", async () => {
		const { db, statements } = fakeDb();
		await logSleepDiary(db, "2026-08-11", { attempted: true });
		const columns = assigned(upsertOf(statements)?.sql ?? "");
		expect(columns).not.toContain("logical_date");
		expect(columns).not.toContain("logged_at");
		expect(columns).not.toContain("source");
	});
});

describe("intervals", () => {
	it("replaces a kind only when that array is supplied", async () => {
		const { db, statements } = fakeDb();
		await logSleepDiary(db, "2026-08-11", { attempted: true }, { nap: [] });

		const touched = statements.filter((s) => s.sql.includes("sleep_diary_intervals"));
		expect(touched).toHaveLength(1);
		expect(touched[0].sql).toContain("DELETE FROM");
		expect(touched[0].params).toEqual(["2026-08-11", "nap"]);
	});

	it("leaves the other kind alone", async () => {
		const { db, statements } = fakeDb();
		await logSleepDiary(
			db,
			"2026-08-11",
			{ attempted: true },
			{ nap: [{ start_at: "2026-08-11T14:00:00-04:00", end_at: "2026-08-11T14:40:00-04:00" }] },
		);
		const sqls = statements.filter((s) => s.sql.includes("sleep_diary_intervals"));
		expect(sqls.some((s) => s.params.includes("returns_to_bed"))).toBe(false);
	});

	it("writes the parent before any child, because D1 enforces the foreign key", async () => {
		const { db, statements } = fakeDb();
		await logSleepDiary(
			db,
			"2026-08-11",
			{ attempted: true },
			{ nap: [{ start_at: "2026-08-11T14:00:00-04:00" }] },
		);
		const firstChild = statements.findIndex((s) => s.sql.includes("sleep_diary_intervals"));
		const parent = statements.findIndex((s) => s.sql.startsWith("INSERT INTO sleep_diary "));
		expect(parent).toBeLessThan(firstChild);
	});

	it("numbers intervals by position and tolerates an open-ended one", async () => {
		const { db, statements } = fakeDb();
		await logSleepDiary(
			db,
			"2026-08-11",
			{ attempted: true },
			{
				nap: [
					{ start_at: "2026-08-11T14:00:00-04:00", end_at: "2026-08-11T14:40:00-04:00" },
					{ start_at: "2026-08-11T18:00:00-04:00" },
				],
			},
		);
		const inserts = statements.filter((s) => s.sql.startsWith("INSERT INTO sleep_diary_intervals"));
		expect(inserts.map((s) => s.params[2])).toEqual([0, 1]);
		expect(inserts[1].params[4]).toBeNull(); // end_at absent, stored NULL not omitted
	});
});

describe("reading back", () => {
	it("returns attempted as a boolean, never as 1/0", async () => {
		const { db } = fakeDb([[{ logical_date: "2026-08-11", attempted: 1 }], []]);
		const diaries = await readDiaries(db, "2026-08-11", "2026-08-11");
		expect(diaries.get("2026-08-11")?.attempted).toBe(true);
	});

	it("distinguishes a false attempt from an absent one", async () => {
		const { db } = fakeDb([[{ logical_date: "2026-08-11", attempted: 0 }], []]);
		expect(await readDiaries(db, "2026-08-11", "2026-08-11")).toEqual(
			new Map([["2026-08-11", { logical_date: "2026-08-11", attempted: false }]]),
		);
	});

	it("groups intervals onto their night by kind", async () => {
		const { db } = fakeDb([
			[{ logical_date: "2026-08-11", attempted: 1 }],
			[
				{
					logical_date: "2026-08-11",
					kind: "nap",
					seq: 0,
					start_at: "T1",
					end_at: null,
					note: null,
				},
				{
					logical_date: "2026-08-11",
					kind: "return_to_bed",
					seq: 0,
					start_at: "T2",
					end_at: "T3",
					note: null,
				},
			],
		]);
		const diary = (await readDiaries(db, "2026-08-11", "2026-08-11")).get("2026-08-11");
		expect(diary?.naps).toEqual([{ start_at: "T1" }]);
		expect(diary?.returns_to_bed).toEqual([{ start_at: "T2", end_at: "T3" }]);
	});

	it("skips the interval query entirely when no diary exists in range", async () => {
		const { db, statements } = fakeDb([[]]);
		expect((await readDiaries(db, "2026-08-01", "2026-08-05")).size).toBe(0);
		expect(statements.some((s) => s.sql.includes("sleep_diary_intervals"))).toBe(false);
	});
});

describe("write/read round trip", () => {
	it("groups an interval under the array it was written from", async () => {
		// Writing `kind` and reading it are two separate mappings. Testing them apart let a
		// mismatch through once already — every nap would have read back as a return to bed.
		const { db, statements } = fakeDb();
		await logSleepDiary(
			db,
			"2026-08-11",
			{ attempted: true },
			{
				nap: [{ start_at: "2026-08-11T14:00:00-04:00" }],
				return_to_bed: [{ start_at: "2026-08-11T09:30:00-04:00" }],
			},
		);

		// Replay exactly what the writer bound, as D1 would hand it back.
		const written = statements
			.filter((s) => s.sql.startsWith("INSERT INTO sleep_diary_intervals"))
			.map((s) => ({
				logical_date: s.params[0],
				kind: s.params[1],
				seq: s.params[2],
				start_at: s.params[3],
				end_at: s.params[4],
				note: s.params[5],
			})) as Row[];

		const { db: readDb } = fakeDb([[{ logical_date: "2026-08-11", attempted: 1 }], written]);
		const diary = (await readDiaries(readDb, "2026-08-11", "2026-08-11")).get("2026-08-11");

		expect(diary?.naps).toEqual([{ start_at: "2026-08-11T14:00:00-04:00" }]);
		expect(diary?.returns_to_bed).toEqual([{ start_at: "2026-08-11T09:30:00-04:00" }]);
	});
});

const T = (hhmm: string, day = "11") => `2026-08-${day}T${hhmm}:00-04:00`;

describe("a night's moments must be able to have happened in that order", () => {
	it("accepts the ordinary shape of a night", () => {
		expect(() =>
			assertDiaryOrdering({
				got_into_bed: T("23:30", "10"),
				attempted_sleep_at: T("01:15"),
				final_wake_at: T("09:40"),
				out_of_bed_at: T("10:05"),
			}),
		).not.toThrow();
	});

	it("allows equal moments — straight to sleep, straight out of bed", () => {
		expect(() =>
			assertDiaryOrdering({ attempted_sleep_at: T("01:15"), final_wake_at: T("01:15") }),
		).not.toThrow();
	});

	it("skips absent moments rather than assuming them", () => {
		// A partial diary is the normal case, not an error.
		expect(() => assertDiaryOrdering({ out_of_bed_at: T("10:05") })).not.toThrow();
		expect(() => assertDiaryOrdering({})).not.toThrow();
	});

	it("rejects waking before the attempt began", () => {
		expect(() =>
			assertDiaryOrdering({ attempted_sleep_at: T("03:00"), final_wake_at: T("02:00") }),
		).toThrow(/final_wake_at is before attempted_sleep_at/);
	});

	it("rejects getting up before waking", () => {
		expect(() =>
			assertDiaryOrdering({ final_wake_at: T("09:40"), out_of_bed_at: T("09:00") }),
		).toThrow(/out_of_bed_at is before final_wake_at/);
	});

	it("rejects attempting sleep before getting into bed", () => {
		expect(() =>
			assertDiaryOrdering({ got_into_bed: T("02:00"), attempted_sleep_at: T("01:00") }),
		).toThrow(/attempted_sleep_at is before got_into_bed/);
	});

	it("rejects a stop point after the attempt it was meant to precede", () => {
		expect(() =>
			assertDiaryOrdering({ could_have_stopped_at: T("03:00"), attempted_sleep_at: T("01:00") }),
		).toThrow(/could_have_stopped_at is after attempted_sleep_at/);
	});

	it("does not constrain could_have_stopped_at against got_into_bed", () => {
		// Scrolling in bed and scrolling on the couch are both real; only the attempt bounds it.
		expect(() =>
			assertDiaryOrdering({ got_into_bed: T("02:00"), could_have_stopped_at: T("01:00") }),
		).not.toThrow();
	});
});

describe("ordering is judged against the whole record, not one call", () => {
	it("rejects a partial write that contradicts what is already stored", async () => {
		// The diary is filled in across the day. Validating only the incoming fields would let
		// two individually valid calls leave an impossible night behind.
		const { db } = fakeDb([
			[{ logical_date: "2026-08-11", attempted: 1, attempted_sleep_at: T("03:00") }],
			[],
		]);
		await expect(
			logSleepDiary(db, "2026-08-11", { attempted: true, final_wake_at: T("02:00") }),
		).rejects.toThrow(/final_wake_at is before attempted_sleep_at/);
	});

	it("accepts a partial write that agrees with what is stored", async () => {
		const { db } = fakeDb([
			[{ logical_date: "2026-08-11", attempted: 1, attempted_sleep_at: T("03:00") }],
			[],
		]);
		await expect(
			logSleepDiary(db, "2026-08-11", { attempted: true, final_wake_at: T("09:40") }),
		).resolves.toBeUndefined();
	});
});

describe("intervals must not end before they start", () => {
	it("rejects a reversed interval", async () => {
		const { db } = fakeDb();
		await expect(
			logSleepDiary(
				db,
				"2026-08-11",
				{ attempted: true },
				{
					nap: [{ start_at: T("15:00"), end_at: T("14:00") }],
				},
			),
		).rejects.toThrow(/nap interval ends before it starts/);
	});

	it("accepts one still in progress", async () => {
		const { db } = fakeDb();
		await expect(
			logSleepDiary(db, "2026-08-11", { attempted: true }, { nap: [{ start_at: T("15:00") }] }),
		).resolves.toBeUndefined();
	});
});

describe("input validation", () => {
	it("requires a timestamp to carry its offset, since a night crosses midnight", () => {
		expect(timestampSchema.safeParse("2026-08-10T23:47:00-04:00").success).toBe(true);
		expect(timestampSchema.safeParse("2026-08-10T23:47:00Z").success).toBe(true);
		expect(timestampSchema.safeParse("2026-08-10T23:47:00").success).toBe(false);
		expect(timestampSchema.safeParse("23:47").success).toBe(false);
		expect(timestampSchema.safeParse("not a time").success).toBe(false);
	});

	// `attempted` is required by logSleepDiary when the night is new, not by the schema, so that
	// a later write to an existing night does not have to restate it.
	it("leaves every field optional, attempted included", () => {
		expect(logSleepDiaryInput.attempted.safeParse(undefined).success).toBe(true);
		expect(logSleepDiaryInput.date.safeParse(undefined).success).toBe(true);
		expect(logSleepDiaryInput.out_of_bed_at.safeParse(undefined).success).toBe(true);
		expect(logSleepDiaryInput.input_text.safeParse(undefined).success).toBe(true);
	});

	it("rejects a night further ahead than the one now beginning", () => {
		expect(logSleepDiaryInput.date.safeParse("2030-01-01").success).toBe(false);
	});

	it("keeps the calendar validation", () => {
		expect(logSleepDiaryInput.date.safeParse("2026-02-30").success).toBe(false);
	});

	it("bounds the daytime rating to the 1-5 scale", () => {
		expect(logSleepDiaryInput.daytime_rating.safeParse(0).success).toBe(false);
		expect(logSleepDiaryInput.daytime_rating.safeParse(6).success).toBe(false);
		expect(logSleepDiaryInput.daytime_rating.safeParse(3).success).toBe(true);
		expect(logSleepDiaryInput.daytime_rating.safeParse(3.5).success).toBe(false);
	});

	it("rejects negative durations and counts", () => {
		const counters = [
			logSleepDiaryInput.est_onset_latency_min,
			logSleepDiaryInput.remembered_awakenings,
			logSleepDiaryInput.est_awake_minutes,
		];
		for (const counter of counters) {
			expect(counter.safeParse(-1).success).toBe(false);
			expect(counter.safeParse(0).success).toBe(true);
			expect(counter.safeParse(2.5).success).toBe(false);
		}
	});

	it("requires an interval to have a start", () => {
		expect(logSleepDiaryInput.naps.safeParse([{ end_at: T("15:00") }]).success).toBe(false);
		expect(logSleepDiaryInput.naps.safeParse([{ start_at: T("15:00") }]).success).toBe(true);
	});
});

/** Like fakeDb, but lets a test say how many rows the write actually touched. */
function fakeDbChanging(changes: number) {
	const statements: Statement[] = [];
	const db = {
		prepare(sql: string) {
			const statement: Statement = { sql, params: [] };
			return {
				bind(...params: unknown[]) {
					statement.params = params;
					statements.push(statement);
					return {
						...statement,
						all: () => Promise.resolve({ results: [] }),
						run: () => Promise.resolve({ meta: { changes } }),
					};
				},
			};
		},
		batch: (stmts: unknown[]) => Promise.resolve(stmts.map(() => ({ meta: { changes } }))),
	};
	return { db: db as unknown as D1Database, statements };
}

const storedNight = (row: Row) => [[row], []];

describe("attempted is required to open a night, not to add to one", () => {
	it("refuses a first write that does not say whether sleep was attempted", async () => {
		const { db } = fakeDb();
		await expect(logSleepDiary(db, "2026-08-11", { daytime_rating: 4 })).rejects.toThrow(
			/no diary yet/,
		);
	});

	it("accepts the same write once the night exists", async () => {
		const { db, statements } = fakeDb(storedNight({ logical_date: "2026-08-11", attempted: 1 }));
		await logSleepDiary(db, "2026-08-11", { daytime_rating: 4 });
		expect(assigned(upsertOf(statements)?.sql ?? "")).not.toContain("attempted");
	});

	it("still opens a night when attempted is false", async () => {
		const { db, statements } = fakeDb();
		await logSleepDiary(db, "2026-08-11", { attempted: false });
		expect(upsertOf(statements)?.params).toContain(0);
	});
});

describe("a night nobody attempted cannot carry the moment the attempt began", () => {
	it("rejects the pair in one call", () => {
		expect(() =>
			assertAttemptedConsistent({
				attempted: false,
				attempted_sleep_at: "2026-08-11T23:30:00-04:00",
			}),
		).toThrow(/clear attempted_sleep_at first/);
	});

	// The reason clearing had to exist before this rule could: the contradiction is assembled
	// across two individually valid writes.
	it("rejects flipping attempted against a timestamp already stored", async () => {
		const { db } = fakeDb(
			storedNight({
				logical_date: "2026-08-11",
				attempted: 1,
				attempted_sleep_at: "2026-08-11T23:30:00-04:00",
			}),
		);
		await expect(logSleepDiary(db, "2026-08-11", { attempted: false })).rejects.toThrow(
			/clear attempted_sleep_at first/,
		);
	});

	it("accepts the same write once the timestamp is gone", async () => {
		const { db } = fakeDb(storedNight({ logical_date: "2026-08-11", attempted: 1 }));
		await expect(logSleepDiary(db, "2026-08-11", { attempted: false })).resolves.toBeUndefined();
	});

	it("leaves an unattempted night free to record being awake", () => {
		expect(() =>
			assertAttemptedConsistent({
				attempted: false,
				est_awake_minutes: 480,
				remembered_awakenings: 0,
				final_wake_at: "2026-08-11T07:00:00-04:00",
			}),
		).not.toThrow();
	});
});

describe("clearing fields", () => {
	it("nulls the named fields and names no others", async () => {
		const { db, statements } = fakeDbChanging(1);
		await clearSleepDiary(db, "2026-08-11", ["daytime_rating", "delay_reason"]);

		const update = statements.find((s) => s.sql.startsWith("UPDATE sleep_diary"));
		expect(update?.sql).toContain("daytime_rating = NULL");
		expect(update?.sql).toContain("delay_reason = NULL");
		expect(update?.sql).not.toContain("out_of_bed_at = NULL");
		expect(update?.params).toEqual(["2026-08-11"]);
	});

	it("reports absent when the night held none of them", async () => {
		const { db } = fakeDbChanging(0);
		expect(await clearSleepDiary(db, "2026-08-11", ["daytime_rating"])).toBe("absent");
	});

	it("never deletes the row, however much is cleared", async () => {
		const { db, statements } = fakeDbChanging(1);
		const outcome = await clearSleepDiary(db, "2026-08-11", [...CLEARABLE_COLUMNS]);
		expect(outcome).toBe("cleared");
		expect(statements.some((s) => s.sql.startsWith("DELETE"))).toBe(false);
	});

	// attempted is NOT NULL and is the row's reason to exist; deleting the night undoes it.
	it("does not offer attempted as clearable", () => {
		expect(CLEARABLE_COLUMNS).not.toContain("attempted");
	});
});

describe("deleting a night", () => {
	it("removes the diary row by date", async () => {
		const { db, statements } = fakeDbChanging(1);
		expect(await deleteSleepDiary(db, "2026-08-11")).toBe("deleted");

		expect(statements).toHaveLength(1);
		expect(statements[0].sql).toBe("DELETE FROM sleep_diary WHERE logical_date = ?");
		expect(statements[0].params).toEqual(["2026-08-11"]);
	});

	// The intervals go with it through the foreign key's ON DELETE CASCADE, which D1 enforces,
	// so there is deliberately no second statement to find here.
	it("issues no separate delete for the intervals", async () => {
		const { db, statements } = fakeDbChanging(1);
		await deleteSleepDiary(db, "2026-08-11");
		expect(statements.some((s) => s.sql.includes("sleep_diary_intervals"))).toBe(false);
	});

	it("touches nothing in the sleep table", async () => {
		const { db, statements } = fakeDbChanging(1);
		await deleteSleepDiary(db, "2026-08-11");
		expect(statements.some((s) => /\bsleep\b(?!_diary)/.test(s.sql))).toBe(false);
	});

	it("reports absent for a night with no diary", async () => {
		const { db } = fakeDbChanging(0);
		expect(await deleteSleepDiary(db, "2026-08-11")).toBe("absent");
	});
});

describe("a write that can only be looking back names the night that ended", () => {
	const evening = new Date("2026-08-25T21:00:00-04:00");

	// The evening default reads as the night about to begin, which is right at bedtime and wrong
	// for rating the day that just happened.
	it("files an evening daytime_rating against last night, not tonight", () => {
		expect(nightFor({ daytime_rating: 3 }, evening)).toBe("2026-08-25");
	});

	it("does the same for the other fields only knowable afterwards", () => {
		for (const field of ["est_awake_minutes", "remembered_awakenings", "est_onset_latency_min"]) {
			expect(nightFor({ [field]: 4 }, evening)).toBe("2026-08-25");
		}
	});

	it("leaves attempted on the evening rule, since it can mean tonight", () => {
		expect(nightFor({ attempted: true }, evening)).toBe("2026-08-26");
	});

	// Ambiguous at 9pm — tonight or last night read equally — so it keeps the default.
	it("leaves delay_reason on the evening rule", () => {
		expect(nightFor({ delay_reason: "phone" }, evening)).toBe("2026-08-26");
	});

	it("changes nothing during the day, where both rules agree", () => {
		const afternoon = new Date("2026-08-26T14:00:00-04:00");
		expect(nightFor({ daytime_rating: 3 }, afternoon)).toBe("2026-08-26");
		expect(nightFor({ attempted: true }, afternoon)).toBe("2026-08-26");
	});

	it("still lets a timestamp win over either rule", () => {
		const write = { daytime_rating: 3, got_into_bed: "2026-08-25T23:30:00-04:00" };
		expect(nightFor(write, evening)).toBe("2026-08-26");
	});
});

describe("removal has one answer", () => {
	it("offers the interval arrays alongside the columns", () => {
		expect(CLEARABLE_FIELDS).toContain("naps");
		expect(CLEARABLE_FIELDS).toContain("returns_to_bed");
		expect(CLEARABLE_FIELDS).not.toContain("attempted");
		for (const column of CLEARABLE_COLUMNS) expect(CLEARABLE_FIELDS).toContain(column);
	});

	it("deletes an interval kind rather than rejecting the field", async () => {
		const { db, statements } = fakeDbChanging(1);
		expect(await clearSleepDiary(db, "2026-08-11", ["naps"])).toBe("cleared");

		expect(statements).toHaveLength(1);
		expect(statements[0].sql).toContain("DELETE FROM sleep_diary_intervals");
		expect(statements[0].params).toEqual(["2026-08-11", "nap"]);
	});

	it("maps returns_to_bed to the kind it is stored under", async () => {
		const { db, statements } = fakeDbChanging(1);
		await clearSleepDiary(db, "2026-08-11", ["returns_to_bed"]);
		expect(statements[0].params).toEqual(["2026-08-11", "return_to_bed"]);
	});

	it("handles columns and intervals in one call", async () => {
		const { db, statements } = fakeDbChanging(1);
		expect(await clearSleepDiary(db, "2026-08-11", ["naps", "daytime_rating"])).toBe("cleared");

		expect(statements.some((st) => st.sql.startsWith("DELETE FROM sleep_diary_intervals"))).toBe(
			true,
		);
		const update = statements.find((st) => st.sql.startsWith("UPDATE sleep_diary"));
		expect(update?.sql).toContain("daytime_rating = NULL");
		expect(update?.sql).not.toContain("naps");
	});

	it("reports absent when the night had no such intervals", async () => {
		const { db } = fakeDbChanging(0);
		expect(await clearSleepDiary(db, "2026-08-11", ["naps"])).toBe("absent");
	});
});
