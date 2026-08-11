/** Vitals adapter: blood pressure (mmHg) + resting heart rate (BPM).
 * BP is all-or-nothing; every entry needs at least one measurement. */
import { z } from "zod";
import type { Envelope } from "@/entry";
import type { BodyOf } from "@/fields";
import { definedOnly, field, fieldSpec } from "@/fields";
import type { Adapter } from "@/registry";
import type { ChildRows, PreparedWrite, Row, TableSchema } from "@/rows";
import { ENVELOPE_COLUMNS, envelopeFromColumns, envelopeToColumns } from "@/rows";
import { inputTextSchema } from "@/schema";

const fields = {
	systolic_mmhg: field(z.number().positive().optional(), { note: "BP systolic" }),
	diastolic_mmhg: field(z.number().positive().optional(), { note: "BP diastolic" }),
	resting_hr_bpm: field(z.number().positive().optional(), { note: "resting heart rate" }),
	notes: field(z.string().min(1).optional()),
	input_text: field(inputTextSchema.optional(), { editable: false }),
};
const spec = fieldSpec(fields);

export type VitalsBody = BodyOf<typeof fields>;
export type VitalsEntry = Envelope & { type: "vitals-entry" } & VitalsBody;

export type LogVitalsInput = VitalsBody & { date?: string };
export type EditVitalsInput = Partial<VitalsBody> & { date?: string };

type Measurements = Pick<VitalsBody, "systolic_mmhg" | "diastolic_mmhg" | "resting_hr_bpm">;

function assertVitals(v: Measurements) {
	const hasSys = v.systolic_mmhg !== undefined;
	const hasDia = v.diastolic_mmhg !== undefined;
	if (hasSys !== hasDia) {
		throw new Error("systolic and diastolic must be provided together");
	}
	if (!hasSys && v.resting_hr_bpm === undefined) {
		throw new Error("provide blood pressure and/or resting heart rate");
	}
}

function toVitalsBody(input: LogVitalsInput): VitalsBody {
	assertVitals(input);
	return spec.pick(input);
}

function applyVitalsEdit(entry: VitalsEntry, patch: EditVitalsInput): VitalsEntry {
	const merged = { ...entry, ...definedOnly(patch) };
	assertVitals(merged);
	return merged;
}

function toVitalsRows(e: VitalsEntry): PreparedWrite {
	return { header: { ...envelopeToColumns(e), ...spec.toColumns(e) }, children: [] };
}

function vitalsFromRows(header: Row, _children: ChildRows): VitalsEntry {
	return {
		...envelopeFromColumns(header, "vitals-entry"),
		type: "vitals-entry",
		...spec.fromColumns(header),
	};
}

const logDescription =
	"Log a vitals reading as one immutable entry: blood pressure and/or resting heart " +
	"rate. Provide `systolic_mmhg` + `diastolic_mmhg` together (both or neither) and/or " +
	"`resting_hr_bpm`; at least one measurement is required. `notes` optional. Pass the " +
	"user's message verbatim as `input_text` if they gave one. Omit `date` ONLY when " +
	"logging a reading taken right now (6am-Toronto logical date); pass an explicit " +
	"`date` to backfill an earlier day. A mis-dated entry can be moved later with " +
	"edit_vitals.";

const editDescription =
	"Correct a vitals entry by its `id` (the ULID from log_vitals/get_entries). Change " +
	"systolic_mmhg, diastolic_mmhg, resting_hr_bpm, or notes; blood pressure stays " +
	"all-or-nothing and the entry must keep at least one measurement. A normal edit leaves " +
	"the date untouched; pass `date` ONLY to move a mis-dated entry to a different logical " +
	"date.";

const schema: TableSchema = {
	table: "vitals",
	purpose: "one row per vitals reading (blood pressure and/or resting heart rate)",
	columns: [...ENVELOPE_COLUMNS, ...spec.schemaColumns()],
	examples: [
		{
			question: "blood-pressure readings where systolic was elevated",
			sql: "SELECT logical_date, systolic_mmhg, diastolic_mmhg FROM vitals WHERE systolic_mmhg >= 130 ORDER BY logical_date",
		},
	],
};

export const vitalsAdapter: Adapter<VitalsBody, LogVitalsInput, EditVitalsInput> = {
	type: "vitals-entry",
	table: "vitals",
	childTables: [],
	logInput: spec.logInput,
	editInput: spec.editInput,
	logDescription,
	editDescription,
	schema,
	toBody: toVitalsBody,
	applyEdit: applyVitalsEdit,
	toRows: toVitalsRows,
	fromRows: vitalsFromRows,
};
