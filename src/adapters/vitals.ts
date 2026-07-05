/** Vitals adapter: flat body for blood pressure (mmHg) + resting heart rate (BPM).
 * BP is all-or-nothing; every entry needs at least one measurement. */
import { z } from "zod";
import type { Envelope } from "@/entry";
import type { Adapter } from "@/registry";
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

function vitalsBodyLine(e: VitalsEntry): string {
	const parts: string[] = [];
	if (e.systolic_mmhg !== undefined && e.diastolic_mmhg !== undefined) {
		parts.push(`BP ${e.systolic_mmhg}/${e.diastolic_mmhg} mmHg`);
	}
	if (e.resting_hr_bpm !== undefined) parts.push(`RHR ${e.resting_hr_bpm} bpm`);
	return `Vitals — ${parts.join(", ")}`;
}

export const vitalsAdapter: Adapter<VitalsBody, LogVitalsInput, EditVitalsInput> = {
	type: "vitals-entry",
	folder: "Vitals",
	tags: ["health/vitals"],
	logInput: logVitalsInput,
	editInput: editVitalsInput,
	toBody: toVitalsBody,
	applyEdit: applyVitalsEdit,
	bodyLine: vitalsBodyLine,
};
