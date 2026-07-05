/** Bodyweight adapter: a flat body (no items, no derived totals). Weight in lbs, waist in inches. */
import { z } from "zod";
import type { Envelope } from "@/entry";
import type { Adapter } from "@/registry";
import { dateSchema, inputTextSchema } from "@/schema";

export interface BodyweightBody {
	weight_lbs: number;
	waist_in?: number;
	body_fat_pct?: number;
	notes?: string;
	input_text?: string;
}

export type BodyweightEntry = Envelope & { type: "bodyweight-entry" } & BodyweightBody;

export const logWeightInput = {
	weight_lbs: z.number().positive(),
	waist_in: z.number().positive().optional(),
	body_fat_pct: z.number().positive().max(100).optional(),
	notes: z.string().min(1).optional(),
	input_text: inputTextSchema.optional(),
	date: dateSchema.optional(),
};

export type LogWeightInput = {
	weight_lbs: number;
	waist_in?: number;
	body_fat_pct?: number;
	notes?: string;
	input_text?: string;
	date?: string;
};

/** Editable fields; `date` moves the entry (handled by the tool). */
export const editBodyweightInput = {
	weight_lbs: z.number().positive().optional(),
	waist_in: z.number().positive().optional(),
	body_fat_pct: z.number().positive().max(100).optional(),
	notes: z.string().min(1).optional(),
	date: dateSchema.optional(),
};

export type EditBodyweightInput = {
	weight_lbs?: number;
	waist_in?: number;
	body_fat_pct?: number;
	notes?: string;
	date?: string;
};

// Body = the input fields verbatim; `date` is an envelope concern, dropped.
function toBodyweightBody(input: LogWeightInput): BodyweightBody {
	return {
		weight_lbs: input.weight_lbs,
		waist_in: input.waist_in,
		body_fat_pct: input.body_fat_pct,
		notes: input.notes,
		input_text: input.input_text,
	};
}

function applyBodyweightEdit(entry: BodyweightEntry, patch: EditBodyweightInput): BodyweightEntry {
	return {
		...entry,
		date: patch.date ?? entry.date,
		weight_lbs: patch.weight_lbs ?? entry.weight_lbs,
		waist_in: patch.waist_in ?? entry.waist_in,
		body_fat_pct: patch.body_fat_pct ?? entry.body_fat_pct,
		notes: patch.notes ?? entry.notes,
	};
}

function bodyweightBodyLine(e: BodyweightEntry): string {
	const parts = [`Weight — ${e.weight_lbs} lb`];
	if (e.waist_in !== undefined) parts.push(`waist ${e.waist_in}"`);
	if (e.body_fat_pct !== undefined) parts.push(`${e.body_fat_pct}% bf`);
	return parts.join(", ");
}

export const bodyweightAdapter: Adapter<BodyweightBody, LogWeightInput, EditBodyweightInput> = {
	type: "bodyweight-entry",
	folder: "Bodyweight",
	tags: ["health/bodyweight"],
	logInput: logWeightInput,
	editInput: editBodyweightInput,
	toBody: toBodyweightBody,
	applyEdit: applyBodyweightEdit,
	bodyLine: bodyweightBodyLine,
};
