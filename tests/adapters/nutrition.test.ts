import { describe, expect, it } from "vitest";
import type { NutritionEntry, NutritionItem } from "@/adapters/nutrition";
import { applyNutritionEdit, dailyTotals, toNutritionBody } from "@/adapters/nutrition";

const item = (over: Partial<NutritionItem> = {}): NutritionItem => ({
	name: "egg",
	qty: 1,
	calories: 70,
	protein_g: 6,
	...over,
});

const body = (items: NutritionItem[]) =>
	toNutritionBody({ items, confidence: "medium", input_text: "3 eggs" });

const entry = (over: Partial<NutritionEntry>): NutritionEntry => ({
	id: "01J0000000000000000000000",
	stem: "2026-08-04-093000",
	type: "nutrition-entry",
	tags: ["health/nutrition"],
	date: "2026-08-04",
	logged_at: "2026-08-04T13:30:00.000Z",
	source: "claude",
	calories: 0,
	protein_g: 0,
	confidence: "medium",
	input_text: "x",
	items: [],
	...over,
});

describe("deriving entry totals from items", () => {
	it("multiplies per-unit macros by qty", () => {
		const totals = body([item({ qty: 3 })]);
		expect(totals.calories).toBe(210);
		expect(totals.protein_g).toBe(18);
	});

	it("sums across items", () => {
		const totals = body([item({ qty: 2 }), item({ name: "oatmeal", calories: 150, protein_g: 5 })]);
		expect(totals.calories).toBe(290);
		expect(totals.protein_g).toBe(17);
	});

	it("rounds away float accumulation noise", () => {
		const totals = body([item({ qty: 3, protein_g: 20.23 })]);
		expect(totals.protein_g).toBe(60.7);
	});

	it("leaves an optional macro undefined when NO item reports it", () => {
		const totals = body([item(), item()]);
		expect(totals.carbs_g).toBeUndefined();
		expect(totals.fat_g).toBeUndefined();
	});

	it("counts a non-reporting item as zero once ANY item reports that macro", () => {
		const totals = body([item({ carbs_g: 12 }), item()]);
		expect(totals.carbs_g).toBe(12);
		expect(totals.fat_g).toBeUndefined();
	});
});

describe("applyNutritionEdit", () => {
	const original = entry({ ...body([item({ qty: 3 })]), meal: "breakfast" });

	it("recomputes totals when items change", () => {
		const edited = applyNutritionEdit(original, { items: [item({ qty: 1 })] });
		expect(edited.calories).toBe(70);
		expect(edited.protein_g).toBe(6);
	});

	it("leaves totals alone when only metadata changes", () => {
		const edited = applyNutritionEdit(original, { meal: "lunch" });
		expect(edited.meal).toBe("lunch");
		expect(edited.calories).toBe(210);
	});

	it("re-dates without touching anything else", () => {
		const edited = applyNutritionEdit(original, { date: "2026-08-01" });
		expect(edited.date).toBe("2026-08-01");
		expect(edited.calories).toBe(210);
		expect(edited.id).toBe(original.id);
	});
});

describe("dailyTotals", () => {
	const meals = [
		entry({ date: "2026-08-04", calories: 500, protein_g: 30, carbs_g: 40, fat_g: 10 }),
		entry({ date: "2026-08-04", calories: 300, protein_g: 20, carbs_g: 25, fat_g: 5 }),
		entry({ date: "2026-08-02", calories: 700, protein_g: 45, carbs_g: 60, fat_g: 20 }),
	];

	it("groups by logical date and counts entries", () => {
		const days = dailyTotals(meals);
		expect(days.map((d) => [d.date, d.entries])).toEqual([
			["2026-08-02", 1],
			["2026-08-04", 2],
		]);
	});

	it("sums each macro within a day", () => {
		const [, aug4] = dailyTotals(meals);
		expect(aug4).toMatchObject({ calories: 800, protein_g: 50, carbs_g: 65, fat_g: 15 });
	});

	it("sorts ascending by date regardless of input order", () => {
		const days = dailyTotals(meals);
		expect(days.map((d) => d.date)).toEqual(["2026-08-02", "2026-08-04"]);
	});

	it("counts an entry with unknown carbs as zero in the rollup", () => {
		const [day] = dailyTotals([entry({ date: "2026-08-04", calories: 100, protein_g: 10 })]);
		expect(day.carbs_g).toBe(0);
		expect(day.fat_g).toBe(0);
	});

	it("rounds the summed macros", () => {
		const [day] = dailyTotals([
			entry({ date: "2026-08-04", calories: 0, protein_g: 0.1 }),
			entry({ date: "2026-08-04", calories: 0, protein_g: 0.2 }),
		]);
		expect(day.protein_g).toBe(0.3);
	});

	it("omits days with no entries — it summarises what was logged, not a calendar", () => {
		expect(dailyTotals([])).toEqual([]);
		expect(dailyTotals(meals).map((d) => d.date)).not.toContain("2026-08-03");
	});
});
