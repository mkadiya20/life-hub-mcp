import { describe, expect, it } from "vitest";
import { diaryNight, logicalDate, logicalTimeStamp, melatoninNight } from "@/logical-date";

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

describe("diaryNight — the night a wake-dated instant belongs to", () => {
	it("names the night that ended this morning, when logged during the day", () => {
		expect(diaryNight(at("2026-08-11T09:00:00-04:00"))).toBe("2026-08-11");
		expect(diaryNight(at("2026-08-11T14:00:00-04:00"))).toBe("2026-08-11");
		expect(diaryNight(at("2026-08-11T17:59:59-04:00"))).toBe("2026-08-11");
	});

	it("switches to the night about to begin at 6pm", () => {
		expect(diaryNight(at("2026-08-11T18:00:00-04:00"))).toBe("2026-08-12");
		expect(diaryNight(at("2026-08-11T23:00:00-04:00"))).toBe("2026-08-12");
	});

	it("keeps a post-midnight instant on the night it is inside", () => {
		expect(diaryNight(at("2026-08-12T00:12:00-04:00"))).toBe("2026-08-12");
	});

	it("gives an 11pm and a 12:30am log the same night", () => {
		expect(diaryNight(at("2026-08-12T00:30:00-04:00"))).toBe(
			diaryNight(at("2026-08-11T23:00:00-04:00")),
		);
	});

	// Still awake at 3am and woke early at 5am read differently and name the same wake date:
	// one will end its sleep today, the other already has.
	it("names today before 6am, under either reading of those hours", () => {
		expect(diaryNight(at("2026-08-12T03:00:00-04:00"))).toBe("2026-08-12");
		expect(diaryNight(at("2026-08-12T05:00:00-04:00"))).toBe("2026-08-12");
		expect(diaryNight(at("2026-08-12T06:00:00-04:00"))).toBe("2026-08-12");
	});

	it("is not the 6am rule — they disagree all evening", () => {
		const evening = at("2026-08-11T23:00:00-04:00");
		expect(logicalDate(evening)).toBe("2026-08-11");
		expect(diaryNight(evening)).toBe("2026-08-12");
	});

	it("never names a night past the future guard, at any hour", () => {
		for (const hour of ["00", "05", "06", "12", "17", "18", "23"]) {
			const instant = at(`2026-08-11T${hour}:30:00-04:00`);
			expect(diaryNight(instant) <= melatoninNight(instant)).toBe(true);
		}
	});

	it("rolls over month, year and DST boundaries", () => {
		expect(diaryNight(at("2026-07-31T23:00:00-04:00"))).toBe("2026-08-01");
		expect(diaryNight(at("2026-12-31T23:00:00-05:00"))).toBe("2027-01-01");
		expect(diaryNight(at("2026-03-07T23:00:00-05:00"))).toBe("2026-03-08");
		expect(diaryNight(at("2026-10-31T23:00:00-04:00"))).toBe("2026-11-01");
	});
});
