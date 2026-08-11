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

export interface ChildTable {
	table: string; // e.g. "meal_items"
	fk: string; // the column in `table` holding the header's id, e.g. "meal_id"
}

export interface Adapter<Body, LogInput, EditInput> {
	type: EntryType;
	table: string; // D1 header table, e.g. "meals"
	// Child tables, each naming the column holding the header id. Declared rather than inferred:
	// the FK column name is the child's own business and follows no cross-table convention.
	childTables: ChildTable[];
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
