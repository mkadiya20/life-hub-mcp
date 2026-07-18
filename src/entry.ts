/**
 * Shared envelope + typed bodies. The envelope is common to all types, each body owned by a
 * per-type adapter. This file stays registry-free (type-specific behavior is injected as
 * params) to avoid an adapter↔entry import cycle. Persistence is D1 (see src/store.ts +
 * src/rows.ts).
 */
import { ulid } from "ulid";
import type { BodyweightEntry } from "@/adapters/bodyweight";
import type { NutritionEntry } from "@/adapters/nutrition";
import type { TcfMockEntry } from "@/adapters/tcf-mock";
import type { VitalsEntry } from "@/adapters/vitals";
import { logicalDate, logicalTimeStamp } from "@/logical-date";

export type EntryType = "nutrition-entry" | "bodyweight-entry" | "vitals-entry" | "tcf-mock-entry";
export type Source = "claude";

export interface Envelope {
	id: string; // ULID — stable identity + tool-facing key
	stem: string; // 'YYYY-MM-DD-HHMMSS' (+ optional -N); UNIQUE idempotency guard on new writes
	type: EntryType;
	tags: string[]; // nested tags for Obsidian grouping, e.g. ["health/nutrition"]
	date: string; // logical date (6am rule), YYYY-MM-DD
	logged_at: string; // true UTC instant, ISO 8601
	source: Source;
}

// Union of each adapter's entry type (type-only imports, so no runtime cycle).
export type Entry = NutritionEntry | BodyweightEntry | VitalsEntry | TcfMockEntry;

/** Append the next `-N` collision suffix to a stem. Used by the store on a UNIQUE-stem collision. */
export function suffixStem(stem: string, n: number): string {
	return `${stem}-${n}`;
}

/** Build a fresh entry from a body. `stem`'s HHMMSS stays real logging time even when `date` is
 * an explicit backfill; `id` (ULID) is the tool-facing key. */
export function createEntry<T extends EntryType, B>(
	type: T,
	tags: string[],
	body: B,
	explicitDate?: string,
	now: Date = new Date(),
): { entry: Envelope & { type: T } & B; stem: string } {
	const date = explicitDate ?? logicalDate(now);
	const stem = `${date}-${logicalTimeStamp(now)}`;
	const entry = {
		id: ulid(),
		stem,
		type,
		tags,
		date,
		logged_at: now.toISOString(),
		source: "claude" as const,
		...body,
	};
	return { entry, stem };
}
