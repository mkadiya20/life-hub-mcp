/** Vitals adapter: flat body for blood pressure (mmHg) + resting heart rate (BPM).
 * BP is all-or-nothing; every entry needs at least one measurement. */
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

export interface VitalsBody {
	systolic_mmhg?: number;
	diastolic_mmhg?: number;
	resting_hr_bpm?: number;
	notes?: string;
	input_text?: string;
}

export type VitalsEntry = Envelope & { type: "vitals-entry" } & VitalsBody;

export const logVitalsInput = {
	systolic_mmhg: z.number().positive().optional(),
	diastolic_mmhg: z.number().positive().optional(),
	resting_hr_bpm: z.number().positive().optional(),
	notes: z.string().min(1).optional(),
	input_text: inputTextSchema.optional(),
	date: dateSchema.optional(),
};

export type LogVitalsInput = {
	systolic_mmhg?: number;
	diastolic_mmhg?: number;
	resting_hr_bpm?: number;
	notes?: string;
	input_text?: string;
	date?: string;
};

export const editVitalsInput = {
	systolic_mmhg: z.number().positive().optional(),
	diastolic_mmhg: z.number().positive().optional(),
	resting_hr_bpm: z.number().positive().optional(),
	notes: z.string().min(1).optional(),
	date: dateSchema.optional(),
};

export type EditVitalsInput = {
	systolic_mmhg?: number;
	diastolic_mmhg?: number;
	resting_hr_bpm?: number;
	notes?: string;
	date?: string;
};

function assertVitals(v: Pick<VitalsBody, "systolic_mmhg" | "diastolic_mmhg" | "resting_hr_bpm">) {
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
	return {
		systolic_mmhg: input.systolic_mmhg,
		diastolic_mmhg: input.diastolic_mmhg,
		resting_hr_bpm: input.resting_hr_bpm,
		notes: input.notes,
		input_text: input.input_text,
	};
}

function applyVitalsEdit(entry: VitalsEntry, patch: EditVitalsInput): VitalsEntry {
	const merged = {
		...entry,
		date: patch.date ?? entry.date,
		systolic_mmhg: patch.systolic_mmhg ?? entry.systolic_mmhg,
		diastolic_mmhg: patch.diastolic_mmhg ?? entry.diastolic_mmhg,
		resting_hr_bpm: patch.resting_hr_bpm ?? entry.resting_hr_bpm,
		notes: patch.notes ?? entry.notes,
	};
	assertVitals(merged);
	return merged;
}

function toVitalsRows(e: VitalsEntry): PreparedWrite {
	return {
		header: {
			...envelopeToColumns(e),
			systolic_mmhg: orNull(e.systolic_mmhg),
			diastolic_mmhg: orNull(e.diastolic_mmhg),
			resting_hr_bpm: orNull(e.resting_hr_bpm),
			notes: orNull(e.notes),
			input_text: orNull(e.input_text),
		},
		children: [],
	};
}

function vitalsFromRows(header: Row, _children: ChildRows): VitalsEntry {
	return {
		...envelopeFromColumns(header, "vitals-entry"),
		type: "vitals-entry",
		systolic_mmhg: numOrNull(header.systolic_mmhg),
		diastolic_mmhg: numOrNull(header.diastolic_mmhg),
		resting_hr_bpm: numOrNull(header.resting_hr_bpm),
		notes: strOrNull(header.notes),
		input_text: strOrNull(header.input_text),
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
	columns: [
		...ENVELOPE_COLUMNS,
		{ name: "systolic_mmhg", type: "REAL", note: "BP systolic; NULL unless BP recorded" },
		{ name: "diastolic_mmhg", type: "REAL", note: "BP diastolic; NULL unless BP recorded" },
		{ name: "resting_hr_bpm", type: "REAL", note: "resting heart rate; NULL if not recorded" },
		{ name: "notes", type: "TEXT", note: "optional" },
		{ name: "input_text", type: "TEXT", note: "user's original message, or NULL" },
	],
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
	tags: ["health/vitals"],
	logInput: logVitalsInput,
	editInput: editVitalsInput,
	logDescription,
	editDescription,
	schema,
	toBody: toVitalsBody,
	applyEdit: applyVitalsEdit,
	toRows: toVitalsRows,
	fromRows: vitalsFromRows,
};
