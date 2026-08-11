import { describe, expect, it } from "vitest";
import { definedOnly, field, fieldSpec } from "@/fields";
import { z } from "zod";

const spec = fieldSpec({
	weight_lbs: field(z.number().positive()),
	waist_in: field(z.number().positive().optional()),
	label: field(z.string().min(1).optional()),
	kind: field(z.enum(["a", "b"]).optional()),
	flag: field(z.boolean().optional()),
	input_text: field(z.string().min(1).optional().describe("verbatim"), { editable: false }),
});

describe("input shapes derived from the fields", () => {
	it("offers every field on the log input, plus an optional date", () => {
		expect(Object.keys(spec.logInput).sort()).toEqual(
			["date", "flag", "input_text", "kind", "label", "waist_in", "weight_lbs"].sort(),
		);
	});

	it("drops a non-editable field from the edit input", () => {
		expect(Object.keys(spec.editInput)).not.toContain("input_text");
	});

	it("makes every edit field optional, including ones required on log", () => {
		// weight_lbs is required to log but optional to patch: an edit names what it changes.
		expect(spec.logInput.weight_lbs.safeParse(undefined).success).toBe(false);
		expect(spec.editInput.weight_lbs.safeParse(undefined).success).toBe(true);
	});

	it("keeps each field's own validation on the edit path", () => {
		expect(spec.editInput.weight_lbs.safeParse(-5).success).toBe(false);
		expect(spec.editInput.weight_lbs.safeParse(180).success).toBe(true);
	});

	it("keeps date on both", () => {
		expect(spec.logInput.date.safeParse(undefined).success).toBe(true);
		expect(spec.editInput.date.safeParse("2026-02-30").success).toBe(false);
	});
});

describe("column mapping", () => {
	it("sends an absent optional field to NULL, not to a missing column", () => {
		const row = spec.toColumns({ weight_lbs: 180 });
		expect(row.waist_in).toBeNull();
		expect(row.weight_lbs).toBe(180);
	});

	it("round-trips through columns", () => {
		const body = { weight_lbs: 180, waist_in: 32.5, label: "morning", kind: "a" as const };
		expect(spec.fromColumns(spec.toColumns(body))).toMatchObject(body);
	});

	it("keeps a zero and an empty string coming back, since neither is an absence", () => {
		const back = spec.fromColumns({ weight_lbs: 0, label: "" });
		expect(back.weight_lbs).toBe(0);
		expect(back.label).toBe("");
	});

	it("drops envelope concerns when narrowing a tool input", () => {
		const body = spec.pick({ weight_lbs: 180, date: "2026-08-04", stray: 1 });
		expect(body).not.toHaveProperty("date");
		expect(body).not.toHaveProperty("stray");
		expect(body.weight_lbs).toBe(180);
	});
});

describe("schema doc", () => {
	it("infers the storage class from the Zod type", () => {
		const byName = Object.fromEntries(spec.schemaColumns().map((c) => [c.name, c.type]));
		expect(byName.weight_lbs).toBe("REAL");
		expect(byName.label).toBe("TEXT");
		expect(byName.kind).toBe("TEXT"); // an enum is stored as its text value
		expect(byName.flag).toBe("INTEGER");
	});

	it("falls back to the Zod description for the note", () => {
		const col = spec.schemaColumns().find((c) => c.name === "input_text");
		expect(col?.note).toBe("verbatim");
	});

	it("prefers an explicit note over the description", () => {
		const s = fieldSpec({ x: field(z.number().describe("from zod"), { note: "explicit" }) });
		expect(s.schemaColumns()[0].note).toBe("explicit");
	});
});

describe("definedOnly", () => {
	it("keeps falsy values and drops only undefined", () => {
		expect(definedOnly({ a: 0, b: "", c: undefined, d: null })).toEqual({ a: 0, b: "", d: null });
	});
});
