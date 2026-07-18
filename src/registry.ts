/**
 * Type registry: maps type→adapter so store/index dispatch generically. The only module
 * aware of every entry type; adding a type = new adapter file + one map row.
 */
import type { ZodRawShape } from "zod";
import type { Envelope, EntryType } from "@/entry";
import type { ChildRows, PreparedWrite, Row, TableSchema } from "@/rows";
import { nutritionAdapter } from "@/adapters/nutrition";
import { bodyweightAdapter } from "@/adapters/bodyweight";
import { tcfMockAdapter } from "@/adapters/tcf-mock";
import { vitalsAdapter } from "@/adapters/vitals";

export interface Adapter<Body, LogInput, EditInput> {
	type: EntryType;
	table: string; // D1 header table, e.g. "meals"
	childTables: string[]; // child tables to clear on edit/delete, e.g. ["meal_items"]
	tags: string[]; // Obsidian tags, e.g. ["health/nutrition"]
	logInput: ZodRawShape;
	editInput: ZodRawShape;
	logDescription: string; // tool-facing prose, colocated with the input schemas it describes
	editDescription: string;
	schema: TableSchema; // machine-readable table schema for run_analysis (see src/schema-doc.ts)
	toBody(input: LogInput): Body;
	applyEdit(entry: Envelope & Body, patch: EditInput): Envelope & Body;
	toRows(entry: Envelope & Body): PreparedWrite; // full entry -> header row + child rows
	fromRows(header: Row, children: ChildRows): Envelope & Body; // rows -> full entry
}

// Heterogeneous map: each adapter has its own generics, erased here.
export type AnyAdapter = Adapter<any, any, any>;

export const registry: Record<EntryType, AnyAdapter> = {
	"nutrition-entry": nutritionAdapter,
	"bodyweight-entry": bodyweightAdapter,
	"vitals-entry": vitalsAdapter,
	"tcf-mock-entry": tcfMockAdapter,
};

export const adapter = (type: EntryType): AnyAdapter => registry[type];
