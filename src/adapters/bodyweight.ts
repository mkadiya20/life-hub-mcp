/** Bodyweight adapter: a flat body (no items, no derived totals). Weight in lbs, waist in inches. */
import { z } from "zod";
import type { Envelope } from "@/entry";
import type { BodyOf } from "@/fields";
import { definedOnly, field, fieldSpec } from "@/fields";
import type { Adapter } from "@/registry";
import type { ChildRows, PreparedWrite, Row, TableSchema } from "@/rows";
import { ENVELOPE_COLUMNS, envelopeFromColumns, envelopeToColumns } from "@/rows";
import { inputTextSchema } from "@/schema";

const fields = {
	weight_lbs: field(z.number().positive(), { note: "pounds" }),
	waist_in: field(z.number().positive().optional(), { note: "inches" }),
	body_fat_pct: field(z.number().positive().max(100).optional(), { note: "percent 0-100" }),
	notes: field(z.string().min(1).optional()),
	input_text: field(inputTextSchema.optional(), { editable: false }),
};
const spec = fieldSpec(fields);

export type BodyweightBody = BodyOf<typeof fields>;
export type BodyweightEntry = Envelope & { type: "bodyweight-entry" } & BodyweightBody;

export type LogWeightInput = BodyweightBody & { date?: string };
export type EditBodyweightInput = Partial<BodyweightBody> & { date?: string };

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
	columns: [...ENVELOPE_COLUMNS, ...spec.schemaColumns()],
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
	logInput: spec.logInput,
	editInput: spec.editInput,
	logDescription,
	editDescription,
	schema,

	toBody: (input) => spec.pick(input),

	applyEdit: (entry, patch) => ({ ...entry, ...definedOnly(patch) }),

	toRows: (e): PreparedWrite => ({
		header: { ...envelopeToColumns(e), ...spec.toColumns(e) },
		children: [],
	}),

	fromRows: (header: Row, _children: ChildRows): BodyweightEntry => ({
		...envelopeFromColumns(header, "bodyweight-entry"),
		type: "bodyweight-entry",
		...spec.fromColumns(header),
	}),
};
