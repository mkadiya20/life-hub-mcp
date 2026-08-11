import { describe, expect, it } from "vitest";
import type { Row } from "@/rows";
import { logSleepDiary, logSleepDiaryInput, readDiaries, timestampSchema } from "@/sleep-diary";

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

describe("input validation", () => {
	it("requires a timestamp to carry its offset, since a night crosses midnight", () => {
		expect(timestampSchema.safeParse("2026-08-10T23:47:00-04:00").success).toBe(true);
		expect(timestampSchema.safeParse("2026-08-10T23:47:00Z").success).toBe(true);
		expect(timestampSchema.safeParse("2026-08-10T23:47:00").success).toBe(false);
		expect(timestampSchema.safeParse("23:47").success).toBe(false);
		expect(timestampSchema.safeParse("not a time").success).toBe(false);
	});

	it("requires attempted and leaves everything else optional", () => {
		expect(logSleepDiaryInput.attempted.safeParse(undefined).success).toBe(false);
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
});
