/**
 * One declaration per field, from which the mechanical restatements derive: the log and edit
 * Zod shapes, the body type, the column list, the header row mapping, and the schema doc.
 *
 * Only what genuinely differs per type is written by hand — cross-field validation, derived
 * values, and child-table mapping stay in the adapter.
 */
import type { ZodType } from "zod";
import { z } from "zod";
import type { ColumnDoc, Row } from "@/rows";
import { numOrNull, orNull, strOrNull } from "@/rows";
import { dateSchema } from "@/schema";

export interface FieldOptions {
	/** False for an audit field: taken at log time, never patchable. Defaults to true. */
	editable?: boolean;
	/** Column type for the schema doc. Inferred from the Zod type when omitted. */
	sqlType?: "TEXT" | "REAL" | "INTEGER";
	/** Schema-doc note. Falls back to the Zod description. */
	note?: string;
}

export interface FieldDef<T extends ZodType = ZodType> {
	zod: T;
	editable: boolean;
	sqlType: "TEXT" | "REAL" | "INTEGER";
	note?: string;
}

export type FieldMap = Record<string, FieldDef>;

/** Unwrap optional/nullable/default to the type that decides the column's storage class.
 * Reads Zod's internal def, so the storage classes it produces are asserted in tests/fields.test.ts
 * — a Zod upgrade that moves this shows up there rather than as silently wrong schema docs. */
/* oxlint-disable no-underscore-dangle */
function baseType(zod: ZodType): string {
	let def = (zod as { _zod?: { def?: { type?: string; innerType?: ZodType } } })._zod?.def;
	while (def?.innerType) {
		def = (def.innerType as { _zod?: { def?: { type?: string; innerType?: ZodType } } })._zod?.def;
	}
	return def?.type ?? "string";
}
/* oxlint-enable no-underscore-dangle */

export function field<T extends ZodType>(zod: T, opts: FieldOptions = {}): FieldDef<T> {
	const base = baseType(zod);
	return {
		zod,
		editable: opts.editable ?? true,
		sqlType: opts.sqlType ?? (base === "number" ? "REAL" : base === "boolean" ? "INTEGER" : "TEXT"),
		note: opts.note ?? zod.description,
	};
}

type ShapeOf<F extends FieldMap> = { [K in keyof F]: F[K]["zod"] };

/** The stored body. Optional Zod fields become optional keys, which is what z.object already does. */
export type BodyOf<F extends FieldMap> = z.infer<z.ZodObject<ShapeOf<F>>>;

export interface FieldSpec<F extends FieldMap> {
	fields: F;
	columns: string[];
	// Assignable to Zod's ZodRawShape, but keeps the schema methods for callers and tests —
	// ZodRawShape erases them to the bare core type.
	/** Log tool input: every field, plus the optional explicit `date`. */
	logInput: Record<string, ZodType>;
	/** Edit tool input: editable fields only, every one optional, plus `date`. */
	editInput: Record<string, ZodType>;
	/** Narrow a tool input to just the declared fields, dropping envelope concerns like `date`. */
	pick(input: Record<string, unknown>): BodyOf<F>;
	toColumns(body: BodyOf<F>): Row;
	fromColumns(row: Row): BodyOf<F>;
	schemaColumns(): ColumnDoc[];
}

const dateInput = dateSchema
	.optional()
	.describe("YYYY-MM-DD; omit when logging something happening now");

export function fieldSpec<F extends FieldMap>(fields: F): FieldSpec<F> {
	const names = Object.keys(fields);

	const logInput: Record<string, ZodType> = { date: dateInput };
	const editInput: Record<string, ZodType> = { date: dateInput };
	for (const name of names) {
		const f = fields[name];
		logInput[name] = f.zod;
		// An edit patches what it names and leaves the rest, so every field is optional here.
		if (f.editable) editInput[name] = f.zod.optional();
	}

	return {
		fields,
		columns: names,
		logInput,
		editInput,

		pick(input) {
			const body: Record<string, unknown> = {};
			for (const name of names) body[name] = input[name];
			return body as BodyOf<F>;
		},

		toColumns(body) {
			const row: Row = {};
			for (const name of names) row[name] = orNull((body as Record<string, unknown>)[name]);
			return row;
		},

		// D1 hands back untyped columns; the Zod types are the contract that they match.
		fromColumns(row) {
			const body: Record<string, unknown> = {};
			for (const name of names) {
				const f = fields[name];
				body[name] = f.sqlType === "TEXT" ? strOrNull(row[name]) : numOrNull(row[name]);
			}
			return body as BodyOf<F>;
		},

		schemaColumns() {
			return names.map((name): ColumnDoc => {
				const f = fields[name];
				return f.note ? { name, type: f.sqlType, note: f.note } : { name, type: f.sqlType };
			});
		},
	};
}

/** A patch names what it changes; an absent key means "leave it", never "clear it". */
export function definedOnly<T extends object>(patch: T): Partial<T> {
	return Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<T>;
}
