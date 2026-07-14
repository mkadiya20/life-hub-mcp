/**
 * Type registry: maps type→adapter so store/index dispatch generically. The only module
 * aware of every entry type; adding a type = new adapter file + one map row.
 */
import type { ZodRawShape } from "zod";
import type { Entry, Envelope, EntryType } from "@/entry";
import { nutritionAdapter } from "@/adapters/nutrition";
import { bodyweightAdapter } from "@/adapters/bodyweight";
import { tcfMockAdapter } from "@/adapters/tcf-mock";
import { vitalsAdapter } from "@/adapters/vitals";

export interface Adapter<Body, LogInput, EditInput> {
	type: EntryType;
	folder: string; // vault subfolder, e.g. "Nutrition"
	tags: string[]; // Obsidian tags, e.g. ["health/nutrition"]
	logInput: ZodRawShape;
	editInput: ZodRawShape;
	toBody(input: LogInput): Body;
	applyEdit(entry: Envelope & Body, patch: EditInput): Envelope & Body;
	bodyLine(entry: Envelope & Body): string;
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

export const bodyLineFor = (entry: Entry): string => adapter(entry.type).bodyLine(entry);
