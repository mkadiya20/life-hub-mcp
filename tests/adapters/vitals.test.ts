import { describe, expect, it } from "vitest";
import type { VitalsEntry } from "@/adapters/vitals";
import { vitalsAdapter } from "@/adapters/vitals";

const toBody = (input: Parameters<typeof vitalsAdapter.toBody>[0]) => vitalsAdapter.toBody(input);

const entry = (over: Partial<VitalsEntry>): VitalsEntry => ({
	id: "01J0000000000000000000000",
	stem: "2026-08-04-093000",
	type: "vitals-entry",
	tags: ["health/vitals"],
	date: "2026-08-04",
	logged_at: "2026-08-04T13:30:00.000Z",
	source: "claude",
	...over,
});

describe("blood pressure is all-or-nothing", () => {
	it("rejects systolic without diastolic", () => {
		expect(() => toBody({ systolic_mmhg: 120 })).toThrow(/together/);
	});

	it("rejects diastolic without systolic", () => {
		expect(() => toBody({ diastolic_mmhg: 80 })).toThrow(/together/);
	});

	it("accepts the pair", () => {
		expect(toBody({ systolic_mmhg: 120, diastolic_mmhg: 80 })).toMatchObject({
			systolic_mmhg: 120,
			diastolic_mmhg: 80,
		});
	});
});

describe("an entry must carry at least one measurement", () => {
	it("rejects notes with no reading attached", () => {
		expect(() => toBody({ notes: "felt fine" })).toThrow(/blood pressure and\/or resting heart/);
	});

	it("accepts resting heart rate alone", () => {
		expect(toBody({ resting_hr_bpm: 58 }).resting_hr_bpm).toBe(58);
	});

	it("accepts blood pressure alone", () => {
		expect(toBody({ systolic_mmhg: 118, diastolic_mmhg: 76 }).resting_hr_bpm).toBeUndefined();
	});
});

describe("edits keep the invariant", () => {
	it("rejects adding systolic without its diastolic", () => {
		const existing = entry({ resting_hr_bpm: 58 });
		expect(() => vitalsAdapter.applyEdit(existing, { systolic_mmhg: 120 })).toThrow(/together/);
	});

	it("accepts adding a complete pair to a heart-rate-only entry", () => {
		const existing = entry({ resting_hr_bpm: 58 });
		const edited = vitalsAdapter.applyEdit(existing, {
			systolic_mmhg: 120,
			diastolic_mmhg: 80,
		}) as VitalsEntry;
		expect(edited).toMatchObject({ systolic_mmhg: 120, diastolic_mmhg: 80, resting_hr_bpm: 58 });
	});

	it("cannot clear a measurement — an omitted field falls back to the stored one", () => {
		const existing = entry({ systolic_mmhg: 120, diastolic_mmhg: 80, resting_hr_bpm: 58 });
		const edited = vitalsAdapter.applyEdit(existing, { resting_hr_bpm: 61 }) as VitalsEntry;
		expect(edited.systolic_mmhg).toBe(120);
		expect(edited.resting_hr_bpm).toBe(61);
	});

	it("re-dates without disturbing the readings", () => {
		const existing = entry({ resting_hr_bpm: 58 });
		const edited = vitalsAdapter.applyEdit(existing, { date: "2026-08-01" }) as VitalsEntry;
		expect(edited.date).toBe("2026-08-01");
		expect(edited.resting_hr_bpm).toBe(58);
		expect(edited.id).toBe(existing.id);
	});
});

describe("D1 round-trip", () => {
	it("recovers every field, and leaves an unrecorded one absent", () => {
		const original = entry({ resting_hr_bpm: 58, notes: "post-run" });
		const prepared = vitalsAdapter.toRows(original);
		const back = vitalsAdapter.fromRows(prepared.header, {}) as VitalsEntry;
		expect(back).toEqual(original);
		expect(back.systolic_mmhg).toBeUndefined();
	});
});
