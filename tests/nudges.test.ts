import { beforeEach, describe, expect, it, vi } from "vitest";
import { NUDGES, runDueNudges } from "@/nudges";
import type { Row } from "@/rows";

const at = (iso: string): Date => new Date(iso);

const nudge = (name: string) => {
	const found = NUDGES.find((n) => n.name === name);
	if (!found) throw new Error(`no nudge named ${name}`);
	return found;
};

/**
 * Answers each query by the table it names, so a nudge's silence check can be driven without
 * caring about statement order.
 */
function fakeDb(rowsFor: Record<string, Row[]> = {}) {
	const queries: string[] = [];
	const db = {
		prepare(sql: string) {
			queries.push(sql);
			const table =
				Object.keys(rowsFor).find((t) => new RegExp(`\\b${t}\\b`).test(sql)) ?? "__none__";
			return {
				bind: () => ({
					all: () => Promise.resolve({ results: rowsFor[table] ?? [] }),
					run: () => Promise.resolve({ meta: { changes: 0 } }),
				}),
			};
		},
	};
	return { db: db as unknown as D1Database, queries };
}

const envWith = (db: D1Database): Env =>
	({ DB: db, DISCORD_WEBHOOK_URL: "https://discord.test/hook" }) as unknown as Env;

describe("when each nudge is due", () => {
	// EDT: -04:00. The Toronto hour is what matters, never the UTC one.
	const cases: [string, string, boolean][] = [
		["diary-prompt", "2026-08-12T01:00:00-04:00", true],
		["diary-prompt", "2026-08-12T00:59:00-04:00", false],
		["diary-prompt", "2026-08-12T02:00:00-04:00", false],
		["wake-follow-up", "2026-08-12T13:00:00-04:00", true],
		["wake-follow-up", "2026-08-12T12:00:00-04:00", false],
		["nutrition-check", "2026-08-12T21:00:00-04:00", true],
		["nutrition-check", "2026-08-12T20:00:00-04:00", false],
	];

	for (const [name, iso, expected] of cases) {
		it(`${name} ${expected ? "is" : "is not"} due at ${iso}`, async () => {
			const { torontoClock } = await import("@/logical-date");
			expect(nudge(name).due(torontoClock(at(iso)))).toBe(expected);
		});
	}

	it("fires the weekly check-in only on Sunday", async () => {
		const { torontoClock } = await import("@/logical-date");
		// 2026-08-23 is a Sunday; 2026-08-24 a Monday.
		expect(nudge("weekly-check-in").due(torontoClock(at("2026-08-23T12:00:00-04:00")))).toBe(true);
		expect(nudge("weekly-check-in").due(torontoClock(at("2026-08-24T12:00:00-04:00")))).toBe(false);
		expect(nudge("weekly-check-in").due(torontoClock(at("2026-08-23T11:00:00-04:00")))).toBe(false);
	});
});

// The whole reason the cron is hourly and the gate is in code: a fixed UTC expression names a
// different Toronto hour either side of a switch. DST in 2026 runs 03-08 to 11-01.
describe("the Toronto hour survives both DST switches", () => {
	it("keeps 01:00 at 01:00 in summer and in winter", async () => {
		const { torontoClock } = await import("@/logical-date");
		expect(torontoClock(at("2026-07-15T05:00:00Z")).hour).toBe(1); // EDT, UTC-4
		expect(torontoClock(at("2026-12-15T06:00:00Z")).hour).toBe(1); // EST, UTC-5

		expect(nudge("diary-prompt").due(torontoClock(at("2026-07-15T05:00:00Z")))).toBe(true);
		expect(nudge("diary-prompt").due(torontoClock(at("2026-12-15T06:00:00Z")))).toBe(true);
	});

	it("does not fire an hour early or late across a switch", async () => {
		const { torontoClock } = await import("@/logical-date");
		// The same UTC hour that is 01:00 in summer is 00:00 in winter, and must not fire.
		expect(nudge("diary-prompt").due(torontoClock(at("2026-12-15T05:00:00Z")))).toBe(false);
		expect(nudge("diary-prompt").due(torontoClock(at("2026-07-15T06:00:00Z")))).toBe(false);
	});
});

describe("silence when the record already exists", () => {
	it("says nothing about tonight's diary when the night is already written", async () => {
		const { db } = fakeDb({ sleep_diary: [{ logical_date: "2026-08-12", attempted: 1 }] });
		expect(await nudge("diary-prompt").message(db, at("2026-08-12T01:00:00-04:00"))).toBeNull();
	});

	it("asks when the night has nothing", async () => {
		const { db } = fakeDb();
		const message = await nudge("diary-prompt").message(db, at("2026-08-12T01:00:00-04:00"));
		expect(message).toContain("attempt sleep");
	});

	it("stops the wake follow-up once both ends of the night are in", async () => {
		const { db } = fakeDb({
			sleep_diary: [
				{
					logical_date: "2026-08-12",
					attempted: 1,
					final_wake_at: "2026-08-12T11:00:00-04:00",
					out_of_bed_at: "2026-08-12T11:40:00-04:00",
				},
			],
		});
		expect(await nudge("wake-follow-up").message(db, at("2026-08-12T13:00:00-04:00"))).toBeNull();
	});

	it("asks only for the missing end when the night was opened overnight", async () => {
		const { db } = fakeDb({ sleep_diary: [{ logical_date: "2026-08-12", attempted: 1 }] });
		const message = await nudge("wake-follow-up").message(db, at("2026-08-12T13:00:00-04:00"));
		expect(message).toContain("get out of bed");
		expect(message).not.toContain("Nothing logged for it yet");
	});

	it("asks for the whole night when nothing was logged at all", async () => {
		const { db } = fakeDb();
		const message = await nudge("wake-follow-up").message(db, at("2026-08-12T13:00:00-04:00"));
		expect(message).toContain("Nothing logged for it yet");
	});

	it("says nothing about food once a meal is logged for the logical day", async () => {
		const { db } = fakeDb({ meals: [{ present: 1 }] });
		expect(await nudge("nutrition-check").message(db, at("2026-08-12T21:00:00-04:00"))).toBeNull();
	});

	it("asks about food when the logical day is empty", async () => {
		const { db } = fakeDb();
		expect(await nudge("nutrition-check").message(db, at("2026-08-12T21:00:00-04:00"))).toContain(
			"What did you eat",
		);
	});

	// Nutrition uses the 6am rule, not the wake date: a 1am check still asks about yesterday.
	it("checks food against the 6am logical date", async () => {
		const { db, queries } = fakeDb({ meals: [{ present: 1 }] });
		await nudge("nutrition-check").message(db, at("2026-08-12T01:00:00-04:00"));
		expect(queries.some((q) => q.includes("FROM meals"))).toBe(true);
	});
});

describe("the weekly recap", () => {
	const sunday = at("2026-08-23T12:00:00-04:00");

	it("describes onset without setting a target", async () => {
		const { db } = fakeDb({
			// 561 counts from 18:00, so it reads 03:21; 482 reads 02:02.
			sleep: [
				{ logical_date: "2026-08-21", bedtime_offset_min: 482 },
				{ logical_date: "2026-08-22", bedtime_offset_min: 563 },
				{ logical_date: "2026-08-23", bedtime_offset_min: 690 },
			],
		});
		const message = (await nudge("weekly-check-in").message(db, sunday)) ?? "";

		expect(message).toContain("onset median 03:23");
		expect(message).toContain("range 02:02–05:30");
		expect(message).not.toMatch(/should|target|goal/i);
	});

	it("says so plainly when there are too few nights to describe", async () => {
		const { db } = fakeDb({ sleep: [{ logical_date: "2026-08-23", bedtime_offset_min: 561 }] });
		const message = (await nudge("weekly-check-in").message(db, sunday)) ?? "";
		expect(message).toContain("too few to describe");
	});

	it("reports weight and vitals age, and never falls silent", async () => {
		const { db } = fakeDb({
			weight: [{ d: "2026-08-17" }],
			vitals: [{ d: "2026-08-18" }],
		});
		const message = (await nudge("weekly-check-in").message(db, sunday)) ?? "";
		expect(message).toContain("Weight: last logged 6 days ago");
		expect(message).toContain("Vitals: last logged 5 days ago");
	});

	it("handles a table that has never been written to", async () => {
		const { db } = fakeDb();
		const message = (await nudge("weekly-check-in").message(db, sunday)) ?? "";
		expect(message).toContain("Weight: never logged");
	});
});

describe("dispatch", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it("posts nothing at an hour no nudge claims", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const { db } = fakeDb();
		expect(await runDueNudges(envWith(db), at("2026-08-12T09:00:00-04:00"))).toEqual([]);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("posts the due nudge and reports it", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(null, { status: 204 }));
		const { db } = fakeDb();

		expect(await runDueNudges(envWith(db), at("2026-08-12T01:00:00-04:00"))).toEqual([
			"diary-prompt",
		]);
		expect(fetchSpy).toHaveBeenCalledOnce();
	});

	// A nudge is the least important thing the Worker does.
	it("does not report a nudge Discord refused", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 500 }));
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { db } = fakeDb();
		expect(await runDueNudges(envWith(db), at("2026-08-12T01:00:00-04:00"))).toEqual([]);
	});

	it("survives a nudge that throws", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const db = {
			prepare: () => {
				throw new Error("D1 is down");
			},
		} as unknown as D1Database;
		await expect(runDueNudges(envWith(db), at("2026-08-12T01:00:00-04:00"))).resolves.toEqual([]);
	});

	it("sends nothing when the webhook is not configured", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const { db } = fakeDb();
		const env = { DB: db } as unknown as Env;
		expect(await runDueNudges(env, at("2026-08-12T01:00:00-04:00"))).toEqual([]);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
