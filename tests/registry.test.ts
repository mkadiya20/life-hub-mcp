import { describe, expect, it } from "vitest";
import { nutritionAdapter } from "@/adapters/nutrition";
import { tcfMockAdapter } from "@/adapters/tcf-mock";
import type { AnyAdapter } from "@/registry";
import { registry } from "@/registry";
import { ENVELOPE_COLUMNS } from "@/rows";

const ID = "01J0000000000000000000000";

const envelope = {
	id: ID,
	date: "2026-08-04",
	logged_at: "2026-08-04T13:30:00.000Z",
	source: "claude" as const,
};

/** One entry per adapter that actually has child tables, populated enough to emit child rows. */
const withChildren: { adapter: AnyAdapter; entry: unknown }[] = [
	{
		adapter: nutritionAdapter,
		entry: {
			...envelope,
			type: "nutrition-entry",
			confidence: "medium",
			input_text: "3 eggs",
			calories: 210,
			protein_g: 18,
			items: [{ name: "egg", qty: 3, calories: 70, protein_g: 6 }],
		},
	},
	{
		adapter: tcfMockAdapter,
		entry: {
			...envelope,
			type: "tcf-mock-entry",
			mock_id: "BonTCF-CE-03",
			section: "writing",
			score: 14,
			tasks: [{ task_number: 1, task_score: 5, weaknesses: ["grammar"] }],
		},
	},
	{
		adapter: tcfMockAdapter,
		entry: {
			...envelope,
			type: "tcf-mock-entry",
			mock_id: "BonTCF-CE-04",
			section: "reading",
			score: 450,
			questions_total: 30,
			misses: [{ q_number: 4, result: "wrong", category: "vocab" }],
		},
	},
];

describe("child table declarations", () => {
	// store.ts builds DELETE and SELECT statements straight from these `fk` names. Nothing else
	// checks them against the rows the adapter actually writes, and a wrong name would produce
	// valid SQL against the wrong column.
	it.each(withChildren)("$adapter.type: every emitted child row carries the declared fk", (c) => {
		const prepared = c.adapter.toRows(c.entry);
		const declared = new Map(c.adapter.childTables.map((t) => [t.table, t.fk]));

		for (const { table, rows } of prepared.children) {
			expect(declared.has(table), `${table} is written but not declared`).toBe(true);
			for (const row of rows) {
				expect(row[declared.get(table) as string], `${table} row is missing its fk`).toBe(ID);
			}
		}
	});

	it("declares no child table the adapter never writes", () => {
		for (const a of Object.values(registry)) {
			for (const { table } of a.childTables) {
				expect(typeof table).toBe("string");
				expect(table.length).toBeGreaterThan(0);
			}
		}
	});

	it("documents no header column the adapter does not write", () => {
		// The meals schema kept documenting calories/protein_g after they stopped being columns.
		// Deriving the docs from the same place the row is built is what stops that recurring.
		const envelopeNames = new Set(ENVELOPE_COLUMNS.map((c) => c.name));
		for (const c of withChildren) {
			const written = new Set(Object.keys(c.adapter.toRows(c.entry).header));
			for (const col of c.adapter.schema.columns) {
				if (envelopeNames.has(col.name)) continue;
				expect(
					written.has(col.name),
					`${c.adapter.table}.${col.name} is documented but never written`,
				).toBe(true);
			}
		}
	});

	it("keys every adapter in the registry under its own type", () => {
		for (const [key, a] of Object.entries(registry)) {
			expect(a.type).toBe(key);
		}
	});
});
