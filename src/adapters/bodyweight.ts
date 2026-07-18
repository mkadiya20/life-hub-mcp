/** Bodyweight adapter: a flat body (no items, no derived totals). Weight in lbs, waist in inches. */
import { z } from "zod";
import type { Envelope } from "@/entry";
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

/** Editable fields; passing `date` re-dates the entry (updates its logical_date). */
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

function toWeightRows(e: BodyweightEntry): PreparedWrite {
	return {
		header: {
			...envelopeToColumns(e),
			weight_lbs: e.weight_lbs,
			waist_in: orNull(e.waist_in),
			body_fat_pct: orNull(e.body_fat_pct),
			notes: orNull(e.notes),
			input_text: orNull(e.input_text),
		},
		children: [],
	};
}

function weightFromRows(header: Row, _children: ChildRows): BodyweightEntry {
	return {
		...envelopeFromColumns(header, "bodyweight-entry"),
		type: "bodyweight-entry",
		weight_lbs: Number(header.weight_lbs),
		waist_in: numOrNull(header.waist_in),
		body_fat_pct: numOrNull(header.body_fat_pct),
		notes: strOrNull(header.notes),
		input_text: strOrNull(header.input_text),
	};
}

const logDescription =
	"Log a bodyweight measurement as one immutable entry. `weight_lbs` is required; " +
	"`waist_in`, `body_fat_pct`, and `notes` are optional. Pass the user's message " +
	"verbatim as `input_text` if they gave one. Omit `date` ONLY when logging a " +
	"weigh-in taken right now (6am-Toronto logical date); pass an explicit `date` to " +
	"backfill an earlier day. A mis-dated entry can be moved later with edit_weight.";

const editDescription =
	"Correct a bodyweight entry by its `id` (the ULID from log_weight/get_entries). Change " +
	"weight_lbs, waist_in, body_fat_pct, or notes. A normal edit leaves the date untouched; " +
	"pass `date` ONLY to move a mis-dated entry to a different logical date.";

const schema: TableSchema = {
	table: "weight",
	purpose: "one row per bodyweight measurement",
	columns: [
		...ENVELOPE_COLUMNS,
		{ name: "weight_lbs", type: "REAL", note: "pounds" },
		{ name: "waist_in", type: "REAL", note: "inches, or NULL" },
		{ name: "body_fat_pct", type: "REAL", note: "percent 0-100, or NULL" },
		{ name: "notes", type: "TEXT", note: "optional" },
		{ name: "input_text", type: "TEXT", note: "user's original message, or NULL" },
	],
	examples: [
		{
			question: "weight trend over time",
			sql: "SELECT logical_date, weight_lbs FROM weight ORDER BY logical_date",
		},
	],
};

export const bodyweightAdapter: Adapter<BodyweightBody, LogWeightInput, EditBodyweightInput> = {
	type: "bodyweight-entry",
	table: "weight",
	childTables: [],
	tags: ["health/bodyweight"],
	logInput: logWeightInput,
	editInput: editBodyweightInput,
	logDescription,
	editDescription,
	schema,
	toBody: toBodyweightBody,
	applyEdit: applyBodyweightEdit,
	toRows: toWeightRows,
	fromRows: weightFromRows,
};
