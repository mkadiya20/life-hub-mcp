import { describe, expect, it } from "vitest";
import type { TcfMiss, TcfMockEntry, TcfTask } from "@/adapters/tcf-mock";
import { mockStats, tcfMockAdapter } from "@/adapters/tcf-mock";
import type { ChildRows, Row } from "@/rows";

const mock = (over: Partial<TcfMockEntry>): TcfMockEntry => ({
	id: "01J0000000000000000000000",
	stem: "2026-08-04-093000",
	type: "tcf-mock-entry",
	tags: ["fr/tcf"],
	date: "2026-08-04",
	logged_at: "2026-08-04T13:30:00.000Z",
	source: "claude",
	mock_id: "BonTCF-CE-03",
	section: "reading",
	score: 450,
	...over,
});

const miss = (q_number: number, over: Partial<TcfMiss> = {}): TcfMiss => ({
	q_number,
	result: "wrong",
	category: "vocab",
	...over,
});

/** toRows emits children as a list; fromRows consumes them keyed by table. */
const asChildRows = (children: { table: string; rows: Row[] }[]): ChildRows =>
	Object.fromEntries(children.map((c) => [c.table, c.rows]));

// fromRows returns the adapter's generic `Envelope & Body`, whose `type` is the full EntryType
// union; the narrowing back to this adapter's literal is the caller's.
const roundTrip = (entry: TcfMockEntry): TcfMockEntry => {
	const prepared = tcfMockAdapter.toRows(entry);
	return tcfMockAdapter.fromRows(prepared.header, asChildRows(prepared.children)) as TcfMockEntry;
};

describe("thirds — the fatigue signal, bucketed by q_number", () => {
	// thirdOf uses (q_number - 1) / questions_total, so on a 30-question mock the
	// boundaries fall at q11 (front->mid) and q21 (mid->back).
	const thirdsFor = (...qs: number[]) => {
		const stats = mockStats([mock({ questions_total: 30, misses: qs.map((q) => miss(q)) })]);
		return stats.mcq[0].thirds;
	};

	it("puts the first question and the last of the front third in front", () => {
		expect(thirdsFor(1, 10)).toEqual({ front: 2, mid: 0, back: 0 });
	});

	it("starts the middle third at q11, not q10", () => {
		expect(thirdsFor(11, 20)).toEqual({ front: 0, mid: 2, back: 0 });
	});

	it("starts the back third at q21, and includes the final question", () => {
		expect(thirdsFor(21, 30)).toEqual({ front: 0, mid: 0, back: 2 });
	});

	it("skips thirds entirely when questions_total is unknown, but still counts categories", () => {
		const stats = mockStats([mock({ misses: [miss(5), miss(9)] })]);
		expect(stats.mcq[0].thirds).toEqual({ front: 0, mid: 0, back: 0 });
		expect(stats.mcq[0].categories).toEqual({ vocab: 2 });
		expect(stats.mcq[0].total_misses).toBe(2);
	});
});

describe("mockStats", () => {
	const entries = [
		mock({
			date: "2026-08-04",
			section: "reading",
			questions_total: 30,
			misses: [miss(2), miss(15, { category: "speed" })],
		}),
		mock({ date: "2026-08-01", section: "reading", questions_total: 30, misses: [miss(25)] }),
		mock({ date: "2026-08-02", section: "listening", questions_total: 30, misses: [miss(4)] }),
	];

	it("tallies categories across mocks in a section", () => {
		const [reading] = mockStats(entries, "reading").mcq;
		expect(reading.categories).toEqual({ vocab: 2, speed: 1 });
		expect(reading.mocks).toBe(2);
		expect(reading.total_misses).toBe(3);
	});

	it("sorts the trend by date regardless of input order", () => {
		const [reading] = mockStats(entries, "reading").mcq;
		expect(reading.trend.map((t) => t.date)).toEqual(["2026-08-01", "2026-08-04"]);
		expect(reading.trend.map((t) => t.misses)).toEqual([1, 2]);
	});

	it("scopes to one section when asked", () => {
		const scoped = mockStats(entries, "listening");
		expect(scoped.mcq.map((m) => m.section)).toEqual(["listening"]);
	});

	it("reports both MCQ sections when unscoped", () => {
		expect(mockStats(entries).mcq.map((m) => m.section)).toEqual(["reading", "listening"]);
	});

	it("omits a section with no mocks rather than emitting an empty one", () => {
		expect(mockStats([entries[2]]).mcq.map((m) => m.section)).toEqual(["listening"]);
		expect(mockStats(entries).writing).toBeUndefined();
	});
});

describe("writing stats", () => {
	const task = (task_number: number, task_score: number, weaknesses: TcfTask["weaknesses"] = []) =>
		({ task_number, task_score, weaknesses }) as TcfTask;

	const entries = [
		mock({
			date: "2026-08-04",
			section: "writing",
			score: 14,
			tasks: [task(1, 5, ["grammar"]), task(2, 4, ["coherence", "grammar"])],
		}),
		mock({
			date: "2026-08-01",
			section: "writing",
			score: 12,
			tasks: [task(1, 4), task(2, 3, ["register"])],
		}),
	];

	it("averages each task number across mocks, rounded", () => {
		const writing = mockStats(entries, "writing").writing;
		expect(writing?.by_task).toEqual([
			{ task_number: 1, count: 2, avg_score: 4.5 },
			{ task_number: 2, count: 2, avg_score: 3.5 },
		]);
	});

	it("tallies rubric criteria across every task", () => {
		expect(mockStats(entries, "writing").writing?.criteria).toEqual({
			grammar: 2,
			coherence: 1,
			register: 1,
		});
	});

	it("sorts the task trend by date, then task number", () => {
		const trend = mockStats(entries, "writing").writing?.task_trend ?? [];
		expect(trend.map((t) => [t.date, t.task_number])).toEqual([
			["2026-08-01", 1],
			["2026-08-01", 2],
			["2026-08-04", 1],
			["2026-08-04", 2],
		]);
	});
});

describe("D1 round-trip", () => {
	it("recovers an MCQ entry with its misses", () => {
		const entry = mock({
			questions_total: 30,
			misses: [miss(4, { key_term: "quoique" }), miss(19, { result: "slow", note: "ran out" })],
		});
		expect(roundTrip(entry)).toEqual(entry);
	});

	it("restores misses in seq order even when D1 returns them shuffled", () => {
		const entry = mock({ questions_total: 30, misses: [miss(4), miss(19), miss(27)] });
		const prepared = tcfMockAdapter.toRows(entry);
		const shuffled = prepared.children.map((c) => ({ ...c, rows: [...c.rows].reverse() }));
		const back = tcfMockAdapter.fromRows(prepared.header, asChildRows(shuffled)) as TcfMockEntry;
		expect(back.misses?.map((m) => m.q_number)).toEqual([4, 19, 27]);
	});

	it("regroups writing weaknesses onto the task they belong to", () => {
		const entry = mock({
			section: "writing",
			score: 14,
			tasks: [
				{ task_number: 1, task_score: 5, weaknesses: ["grammar", "register"] },
				{ task_number: 2, task_score: 4, weaknesses: ["coherence"] },
			],
		});
		const back = roundTrip(entry);
		expect(back.tasks).toEqual(entry.tasks);
	});

	it("keeps a task with no weaknesses distinct from one that has them", () => {
		const entry = mock({
			section: "writing",
			score: 9,
			tasks: [
				{ task_number: 1, task_score: 5, weaknesses: [] },
				{ task_number: 2, task_score: 4, weaknesses: ["grammar"] },
			],
		});
		const back = roundTrip(entry);
		expect(back.tasks?.[0].weaknesses).toEqual([]);
		expect(back.tasks?.[1].weaknesses).toEqual(["grammar"]);
	});
});
