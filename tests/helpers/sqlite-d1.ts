import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

/**
 * A D1-shaped wrapper over in-memory SQLite, for tests where the SQL is the thing under test and
 * a fake that records statements would not notice a mistake in it.
 */
export function sqliteD1(migrations: string[]): { sqlite: DatabaseSync; db: D1Database } {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON");
	for (const migration of migrations) {
		sqlite.exec(readFileSync(`migrations/${migration}`, "utf8"));
	}

	const bound = (sql: string, params: SQLInputValue[]) => ({
		all: () => Promise.resolve({ results: sqlite.prepare(sql).all(...params) }),
		run: () => {
			const { changes } = sqlite.prepare(sql).run(...params);
			return Promise.resolve({ meta: { changes: Number(changes) } });
		},
	});
	const prepare = (sql: string) => ({
		...bound(sql, []),
		bind: (...params: SQLInputValue[]) => bound(sql, params),
	});
	const batch = async (statements: { run: () => Promise<unknown> }[]) => {
		sqlite.exec("BEGIN");
		try {
			const results = [];
			for (const statement of statements) results.push(await statement.run());
			sqlite.exec("COMMIT");
			return results;
		} catch (error) {
			sqlite.exec("ROLLBACK");
			throw error;
		}
	};
	return { sqlite, db: { prepare, batch } as unknown as D1Database };
}

export const STRENGTH_MIGRATIONS = [
	"0008_strength.sql",
	"0009_strength_review.sql",
	"0010_strength_program.sql",
	"0012_watch_targets.sql",
];
