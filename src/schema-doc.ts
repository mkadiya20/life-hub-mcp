/**
 * Renders the D1 schema (tables, columns, enums, example queries) into the prose a future
 * `run_analysis` tool embeds in its description. Driven by each adapter's `schema`, so it can't
 * drift from stored columns. The tool itself isn't built yet; this is the source it will consume.
 */
import { catalog } from "@/catalog";
import type { TableSchema } from "@/rows";

function renderColumns(table: TableSchema, indent: string): string[] {
	const lines = [`${indent}${table.table} — ${table.purpose}`];
	for (const col of table.columns) {
		const enumVals = table.enums?.[col.name];
		const enumNote = enumVals ? ` [${enumVals.join("|")}]` : "";
		const note = col.note ? ` — ${col.note}` : "";
		lines.push(`${indent}  ${col.name} ${col.type}${enumNote}${note}`);
	}
	for (const child of table.children ?? []) {
		lines.push(...renderColumns(child, `${indent}  `));
	}
	return lines;
}

/** Full schema doc across every log type: correlation note, tables + columns, example queries. */
export function renderSchemaDoc(): string {
	const schemas = catalog.map((e) => e.schema);

	const tableBlocks = schemas.flatMap((s) => renderColumns(s, "")).join("\n");

	const examples = schemas
		.flatMap((s) => s.examples ?? [])
		.map((ex) => `-- ${ex.question}\n${ex.sql}`)
		.join("\n\n");

	return [
		"SQLite (Cloudflare D1). Tables correlate by sharing the `logical_date` column — JOIN or",
		"filter on it to align them. Two rules produce that column and they are NOT the same: log",
		"tables use a 6am-Toronto day, `sleep` uses the WAKE date of the night. No foreign keys",
		"run between tables of different types; a type's own child tables do have enforced ones.",
		"Read-only: SELECT statements only.",
		"",
		"TABLES:",
		tableBlocks,
		"",
		"EXAMPLE QUERIES:",
		examples,
	].join("\n");
}
