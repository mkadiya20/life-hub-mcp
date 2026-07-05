/**
 * Nutrition adapter: validates log_meal input and derives entry totals from items.
 * Future entry types add a sibling adapter; the envelope and read tools stay generic.
 */
import { z } from "zod";
import type { Envelope } from "@/entry";
import type { Adapter } from "@/registry";
import { dateSchema, inputTextSchema } from "@/schema";

export type Meal = "breakfast" | "lunch" | "dinner" | "snack";
export type Confidence = "low" | "medium" | "high";

export interface NutritionItem {
	name: string;
	qty: number;
	unit?: string;
	calories: number;
	protein_g: number;
	carbs_g?: number;
	fat_g?: number;
}

export interface NutritionBody {
	meal?: Meal;
	calories: number;
	protein_g: number;
	carbs_g?: number;
	fat_g?: number;
	confidence: Confidence;
	input_text: string;
	items: NutritionItem[];
}

export type NutritionEntry = Envelope & { type: "nutrition-entry" } & NutritionBody;

// Round to 1 decimal to strip float-accumulation noise (e.g. 60.699999999999996 → 60.7).
const round1 = (n: number) => Math.round(n * 10) / 10;

export const mealSchema = z.enum(["breakfast", "lunch", "dinner", "snack"]);
export const confidenceSchema = z.enum(["low", "medium", "high"]);

// Macros are per single unit; entry totals multiply by qty (see deriveTotals).
export const itemSchema = z.object({
	name: z.string().min(1),
	qty: z.number().positive().describe("number of units; multiplies the per-unit macros"),
	unit: z.string().min(1).optional(),
	calories: z.number().nonnegative().describe("calories per unit"),
	protein_g: z.number().nonnegative().describe("protein grams per unit"),
	carbs_g: z.number().nonnegative().optional().describe("carb grams per unit"),
	fat_g: z.number().nonnegative().optional().describe("fat grams per unit"),
});

export const logMealInput = {
	items: z.array(itemSchema).min(1),
	meal: mealSchema.optional(),
	confidence: confidenceSchema.default("medium"),
	input_text: inputTextSchema,
	date: dateSchema.optional(),
};

export type LogMealInput = {
	items: z.infer<typeof itemSchema>[];
	meal?: z.infer<typeof mealSchema>;
	confidence: z.infer<typeof confidenceSchema>;
	input_text: string;
	date?: string;
};

type Item = z.infer<typeof itemSchema>;

const sum = (items: Item[], pick: (i: Item) => number) =>
	round1(items.reduce((total, item) => total + pick(item) * item.qty, 0));

/** Entry totals = Σ(per-unit macro × qty). Optional macros stay undefined unless at least
 * one item reports them (so "unknown" is not stored as 0). */
function deriveTotals(
	items: Item[],
): Pick<NutritionBody, "calories" | "protein_g" | "carbs_g" | "fat_g"> {
	const hasCarbs = items.some((i) => i.carbs_g !== undefined);
	const hasFat = items.some((i) => i.fat_g !== undefined);
	return {
		calories: sum(items, (i) => i.calories),
		protein_g: sum(items, (i) => i.protein_g),
		carbs_g: hasCarbs ? sum(items, (i) => i.carbs_g ?? 0) : undefined,
		fat_g: hasFat ? sum(items, (i) => i.fat_g ?? 0) : undefined,
	};
}

export function toNutritionBody(input: LogMealInput): NutritionBody {
	return {
		meal: input.meal,
		...deriveTotals(input.items),
		confidence: input.confidence,
		input_text: input.input_text,
		items: input.items,
	};
}

/** Editable fields; `date` moves the entry. Everything else (id, type, logged_at, source,
 * input_text) is immutable. */
export const editNutritionInput = {
	items: z.array(itemSchema).min(1).optional(),
	meal: mealSchema.optional(),
	confidence: confidenceSchema.optional(),
	date: dateSchema.optional(),
};

export type EditNutritionInput = {
	items?: Item[];
	meal?: z.infer<typeof mealSchema>;
	confidence?: z.infer<typeof confidenceSchema>;
	date?: string;
};

function nutritionBodyLine(e: NutritionEntry): string {
	const label = e.meal ? `${e.meal[0].toUpperCase()}${e.meal.slice(1)} — ` : "";
	return `${label}${e.input_text}`;
}

/** Recompute totals if items changed; caller persists (and relocates on date change). */
export function applyNutritionEdit(
	entry: NutritionEntry,
	patch: EditNutritionInput,
): NutritionEntry {
	const items = patch.items ?? entry.items;
	return {
		...entry,
		date: patch.date ?? entry.date,
		meal: patch.meal ?? entry.meal,
		confidence: patch.confidence ?? entry.confidence,
		items,
		...deriveTotals(items),
	};
}

export interface DailyTotal {
	date: string;
	entries: number;
	calories: number;
	protein_g: number;
	carbs_g: number;
	fat_g: number;
}

/** Roll up entries into per-day macro totals, sorted by date. Days with no entries are
 * omitted (this is a summary of what was logged, not a calendar). */
export function dailyTotals(entries: NutritionEntry[]): DailyTotal[] {
	const byDate = new Map<string, DailyTotal>();
	for (const e of entries) {
		const day = byDate.get(e.date) ?? {
			date: e.date,
			entries: 0,
			calories: 0,
			protein_g: 0,
			carbs_g: 0,
			fat_g: 0,
		};
		day.entries += 1;
		day.calories += e.calories;
		day.protein_g += e.protein_g;
		day.carbs_g += e.carbs_g ?? 0;
		day.fat_g += e.fat_g ?? 0;
		byDate.set(e.date, day);
	}
	return [...byDate.values()]
		.map((d) => ({
			...d,
			calories: round1(d.calories),
			protein_g: round1(d.protein_g),
			carbs_g: round1(d.carbs_g),
			fat_g: round1(d.fat_g),
		}))
		.sort((a, b) => a.date.localeCompare(b.date));
}

export const nutritionAdapter: Adapter<NutritionBody, LogMealInput, EditNutritionInput> = {
	type: "nutrition-entry",
	folder: "Nutrition",
	tags: ["health/nutrition"],
	logInput: logMealInput,
	editInput: editNutritionInput,
	toBody: toNutritionBody,
	applyEdit: applyNutritionEdit,
	bodyLine: nutritionBodyLine,
};
