/**
 * Daily records: tables keyed on `logical_date` with at most one row per date, accreted over
 * time rather than inserted once. The other shape Life Hub stores — see `src/registry.ts` for
 * events, which carry a ULID and allow many rows per date.
 *
 * Writes are column-scoped by construction: an upsert names only the columns it owns, so a
 * table with more than one writer (see `sleep`, written by both the Garmin sync and the
 * melatonin tools) cannot clobber another writer's columns.
 */
import type { ColumnDoc, Row } from "@/rows";
import { numOrNull, strOrNull } from "@/rows";

/** One row. Every column is optional — absent means unmeasured, never zero. */
export type DailyRow<N extends string, T extends string, B extends string = never> = {
	logical_date: string;
} & Partial<Record<N, number>> &
	Partial<Record<T, string>> &
	Partial<Record<B, boolean>>;

export interface ClearSpec {
	/** Columns to null. All of them must belong to the caller's writer. */
	columns: readonly string[];
	/**
	 * Non-NULL here means there was something to clear; drives the `absent` outcome. Omit to ask
	 * instead whether any of `columns` is non-NULL, which is what a caller clearing a set chosen
	 * per call wants — there is no one column that stands for "this row holds something".
	 */
	presentColumn?: string;
	/**
	 * SQL predicate true when nothing outside the caller's columns is left in the row. Omit on a
	 * table whose row carries meaning of its own: the row is then never dropped, and `removed`
	 * cannot come back.
	 */
	orphanWhen?: string;
}

/**
 * `cleared` — the columns are nulled and the rest of the row is untouched.
 * `removed` — the row held nothing else, so it went too.
 * `absent` — there was nothing to clear.
 */
export type ClearOutcome = "cleared" | "removed" | "absent";

export function dailyRecord<N extends string, T extends string, B extends string = never>(
	table: string,
	numeric: readonly N[],
	text: readonly T[],
	// SQLite has no boolean. These are stored 0/1 and read back as true/false, so a caller
	// never has to remember which columns are secretly integers.
	boolean: readonly B[] = [] as readonly B[],
) {
	return {
		table,
		numeric,
		text,
		boolean,

		/** Row -> record. A NULL column is left OFF rather than emitted as null, so an unmeasured
		 * field reads as absent instead of a wall of nulls. */
		fromRow(row: Row): DailyRow<N, T, B> {
			const record = { logical_date: String(row.logical_date) } as DailyRow<N, T, B>;
			for (const col of numeric) {
				const value = numOrNull(row[col]);
				if (value !== undefined) (record as Record<string, unknown>)[col] = value;
			}
			for (const col of text) {
				const value = strOrNull(row[col]);
				if (value !== undefined) (record as Record<string, unknown>)[col] = value;
			}
			for (const col of boolean) {
				const value = numOrNull(row[col]);
				if (value !== undefined) (record as Record<string, unknown>)[col] = value !== 0;
			}
			return record;
		},

		/** Column docs for the schema doc, derived from the declared columns. */
		schemaColumns(): ColumnDoc[] {
			return [
				{ name: "logical_date", type: "TEXT", note: "YYYY-MM-DD; the primary key" },
				...numeric.map((name): ColumnDoc => ({ name, type: "REAL" })),
				...text.map((name): ColumnDoc => ({ name, type: "TEXT" })),
				...boolean.map((name): ColumnDoc => ({ name, type: "INTEGER", note: "0/1" })),
			];
		},

		/** Rows whose logical date is in [startDate, endDate] inclusive, oldest first. */
		async readRange(db: D1Database, startDate: string, endDate: string): Promise<Row[]> {
			// An inverted range matches no rows, which is indistinguishable from a genuinely empty
			// stretch. Reject it so a transposed argument is a visible error, not an empty answer.
			if (startDate > endDate) {
				throw new Error(`start_date (${startDate}) is after end_date (${endDate})`);
			}
			const { results } = await db
				.prepare(
					`SELECT * FROM ${table} WHERE logical_date >= ? AND logical_date <= ? ORDER BY logical_date`,
				)
				.bind(startDate, endDate)
				.all<Row>();
			return results;
		},

		/**
		 * Set `values` for one date. `onInsert` supplies columns needed only to satisfy NOT NULL
		 * when the row does not exist yet; they are deliberately absent from the UPDATE clause, so
		 * an existing row keeps whatever another writer put there.
		 *
		 * Returned as a statement rather than run, so a caller with child rows can batch it ahead
		 * of them — D1 enforces child foreign keys, so the parent must land first.
		 */
		upsertStatement(
			db: D1Database,
			date: string,
			values: Record<string, unknown>,
			onInsert: Record<string, unknown> = {},
		): D1PreparedStatement {
			const owned = Object.keys(values);
			const all = ["logical_date", ...owned, ...Object.keys(onInsert)];
			const placeholders = all.map(() => "?").join(", ");
			const assignments = owned.map((c) => `${c} = excluded.${c}`).join(", ");
			return db
				.prepare(
					`INSERT INTO ${table} (${all.join(", ")}) VALUES (${placeholders}) ` +
						`ON CONFLICT(logical_date) DO UPDATE SET ${assignments}`,
				)
				.bind(date, ...owned.map((c) => values[c]), ...Object.values(onInsert));
		},

		async upsert(
			db: D1Database,
			date: string,
			values: Record<string, unknown>,
			onInsert: Record<string, unknown> = {},
		): Promise<void> {
			await this.upsertStatement(db, date, values, onInsert).run();
		},

		/**
		 * Null the caller's columns for one date, and drop the row when `orphanWhen` says nothing
		 * else was in it.
		 *
		 * The UPDATE's presence guard is load-bearing, not redundant: SQLite counts a matched row
		 * as changed even when the value is identical, so without it a date that never had a value
		 * would report `cleared`.
		 */
		async clear(db: D1Database, date: string, spec: ClearSpec): Promise<ClearOutcome> {
			if (spec.columns.length === 0) throw new Error("clear needs at least one column");

			const nulls = spec.columns.map((c) => `${c} = NULL`).join(", ");
			const present = spec.presentColumn
				? `${spec.presentColumn} IS NOT NULL`
				: spec.columns.map((c) => `${c} IS NOT NULL`).join(" OR ");
			const statements = [
				db
					.prepare(`UPDATE ${table} SET ${nulls} WHERE logical_date = ? AND (${present})`)
					.bind(date),
			];

			if (spec.orphanWhen !== undefined) {
				// After the UPDATE the caller's columns are NULL, so this asks what ELSE is left.
				const emptied = spec.presentColumn
					? `${spec.presentColumn} IS NULL`
					: spec.columns.map((c) => `${c} IS NULL`).join(" AND ");
				statements.push(
					db
						.prepare(
							`DELETE FROM ${table} WHERE logical_date = ? ` +
								`AND (${emptied}) AND ${spec.orphanWhen}`,
						)
						.bind(date),
				);
			}

			const [update, remove] = await db.batch(statements);
			if ((update?.meta.changes ?? 0) === 0) return "absent";
			return (remove?.meta.changes ?? 0) > 0 ? "removed" : "cleared";
		},

		/** Remove one date's row outright. Declared child tables go with it, cascaded by D1. */
		async deleteRow(db: D1Database, date: string): Promise<boolean> {
			const { meta } = await db
				.prepare(`DELETE FROM ${table} WHERE logical_date = ?`)
				.bind(date)
				.run();
			return (meta.changes ?? 0) > 0;
		},
	};
}
