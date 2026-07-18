/**
 * Row-level types for the D1 store + the shared envelope<->columns mapping. Separate from
 * entry.ts / registry.ts so adapters import row shapes without an adapter<->registry cycle.
 */
import type { Envelope, EntryType } from "@/entry";

export type Row = Record<string, unknown>;

// Machine-readable table description for the (future) run_analysis tool. Each adapter owns the
// TableSchema for the tables its toRows writes, so the schema doc can't drift from stored columns.
export interface ColumnDoc {
	name: string;
	type: string;
	note?: string;
}

export interface TableSchema {
	table: string;
	purpose: string;
	columns: ColumnDoc[];
	children?: TableSchema[];
	enums?: Record<string, string[]>;
	examples?: { question: string; sql: string }[];
}

/** Child rows for one header, keyed by child table name, e.g. { meal_items: [...] }. */
export type ChildRows = Record<string, Row[]>;

export interface PreparedWrite {
	header: Row;
	children: { table: string; rows: Row[] }[];
}

/** Envelope columns present on EVERY header table; each adapter's TableSchema prepends these. */
export const ENVELOPE_COLUMNS: ColumnDoc[] = [
	{ name: "id", type: "TEXT", note: "ULID primary key; stable identity + tool-facing key" },
	{ name: "stem", type: "TEXT", note: "UNIQUE 'YYYY-MM-DD-HHMMSS' handle; not usually queried" },
	{
		name: "logical_date",
		type: "TEXT",
		note: "YYYY-MM-DD, 6am-Toronto day. THE join key across all log tables; filter on this",
	},
	{ name: "logged_at", type: "TEXT", note: "true UTC instant, ISO 8601" },
	{ name: "updated_at", type: "TEXT", note: "UTC ISO 8601, set on edit; NULL if never edited" },
	{ name: "source", type: "TEXT", note: "always 'claude' for now" },
	{ name: "tags", type: "TEXT", note: "JSON array of Obsidian tags; not a queryable column" },
];

/** Envelope -> header columns. `updated_at` is set by the store on edit, not here. */
export function envelopeToColumns(e: Envelope): Row {
	return {
		id: e.id,
		stem: e.stem,
		logical_date: e.date,
		logged_at: e.logged_at,
		source: e.source,
		tags: JSON.stringify(e.tags ?? []),
	};
}

/** Header columns -> envelope. `type` is supplied by the adapter (implied by its table). */
export function envelopeFromColumns(row: Row, type: EntryType): Envelope {
	return {
		id: row.id as string,
		stem: row.stem as string,
		type,
		tags: parseTags(row.tags),
		date: row.logical_date as string,
		logged_at: row.logged_at as string,
		source: row.source as Envelope["source"],
	};
}

function parseTags(raw: unknown): string[] {
	if (typeof raw !== "string" || raw.length === 0) return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? (parsed as string[]) : [];
	} catch {
		return [];
	}
}

// D1 wants `null` for absent optional columns; entry shapes use `undefined`. These bridge both ways.
export function orNull<T>(v: T | undefined): T | null {
	return v === undefined ? null : v;
}

export function numOrNull(v: unknown): number | undefined {
	return v === null || v === undefined ? undefined : Number(v);
}

export function strOrNull(v: unknown): string | undefined {
	return v === null || v === undefined ? undefined : String(v);
}
