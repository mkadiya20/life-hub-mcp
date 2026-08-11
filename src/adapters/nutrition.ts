/**
 * Nutrition adapter: validates log_meal input and derives entry totals from items.
 * Future entry types add a sibling adapter; the envelope and read tools stay generic.
 */
import { z } from "zod";
import type { Envelope } from "@/entry";
import type { BodyOf } from "@/fields";
import { definedOnly, field, fieldSpec } from "@/fields";
import type { Adapter } from "@/registry";
import type { ChildRows, PreparedWrite, Row, TableSchema } from "@/rows";
import {
	ENVELOPE_COLUMNS,
	envelopeFromColumns,
	envelopeToColumns,
	numOrNull,
	orNull,
	strOrNull,
} from "@/rows";
import { inputTextSchema } from "@/schema";

export const mealSchema = z.enum(["breakfast", "lunch", "dinner", "snack"]);
export const confidenceSchema = z.enum(["low", "medium", "high"]);

export type Meal = z.infer<typeof mealSchema>;
export type Confidence = z.infer<typeof confidenceSchema>;

export interface NutritionItem {
	name: string;
	qty: number;
	unit?: string;
	calories: number;
	protein_g: number;
	carbs_g?: number;
	fat_g?: number;
}

// Header columns only. `items` lives in meal_items and the four macro totals are derived from
// them on read, so neither is a column and neither belongs in the spec.
const headerFields = {
	meal: field(mealSchema.optional()),
	confidence: field(confidenceSchema),
	input_text: field(inputTextSchema, { editable: false }),
};
const spec = fieldSpec(headerFields);

interface Totals {
	calories: number;
	protein_g: number;
	carbs_g?: number;
	fat_g?: number;
}

export type NutritionBody = BodyOf<typeof headerFields> & Totals & { items: NutritionItem[] };

export type NutritionEntry = Envelope & { type: "nutrition-entry" } & NutritionBody;

// Round to 1 decimal to strip float-accumulation noise (e.g. 60.699999999999996 → 60.7).
const round1 = (n: number) => Math.round(n * 10) / 10;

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
	...spec.logInput,
	confidence: confidenceSchema.default("medium"),
	items: z.array(itemSchema).min(1),
};

export type LogMealInput = BodyOf<typeof headerFields> & {
	items: z.infer<typeof itemSchema>[];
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
		...spec.pick(input),
		...deriveTotals(input.items),
		items: input.items,
	};
}

/** Editable fields; passing `date` re-dates the entry (updates its logical_date). Everything
 * else (id, type, logged_at, source, input_text) is immutable. */
export const editNutritionInput = {
	...spec.editInput,
	items: z.array(itemSchema).min(1).optional(),
};

export type EditNutritionInput = Partial<BodyOf<typeof headerFields>> & {
	items?: Item[];
	date?: string;
};

/** Caller persists via updateEntry (a plain UPDATE, even when `date` changes — the store is
 * D1). Totals are recomputed because they are part of the entry this returns to the caller;
 * they are simply not written to the header. */
export function applyNutritionEdit(
	entry: NutritionEntry,
	patch: EditNutritionInput,
): NutritionEntry {
	const items = patch.items ?? entry.items;
	return {
		...entry,
		...definedOnly(patch),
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

function toNutritionRows(e: NutritionEntry): PreparedWrite {
	// Totals are NOT stored: meal_items holds the per-unit macros + qty they are summed from,
	// and fromRows recomputes them. A stored copy is what let the items drift out of agreement
	// with the header once already (migration 0002).
	return {
		header: { ...envelopeToColumns(e), ...spec.toColumns(e) },
		children: [
			{
				table: "meal_items",
				rows: e.items.map((it, i) => ({
					meal_id: e.id,
					seq: i,
					name: it.name,
					qty: it.qty,
					unit: orNull(it.unit),
					calories: it.calories,
					protein_g: it.protein_g,
					carbs_g: orNull(it.carbs_g),
					fat_g: orNull(it.fat_g),
				})),
			},
		],
	};
}

function nutritionFromRows(header: Row, children: ChildRows): NutritionEntry {
	const items: NutritionItem[] = (children.meal_items ?? [])
		.slice()
		.sort((a, b) => Number(a.seq) - Number(b.seq))
		.map((r) => ({
			name: String(r.name),
			qty: Number(r.qty),
			unit: strOrNull(r.unit),
			calories: Number(r.calories),
			protein_g: Number(r.protein_g),
			carbs_g: numOrNull(r.carbs_g),
			fat_g: numOrNull(r.fat_g),
		}));
	return {
		...envelopeFromColumns(header, "nutrition-entry"),
		type: "nutrition-entry",
		...spec.fromColumns(header),
		...deriveTotals(items),
		items,
	};
}

const logDescription =
	"Log a meal as one immutable nutrition entry. Provide per-item macros as PER-UNIT " +
	"values (you estimate them) with a `qty`; entry totals are derived as macro x qty. " +
	"Pass the user's message verbatim as `input_text` (do not paraphrase or clean it " +
	"up — it is the audit record). Omit `date` ONLY when logging a meal being eaten " +
	"right now; the server assigns the current 6am-Toronto logical date. If the user " +
	"refers to an earlier meal (yesterday, this morning, or any day they missed " +
	"logging), pass an explicit `date` — the server cannot infer a backfill. A " +
	"mis-dated entry can be moved later with edit_meal.";

const editDescription =
	"Correct a nutrition entry by its `id` (the ULID from log_meal/get_entries). Change " +
	"items, meal, or confidence; totals are recomputed from items. A normal edit leaves " +
	"the date untouched; pass `date` ONLY to move a mis-dated entry to a different logical " +
	"date. The original input_text is immutable.";

const schema: TableSchema = {
	table: "meals",
	purpose: "one row per logged meal; entry-level macro totals live here",
	columns: [
		...ENVELOPE_COLUMNS,
		{ name: "meal", type: "TEXT", note: "nullable" },
		{ name: "confidence", type: "TEXT", note: "LLM estimate quality" },
		{ name: "input_text", type: "TEXT", note: "user's original message, verbatim" },
		{ name: "calories", type: "REAL", note: "entry total = Σ(meal_items.calories × qty)" },
		{ name: "protein_g", type: "REAL", note: "entry total = Σ(protein_g × qty)" },
		{ name: "carbs_g", type: "REAL", note: "entry total; NULL if no item reported carbs" },
		{ name: "fat_g", type: "REAL", note: "entry total; NULL if no item reported fat" },
	],
	enums: {
		meal: ["breakfast", "lunch", "dinner", "snack"],
		confidence: ["low", "medium", "high"],
	},
	children: [
		{
			table: "meal_items",
			purpose: "one row per food item in a meal; macros are PER-UNIT (multiply by qty)",
			columns: [
				{ name: "meal_id", type: "TEXT", note: "FK -> meals.id" },
				{ name: "seq", type: "INTEGER", note: "item order within the meal (0-based)" },
				{ name: "name", type: "TEXT" },
				{ name: "qty", type: "REAL", note: "number of units; MULTIPLIES the per-unit macros" },
				{ name: "unit", type: "TEXT", note: "optional unit label, or NULL" },
				{ name: "calories", type: "REAL", note: "PER-UNIT; consumed = calories × qty" },
				{ name: "protein_g", type: "REAL", note: "PER-UNIT" },
				{ name: "carbs_g", type: "REAL", note: "PER-UNIT, nullable" },
				{ name: "fat_g", type: "REAL", note: "PER-UNIT, nullable" },
			],
		},
	],
	examples: [
		{
			question: "daily calories over a date range",
			sql: "SELECT logical_date, SUM(calories) FROM meals WHERE logical_date BETWEEN '2026-07-01' AND '2026-07-31' GROUP BY logical_date ORDER BY logical_date",
		},
		{
			question: "most-logged food items (uses the per-unit child table)",
			sql: "SELECT name, COUNT(*) n FROM meal_items GROUP BY name ORDER BY n DESC LIMIT 10",
		},
	],
};

export const nutritionAdapter: Adapter<NutritionBody, LogMealInput, EditNutritionInput> = {
	type: "nutrition-entry",
	table: "meals",
	childTables: [{ table: "meal_items", fk: "meal_id" }],
	logInput: logMealInput,
	editInput: editNutritionInput,
	logDescription,
	editDescription,
	schema,
	toBody: toNutritionBody,
	applyEdit: applyNutritionEdit,
	toRows: toNutritionRows,
	fromRows: nutritionFromRows,
};
