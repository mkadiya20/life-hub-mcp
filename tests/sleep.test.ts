import { describe, expect, it } from "vitest";
import type { Row } from "@/rows";
import { melatoninNight } from "@/logical-date";
import {
	clearMelatonin,
	getSleepSummary,
	logMelatoninInput,
	MAX_MELATONIN_MG,
	sleepNightFromRow,
	sleepWindowFor,
	sleepWindowWarnings,
} from "@/sleep";

/** A settled night as the sync writes it: every column populated. */
const fullRow: Row = {
	logical_date: "2026-08-04",
	garmin_calendar_date: "2026-08-04",
	sleep_start_gmt: "2026-08-04T03:56:00Z",
	sleep_end_gmt: "2026-08-04T10:00:00Z",
	sleep_start_local: "2026-08-03T23:56:00",
	sleep_end_local: "2026-08-04T06:00:00",
	total_sleep_s: 21840,
	deep_s: 4020,
	light_s: 13080,
	rem_s: 4740,
	awake_s: 1080,
	sleep_score: 74,
	score_feedback: "POSITIVE_OPTIMAL_STRUCTURE",
	resting_hr: 51,
	avg_hr: 54.5,
	avg_overnight_hrv: 70,
	avg_respiration: 14.2,
	avg_sleep_stress: 18.4,
	avg_spo2: 95.5,
	lowest_spo2: 89,
	restless_moments: 22,
	awake_count: 3,
	body_battery_change: 41,
	melatonin_mg: 1.5,
	logged_at: "2026-08-04T16:17:28Z",
	source: "garmin",
	sleep_window_confirmed: 1,
	sleep_window_confirmation_type: "enhanced_confirmed_final",
	unmeasurable_sleep_s: 0,
	sleep_need_baseline: 456,
	sleep_need_actual: 471,
	sleep_need_feedback: "NEED_MORE_RECOVERY",
	deep_pct: 18.4,
	rem_pct: 21.7,
	light_pct: 59.9,
	bedtime_offset_min: 536.5333333333333,
	hrv_baseline: 66,
	hrv_weekly_avg: 68.5,
	hrv_status: "BALANCED",
	melatonin_input_text: "1.5mg gummy around 11",
};

describe("sleepNightFromRow", () => {
	it("maps a settled night to exactly the analysis columns", () => {
		expect(sleepNightFromRow(fullRow)).toEqual({
			logical_date: "2026-08-04",
			configured_sleep_window: "00:00-08:00",
			melatonin_mg: 1.5,
			total_sleep_s: 21840,
			deep_s: 4020,
			light_s: 13080,
			rem_s: 4740,
			awake_s: 1080,
			awake_count: 3,
			unmeasurable_sleep_s: 0,
			bedtime_offset_min: 536.5333333333333,
			sleep_score: 74,
			sleep_need_baseline: 456,
			sleep_need_actual: 471,
			resting_hr: 51,
			avg_hr: 54.5,
			avg_overnight_hrv: 70,
			hrv_baseline: 66,
			hrv_weekly_avg: 68.5,
			avg_respiration: 14.2,
			avg_sleep_stress: 18.4,
			avg_spo2: 95.5,
			lowest_spo2: 89,
			restless_moments: 22,
			body_battery_change: 41,
			sleep_start_local: "2026-08-03T23:56:00",
			sleep_end_local: "2026-08-04T06:00:00",
			score_feedback: "POSITIVE_OPTIMAL_STRUCTURE",
			sleep_need_feedback: "NEED_MORE_RECOVERY",
			hrv_status: "BALANCED",
			sleep_window_confirmation_type: "enhanced_confirmed_final",
			melatonin_input_text: "1.5mg gummy around 11",
		});
	});

	it("leaves provenance and derivable columns out", () => {
		const night = sleepNightFromRow(fullRow);
		for (const column of [
			"garmin_calendar_date",
			"sleep_start_gmt",
			"sleep_end_gmt",
			"logged_at",
			"source",
			"sleep_window_confirmed",
			"deep_pct",
			"rem_pct",
			"light_pct",
		]) {
			expect(night).not.toHaveProperty(column);
		}
	});

	it("omits a NULL column rather than emitting null", () => {
		const night = sleepNightFromRow({ ...fullRow, sleep_score: null, hrv_status: null });
		expect(night).not.toHaveProperty("sleep_score");
		expect(night).not.toHaveProperty("hrv_status");
		expect(night.total_sleep_s).toBe(21840);
	});

	it("keeps a zero, which is a measurement and not an absence", () => {
		const night = sleepNightFromRow({ ...fullRow, awake_count: 0, body_battery_change: 0 });
		expect(night.awake_count).toBe(0);
		expect(night.body_battery_change).toBe(0);
	});

	it("reduces a melatonin-only partial row to the dose and its night", () => {
		const partial: Row = {
			logical_date: "2026-08-05",
			garmin_calendar_date: "2026-08-05",
			melatonin_mg: 0.5,
			logged_at: "2026-08-04T23:10:00Z",
			source: "claude",
		};
		expect(sleepNightFromRow(partial)).toEqual({
			logical_date: "2026-08-05",
			configured_sleep_window: "00:00-08:00",
			melatonin_mg: 0.5,
		});
	});

	it("keys on logical_date, not the Garmin calendar date it can disagree with", () => {
		const night = sleepNightFromRow({ ...fullRow, garmin_calendar_date: "2026-08-03" });
		expect(night.logical_date).toBe("2026-08-04");
	});
});

interface Statement {
	sql: string;
	params: unknown[];
}

/** Minimal D1 stand-in: records what was prepared, replays `changes` per statement in order.
 * `all()` returns `rows`, so a read path can be exercised without a database. */
function fakeDb(changes: number[], rows: Row[] = []) {
	const statements: Statement[] = [];
	const db = {
		prepare(sql: string) {
			const statement: Statement = { sql, params: [] };
			return {
				bind(...params: unknown[]) {
					statement.params = params;
					statements.push(statement);
					return { ...statement, all: () => Promise.resolve({ results: rows }) };
				},
			};
		},
		batch: () => Promise.resolve(changes.map((c) => ({ meta: { changes: c } }))),
	};
	return { db: db as unknown as D1Database, statements };
}

describe("clearMelatonin", () => {
	it("reports a dose cleared off a night that keeps its Garmin data", async () => {
		const { db } = fakeDb([1, 0]);
		await expect(clearMelatonin(db, "2026-08-04")).resolves.toBe("cleared");
	});

	it("reports the row removed when the dose was all it held", async () => {
		const { db } = fakeDb([1, 1]);
		await expect(clearMelatonin(db, "2026-08-05")).resolves.toBe("removed");
	});

	it("reports absent when the night had no dose", async () => {
		const { db } = fakeDb([0, 0]);
		await expect(clearMelatonin(db, "2026-08-04")).resolves.toBe("absent");
	});

	it("writes only melatonin-owned columns, and deletes only a row with no Garmin data", async () => {
		const { db, statements } = fakeDb([1, 0]);
		await clearMelatonin(db, "2026-08-04");

		const [update, remove] = statements;
		// The two-writer rule, pinned on the assignment list itself: whatever this statement
		// grows, every column it sets must belong to the manual melatonin path.
		const assigned = (update.sql.match(/SET (.*?) WHERE/s)?.[1] ?? "")
			.split(",")
			.map((a) => a.trim().split(/\s*=/)[0]);
		expect(assigned).toEqual(["melatonin_mg", "melatonin_input_text"]);
		expect(remove.sql).toContain("sleep_end_gmt IS NULL");
		expect(update.params).toEqual(["2026-08-04"]);
		expect(remove.params).toEqual(["2026-08-04"]);
	});

	it("clears the dose and its audit text together", async () => {
		const { db, statements } = fakeDb([1, 0]);
		await clearMelatonin(db, "2026-08-04");
		expect(statements[0].sql).toContain("melatonin_input_text = NULL");
	});
});

describe("getSleepSummary date range", () => {
	it("rejects a reversed range instead of reporting an empty stretch", async () => {
		const { db } = fakeDb([]);
		await expect(getSleepSummary(db, "2026-08-08", "2026-08-01")).rejects.toThrow(
			/start_date .* is after end_date/,
		);
	});

	it("allows a single-day range", async () => {
		const { db } = fakeDb([]);
		await expect(getSleepSummary(db, "2026-08-04", "2026-08-04")).resolves.toEqual([]);
	});
});

describe("configured sleep window", () => {
	const BOUNDARY = "2026-08-10";
	const OLD = "00:00-08:00";
	const NEW = "03:00-11:00";

	it("reports the window a night was measured under", () => {
		expect(sleepWindowFor("2026-07-25")).toBe(OLD);
		expect(sleepWindowFor("2026-08-11")).toBe(NEW);
	});

	it("puts the boundary date itself in the new epoch", () => {
		expect(sleepWindowFor(BOUNDARY)).toBe(NEW);
		expect(sleepWindowFor("2026-08-09")).toBe(OLD);
	});

	it("falls back to the first epoch for a date before any recorded window", () => {
		expect(sleepWindowFor("2020-01-01")).toBe(OLD);
	});

	it("tags every night returned by a read", () => {
		const night = sleepNightFromRow({ ...fullRow, logical_date: "2026-08-11" });
		expect(night.configured_sleep_window).toBe(NEW);
	});

	it("stays on a night that has nothing but a dose", () => {
		const night = sleepNightFromRow({ logical_date: "2026-07-20", melatonin_mg: 3 });
		expect(night.configured_sleep_window).toBe(OLD);
	});
});

describe("sleepWindowWarnings", () => {
	it("says nothing for a range entirely before the change", () => {
		expect(sleepWindowWarnings("2026-07-20", "2026-08-09")).toEqual([]);
	});

	it("says nothing for a range entirely after the change", () => {
		expect(sleepWindowWarnings("2026-08-10", "2026-08-20")).toEqual([]);
	});

	it("warns once for a range spanning the change, naming the date and both windows", () => {
		const [warning, ...rest] = sleepWindowWarnings("2026-08-01", "2026-08-15");
		expect(rest).toEqual([]);
		expect(warning).toContain("2026-08-10");
		expect(warning).toContain("00:00-08:00");
		expect(warning).toContain("03:00-11:00");
	});

	it("does not warn on a single day, which spans nothing", () => {
		expect(sleepWindowWarnings("2026-08-10", "2026-08-10")).toEqual([]);
		expect(sleepWindowWarnings("2026-08-09", "2026-08-09")).toEqual([]);
	});

	it("warns on the tightest range that actually crosses", () => {
		expect(sleepWindowWarnings("2026-08-09", "2026-08-10")).toHaveLength(1);
	});
});

describe("log_melatonin input validation", () => {
	const dose = logMelatoninInput.dose_mg;
	const date = logMelatoninInput.date;

	it("rejects a dose above the ceiling, and accepts one at it", () => {
		expect(dose.safeParse(99999).success).toBe(false);
		expect(dose.safeParse(MAX_MELATONIN_MG).success).toBe(true);
		expect(dose.safeParse(3).success).toBe(true);
	});

	it("still rejects zero and negative doses", () => {
		expect(dose.safeParse(0).success).toBe(false);
		expect(dose.safeParse(-1).success).toBe(false);
	});

	it("rejects a night beyond the one now beginning", () => {
		expect(date.safeParse("2030-01-01").success).toBe(false);
	});

	it("accepts the night now beginning, and any past night", () => {
		expect(date.safeParse(melatoninNight()).success).toBe(true);
		expect(date.safeParse("2026-07-18").success).toBe(true);
	});

	it("keeps the calendar validation it already had", () => {
		expect(date.safeParse("2026-02-30").success).toBe(false);
		expect(date.safeParse("2026-8-4").success).toBe(false);
	});

	it("leaves date and input_text optional", () => {
		expect(date.safeParse(undefined).success).toBe(true);
		expect(logMelatoninInput.input_text.safeParse(undefined).success).toBe(true);
		expect(logMelatoninInput.input_text.safeParse("3mg gummy before bed").success).toBe(true);
	});
});

/** Dispatches by table so the three reads getSleepSummary makes can resolve in any order. */
function fakeDbByTable(rows: { sleep?: Row[]; sleep_diary?: Row[]; intervals?: Row[] }) {
	const db = {
		prepare(sql: string) {
			const results = sql.includes("sleep_diary_intervals")
				? (rows.intervals ?? [])
				: sql.includes("FROM sleep_diary")
					? (rows.sleep_diary ?? [])
					: (rows.sleep ?? []);
			return { bind: () => ({ all: () => Promise.resolve({ results }) }) };
		},
	};
	return db as unknown as D1Database;
}

describe("get_sleep_summary merges the diary", () => {
	it("attaches a diary to the night it belongs to", async () => {
		const db = fakeDbByTable({
			sleep: [{ logical_date: "2026-08-11", sleep_score: 74 }],
			sleep_diary: [{ logical_date: "2026-08-11", attempted: 1 }],
		});
		const [night] = await getSleepSummary(db, "2026-08-11", "2026-08-11");
		expect(night.sleep_score).toBe(74);
		expect(night.diary?.attempted).toBe(true);
	});

	it("surfaces a night that has a diary but no watch data", async () => {
		// The whole point of `attempted`: a night sleep was never achieved writes no sleep row,
		// so driving this off the sleep table alone would hide exactly the useful nights.
		const db = fakeDbByTable({
			sleep: [],
			sleep_diary: [{ logical_date: "2026-08-11", attempted: 0 }],
		});
		const nights = await getSleepSummary(db, "2026-08-11", "2026-08-11");
		expect(nights).toHaveLength(1);
		expect(nights[0].diary?.attempted).toBe(false);
		expect(nights[0].sleep_score).toBeUndefined();
		expect(nights[0].configured_sleep_window).toBe("03:00-11:00");
	});

	it("leaves a night without a diary unchanged", async () => {
		const db = fakeDbByTable({ sleep: [{ logical_date: "2026-08-11", sleep_score: 74 }] });
		const [night] = await getSleepSummary(db, "2026-08-11", "2026-08-11");
		expect(night).not.toHaveProperty("diary");
	});

	it("returns merged nights oldest first", async () => {
		const db = fakeDbByTable({
			sleep: [{ logical_date: "2026-08-11" }],
			sleep_diary: [{ logical_date: "2026-08-09", attempted: 1 }],
		});
		const nights = await getSleepSummary(db, "2026-08-09", "2026-08-11");
		expect(nights.map((n) => n.logical_date)).toEqual(["2026-08-09", "2026-08-11"]);
	});
});

describe("a diary night with no watch data is only sleepless once the sync is done with it", () => {
	const diaryOnly = (date: string) =>
		fakeDbByTable({ sleep: [], sleep_diary: [{ logical_date: date, attempted: 1 }] });

	// The collision this exists to resolve: a diary written this morning and a night sleep was
	// never achieved are the same shape until the sync has had its last attempt at the night.
	it("marks this morning's night as still awaiting the sync", async () => {
		const nights = await getSleepSummary(
			diaryOnly("2026-08-26"),
			"2026-08-26",
			"2026-08-26",
			new Date("2026-08-26T09:00:00-04:00"),
		);
		expect(nights[0].awaiting_sync).toBe(true);
	});

	it("still marks it on the last night inside the backfill window", async () => {
		const nights = await getSleepSummary(
			diaryOnly("2026-08-24"),
			"2026-08-24",
			"2026-08-24",
			new Date("2026-08-26T09:00:00-04:00"),
		);
		expect(nights[0].awaiting_sync).toBe(true);
	});

	it("does not mark a night the sync has finished with", async () => {
		const nights = await getSleepSummary(
			diaryOnly("2026-08-23"),
			"2026-08-23",
			"2026-08-23",
			new Date("2026-08-26T09:00:00-04:00"),
		);
		expect(nights[0].awaiting_sync).toBeUndefined();
		expect(nights[0].diary?.attempted).toBe(true);
	});

	it("never marks a night that already has watch data", async () => {
		const db = fakeDbByTable({
			sleep: [{ logical_date: "2026-08-26", sleep_score: 70 }],
			sleep_diary: [{ logical_date: "2026-08-26", attempted: 1 }],
		});
		const nights = await getSleepSummary(
			db,
			"2026-08-26",
			"2026-08-26",
			new Date("2026-08-26T09:00:00-04:00"),
		);
		expect(nights[0].awaiting_sync).toBeUndefined();
	});
});
