import { describe, expect, it } from "vitest";
import { lastCompletedNight, logicalDate, logicalTimeStamp, melatoninNight } from "@/logical-date";

// Toronto wall-clock times, written with the offset in effect on that date: -04:00 EDT,
// -05:00 EST. DST in 2026 runs 03-08 to 11-01.
const at = (iso: string): Date => new Date(iso);

describe("logicalDate — 6am rule", () => {
	it("files an evening log on that calendar date", () => {
		expect(logicalDate(at("2026-07-27T22:30:00-04:00"))).toBe("2026-07-27");
	});

	it("files a post-midnight log on the previous date", () => {
		expect(logicalDate(at("2026-07-28T00:30:00-04:00"))).toBe("2026-07-27");
	});

	it("rolls over at 6am, not midnight", () => {
		expect(logicalDate(at("2026-07-28T05:59:59-04:00"))).toBe("2026-07-27");
		expect(logicalDate(at("2026-07-28T06:00:00-04:00"))).toBe("2026-07-28");
	});

	it("uses the winter offset in winter", () => {
		expect(logicalDate(at("2026-01-15T07:00:00-05:00"))).toBe("2026-01-15");
	});
});

describe("melatoninNight — wake date of the night a dose precedes", () => {
	it("attributes an 11pm dose to the night that ends the next morning", () => {
		expect(melatoninNight(at("2026-07-27T22:30:00-04:00"))).toBe("2026-07-28");
	});

	it("attributes a 12:30am dose to the same night as the 11pm one", () => {
		const evening = melatoninNight(at("2026-07-27T22:30:00-04:00"));
		const afterMidnight = melatoninNight(at("2026-07-28T00:30:00-04:00"));
		expect(afterMidnight).toBe(evening);
		expect(afterMidnight).toBe("2026-07-28");
	});

	it("is NOT the 6am-rule logical date", () => {
		const instant = at("2026-07-27T22:30:00-04:00");
		expect(melatoninNight(instant)).not.toBe(logicalDate(instant));
	});

	it("crosses into DST — a dose the evening before spring-forward", () => {
		expect(melatoninNight(at("2026-03-07T23:00:00-05:00"))).toBe("2026-03-08");
	});

	it("crosses out of DST — a dose the evening before fall-back", () => {
		expect(melatoninNight(at("2026-10-31T23:00:00-04:00"))).toBe("2026-11-01");
	});

	it("rolls over a month boundary", () => {
		expect(melatoninNight(at("2026-07-31T23:00:00-04:00"))).toBe("2026-08-01");
	});

	it("rolls over a year boundary", () => {
		expect(melatoninNight(at("2026-12-31T23:00:00-05:00"))).toBe("2027-01-01");
	});

	it("rolls over into a leap day", () => {
		expect(melatoninNight(at("2028-02-28T23:00:00-05:00"))).toBe("2028-02-29");
	});
});

describe("logicalTimeStamp", () => {
	it("keeps real wall-clock time, unshifted by the 6am rule", () => {
		const instant = at("2026-07-28T00:30:00-04:00");
		expect(logicalTimeStamp(instant)).toBe("003000");
		expect(logicalDate(instant)).toBe("2026-07-27");
	});
});

describe("lastCompletedNight — the night a diary describes by default", () => {
	// Returns logicalDate() deliberately: the 6am day you are in began at the wake date of the
	// night before it, so the two name the same night. These pin that, not the implementation.
	it("names this morning's night once the day is under way", () => {
		expect(lastCompletedNight(at("2026-08-11T09:00:00-04:00"))).toBe("2026-08-11");
	});

	it("still names it late that evening", () => {
		expect(lastCompletedNight(at("2026-08-11T23:00:00-04:00"))).toBe("2026-08-11");
	});

	it("names yesterday's night while still awake after midnight", () => {
		// 2am and not yet asleep: the most recent completed night ended yesterday morning.
		expect(lastCompletedNight(at("2026-08-11T02:00:00-04:00"))).toBe("2026-08-10");
	});

	it("is NOT the night melatonin would be logged against", () => {
		// melatoninNight looks forward to the night beginning; this looks back at the one that
		// ended. Conflating them is the #7 bug in either direction.
		const evening = at("2026-08-11T23:00:00-04:00");
		expect(lastCompletedNight(evening)).not.toBe(melatoninNight(evening));
	});
});
