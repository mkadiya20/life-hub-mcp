/**
 * D1 storage. Pure functions over a D1Database. Each entry is one header row + zero or more
 * child-table row sets (shapes owned by the adapter's toRows/fromRows). Log types correlate by
 * the shared `logical_date` column, no cross-table FKs.
 *
 * D1 doesn't enforce declared FKs, so child rows are deleted explicitly (never via ON DELETE
 * CASCADE); each write is one db.batch([...]) (an implicit transaction).
 */
import { type Entry, type EntryType, suffixStem } from "@/entry";
import { adapter, registry } from "@/registry";
import type { ChildRows, PreparedWrite, Row } from "@/rows";

/** The header-id FK column for a child table: `meal_id` (nutrition) or `mock_id_fk` (mocks). */
function childFk(table: string): string {
	return table.startsWith("meal_") ? "meal_id" : "mock_id_fk";
}

function insertStmt(db: D1Database, table: string, row: Row): D1PreparedStatement {
	const cols = Object.keys(row);
	const placeholders = cols.map(() => "?").join(", ");
	const sql = `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders})`;
	return db.prepare(sql).bind(...cols.map((c) => row[c]));
}

function deleteChildStatements(db: D1Database, type: EntryType, id: string): D1PreparedStatement[] {
	return adapter(type).childTables.map((table) =>
		db.prepare(`DELETE FROM ${table} WHERE ${childFk(table)} = ?`).bind(id),
	);
}

/** Clear the entry's child tables, then insert the new rows (used by insert + update). */
function childStatements(
	db: D1Database,
	type: EntryType,
	id: string,
	children: PreparedWrite["children"],
): D1PreparedStatement[] {
	const stmts = deleteChildStatements(db, type, id);
	for (const { table, rows } of children) {
		for (const row of rows) stmts.push(insertStmt(db, table, row));
	}
	return stmts;
}

/**
 * Insert a new entry. Honors "never silently overwrite a distinct entry": on a UNIQUE stem
 * collision (astronomically rare for one manual user) the stem is bumped `-N` and retried.
 */
export async function insertEntry(db: D1Database, entry: Entry): Promise<string> {
	const a = adapter(entry.type);
	for (let n = 1; ; n++) {
		const prepared = a.toRows(entry);
		try {
			await db.batch([
				insertStmt(db, a.table, prepared.header),
				...childStatements(db, entry.type, entry.id, prepared.children),
			]);
			return entry.stem;
		} catch (err) {
			if (n < 5 && isStemCollision(err)) {
				entry.stem = suffixStem(baseStem(entry.stem), n + 1);
				continue;
			}
			throw err;
		}
	}
}

/** Overwrite an entry by id (edit). Sets `updated_at`; replaces child rows wholesale. */
export async function updateEntry(db: D1Database, entry: Entry): Promise<void> {
	const a = adapter(entry.type);
	const prepared = a.toRows(entry);
	const header: Row = { ...prepared.header, updated_at: new Date().toISOString() };
	const cols = Object.keys(header).filter((c) => c !== "id");
	const assignments = cols.map((c) => `${c} = ?`).join(", ");
	const update = db
		.prepare(`UPDATE ${a.table} SET ${assignments} WHERE id = ?`)
		.bind(...cols.map((c) => header[c]), entry.id);
	await db.batch([update, ...childStatements(db, entry.type, entry.id, prepared.children)]);
}

/** Load one entry by its ULID id. Returns null if absent. */
export async function getEntry(db: D1Database, type: EntryType, id: string): Promise<Entry | null> {
	const a = adapter(type);
	const header = await db.prepare(`SELECT * FROM ${a.table} WHERE id = ?`).bind(id).first<Row>();
	if (!header) return null;
	const children = await fetchChildren(db, type, [id]);
	return a.fromRows(header, children[id] ?? {}) as Entry;
}

/** Delete one entry by id (header + its child rows). Returns whether a row existed. */
export async function deleteEntry(db: D1Database, type: EntryType, id: string): Promise<boolean> {
	const a = adapter(type);
	const stmts = deleteChildStatements(db, type, id);
	stmts.push(db.prepare(`DELETE FROM ${a.table} WHERE id = ?`).bind(id));
	const results = await db.batch(stmts);
	// header delete is last; its meta.changes tells us whether the entry existed
	return (results[results.length - 1]?.meta.changes ?? 0) > 0;
}

/** Entries with a logical date in [startDate, endDate] inclusive (all types if `type` omitted),
 * children batch-fetched by header id, sorted by logged_at. */
export async function listEntries(
	db: D1Database,
	startDate: string,
	endDate: string,
	type?: EntryType,
): Promise<Entry[]> {
	const types = type ? [type] : (Object.keys(registry) as EntryType[]);
	const entries: Entry[] = [];

	for (const t of types) {
		const a = adapter(t);
		const { results } = await db
			.prepare(
				`SELECT * FROM ${a.table} WHERE logical_date >= ? AND logical_date <= ? ORDER BY logged_at`,
			)
			.bind(startDate, endDate)
			.all<Row>();
		if (results.length === 0) continue;
		const children = await fetchChildren(
			db,
			t,
			results.map((r) => String(r.id)),
		);
		for (const header of results) {
			entries.push(a.fromRows(header, children[String(header.id)] ?? {}) as Entry);
		}
	}

	return entries.sort((x, y) => x.logged_at.localeCompare(y.logged_at));
}

/** Child rows for a set of header ids, grouped as { [headerId]: { [table]: rows } }. */
async function fetchChildren(
	db: D1Database,
	type: EntryType,
	ids: string[],
): Promise<Record<string, ChildRows>> {
	const out: Record<string, ChildRows> = {};
	if (ids.length === 0) return out;
	const a = adapter(type);
	const placeholders = ids.map(() => "?").join(", ");

	for (const table of a.childTables) {
		const fk = childFk(table);
		const { results } = await db
			.prepare(`SELECT * FROM ${table} WHERE ${fk} IN (${placeholders})`)
			.bind(...ids)
			.all<Row>();
		for (const row of results) {
			const parent = String(row[fk]);
			(out[parent] ??= {})[table] ??= [];
			out[parent][table].push(row);
		}
	}
	return out;
}

function isStemCollision(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return /UNIQUE|constraint/i.test(msg) && /stem/i.test(msg);
}

/** Strip an existing `-N` collision suffix (only one trailing a full HHMMSS, so the time survives). */
function baseStem(stem: string): string {
	return stem.replace(/^(\d{4}-\d{2}-\d{2}-\d{6})-\d+$/, "$1");
}
