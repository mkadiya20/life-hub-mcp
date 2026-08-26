import { describe, expect, it } from "vitest";
import { dailyRecord } from "@/daily-record";
import type { Row } from "@/rows";

const record = dailyRecord("sleep", ["score", "duration_s"] as const, ["feedback"] as const);

interface Statement {
	sql: string;
	params: unknown[];
}

function fakeDb(changes: number[] = [], rows: Row[] = []) {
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
						all: () => Promise.resolve({ results: rows }),
						run: () => Promise.resolve({ meta: { changes: 1 } }),
					};
				},
			};
		},
		batch: () => Promise.resolve(changes.map((c) => ({ meta: { changes: c } }))),
	};
	return { db: db as unknown as D1Database, statements };
}

/** The assignment list of an UPSERT's DO UPDATE clause. */
const assignedOnConflict = (sql: string) =>
	(sql.match(/DO UPDATE SET (.*)$/s)?.[1] ?? "").split(",").map((a) => a.trim().split(/\s*=/)[0]);

describe("upsert is column-scoped", () => {
	it("updates ONLY the caller's columns, never the insert-time placeholders", async () => {
		// The two-writer rule lives here. If a placeholder leaked into DO UPDATE SET, logging a
		// melatonin dose would overwrite whatever the Garmin sync had put in that column.
		const { db, statements } = fakeDb();
		await record.upsert(
			db,
			"2026-08-04",
			{ score: 74 },
			{ garmin_calendar_date: "2026-08-04", logged_at: "now", source: "claude" },
		);
		expect(assignedOnConflict(statements[0].sql)).toEqual(["score"]);
	});

	it("never reassigns the key on conflict", async () => {
		const { db, statements } = fakeDb();
		await record.upsert(db, "2026-08-04", { score: 74 });
		expect(assignedOnConflict(statements[0].sql)).not.toContain("logical_date");
	});

	it("inserts the key, the values and the placeholders, bound in that order", async () => {
		const { db, statements } = fakeDb();
		await record.upsert(db, "2026-08-04", { score: 74, feedback: "ok" }, { source: "claude" });
		expect(statements[0].sql).toContain(
			"INSERT INTO sleep (logical_date, score, feedback, source)",
		);
		expect(statements[0].params).toEqual(["2026-08-04", 74, "ok", "claude"]);
	});

	it("keys the conflict on the date, which is what makes it one row per day", async () => {
		const { db, statements } = fakeDb();
		await record.upsert(db, "2026-08-04", { score: 74 });
		expect(statements[0].sql).toContain("ON CONFLICT(logical_date)");
	});
});

describe("clear", () => {
	const spec = {
		columns: ["score", "feedback"] as const,
		presentColumn: "score",
		orphanWhen: "duration_s IS NULL",
	};

	it("reports absent when nothing was there to clear", async () => {
		const { db } = fakeDb([0, 0]);
		await expect(record.clear(db, "2026-08-04", spec)).resolves.toBe("absent");
	});

	it("reports cleared when the row survives", async () => {
		const { db } = fakeDb([1, 0]);
		await expect(record.clear(db, "2026-08-04", spec)).resolves.toBe("cleared");
	});

	it("reports removed when the row held nothing else", async () => {
		const { db } = fakeDb([1, 1]);
		await expect(record.clear(db, "2026-08-04", spec)).resolves.toBe("removed");
	});

	it("nulls every named column and guards on the present one", async () => {
		const { db, statements } = fakeDb([1, 0]);
		await record.clear(db, "2026-08-04", spec);
		const [update, remove] = statements;
		expect(update.sql).toContain("SET score = NULL, feedback = NULL");
		// Without this guard SQLite counts an unchanged row as changed, and `absent` never fires.
		expect(update.sql).toContain("score IS NOT NULL");
		expect(remove.sql).toContain("duration_s IS NULL");
		expect(update.params).toEqual(["2026-08-04"]);
	});
});

describe("clear without a two-writer spec", () => {
	const columns = ["score", "feedback"] as const;

	it("guards on any named column being set, when no one column stands for the row", async () => {
		const { db, statements } = fakeDb([1]);
		await record.clear(db, "2026-08-04", { columns });
		expect(statements[0].sql).toContain("(score IS NOT NULL OR feedback IS NOT NULL)");
	});

	// A table whose row means something on its own keeps the row: nothing says when it is spent.
	it("emits no delete at all when orphanWhen is omitted", async () => {
		const { db, statements } = fakeDb([1]);
		await expect(record.clear(db, "2026-08-04", { columns })).resolves.toBe("cleared");
		expect(statements).toHaveLength(1);
		expect(statements.some((st) => st.sql.startsWith("DELETE"))).toBe(false);
	});

	it("still reports absent when the row held none of them", async () => {
		const { db } = fakeDb([0]);
		await expect(record.clear(db, "2026-08-04", { columns })).resolves.toBe("absent");
	});

	it("refuses to build a clear with no columns", async () => {
		const { db } = fakeDb([1]);
		await expect(record.clear(db, "2026-08-04", { columns: [] })).rejects.toThrow(
			/at least one column/,
		);
	});
});

describe("deleteRow", () => {
	it("removes one date by key and reports whether it was there", async () => {
		const { db, statements } = fakeDb();
		await expect(record.deleteRow(db, "2026-08-04")).resolves.toBe(true);
		expect(statements[0].sql).toBe("DELETE FROM sleep WHERE logical_date = ?");
		expect(statements[0].params).toEqual(["2026-08-04"]);
	});
});

describe("reads", () => {
	it("drops NULL columns rather than emitting them", () => {
		const out = record.fromRow({ logical_date: "2026-08-04", score: 74, feedback: null });
		expect(out).toEqual({ logical_date: "2026-08-04", score: 74 });
	});

	it("keeps a zero, which is a measurement and not an absence", () => {
		expect(record.fromRow({ logical_date: "2026-08-04", score: 0 }).score).toBe(0);
	});

	it("rejects a reversed range instead of reporting an empty stretch", async () => {
		const { db } = fakeDb();
		await expect(record.readRange(db, "2026-08-08", "2026-08-01")).rejects.toThrow(
			/is after end_date/,
		);
	});

	it("reads the range oldest first", async () => {
		const { db, statements } = fakeDb([], []);
		await record.readRange(db, "2026-08-01", "2026-08-04");
		expect(statements[0].sql).toContain("ORDER BY logical_date");
		expect(statements[0].params).toEqual(["2026-08-01", "2026-08-04"]);
	});
});
