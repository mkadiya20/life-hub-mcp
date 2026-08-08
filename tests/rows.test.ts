import { describe, expect, it } from "vitest";
import type { Envelope } from "@/entry";
import { envelopeFromColumns, envelopeToColumns, numOrNull, orNull, strOrNull } from "@/rows";

const envelope: Envelope = {
	id: "01J0000000000000000000000",
	stem: "2026-08-04-093000",
	type: "vitals-entry",
	tags: ["health/vitals"],
	date: "2026-08-04",
	logged_at: "2026-08-04T13:30:00.000Z",
	source: "claude",
};

describe("envelope <-> columns", () => {
	it("round-trips every field", () => {
		const row = envelopeToColumns(envelope);
		expect(envelopeFromColumns(row, "vitals-entry")).toEqual(envelope);
	});

	it("stores tags as a JSON array string", () => {
		expect(envelopeToColumns(envelope).tags).toBe('["health/vitals"]');
	});

	it("takes the type from the caller, since the column does not carry it", () => {
		const row = envelopeToColumns(envelope);
		expect(envelopeFromColumns(row, "nutrition-entry").type).toBe("nutrition-entry");
	});
});

describe("tag parsing", () => {
	const tagsFrom = (raw: unknown) =>
		envelopeFromColumns({ ...envelopeToColumns(envelope), tags: raw }, "vitals-entry").tags;

	it("survives malformed JSON rather than throwing", () => {
		expect(tagsFrom("{not json")).toEqual([]);
	});

	it("rejects valid JSON that is not an array", () => {
		expect(tagsFrom('{"a":1}')).toEqual([]);
		expect(tagsFrom("42")).toEqual([]);
	});

	it("treats an empty or absent column as no tags", () => {
		expect(tagsFrom("")).toEqual([]);
		expect(tagsFrom(null)).toEqual([]);
		expect(tagsFrom(undefined)).toEqual([]);
	});
});

describe("null bridging", () => {
	it("maps undefined to null on the way into D1, leaving other falsy values alone", () => {
		expect(orNull(undefined)).toBeNull();
		expect(orNull(0)).toBe(0);
		expect(orNull("")).toBe("");
		expect(orNull(null)).toBeNull();
	});

	it("keeps a zero on the way out — 0 is a measurement, absence is not", () => {
		expect(numOrNull(0)).toBe(0);
		expect(numOrNull(null)).toBeUndefined();
		expect(numOrNull(undefined)).toBeUndefined();
	});

	it("keeps an empty string on the way out", () => {
		expect(strOrNull("")).toBe("");
		expect(strOrNull(null)).toBeUndefined();
		expect(strOrNull(undefined)).toBeUndefined();
	});

	it("coerces what D1 hands back to the declared type", () => {
		expect(numOrNull("42")).toBe(42);
		expect(strOrNull(42)).toBe("42");
	});
});
