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
import { logicalDate } from "@/logical-date";

export type EntryType = "nutrition-entry" | "bodyweight-entry" | "vitals-entry" | "tcf-mock-entry";
export type Source = "claude";

export interface Envelope {
	id: string; // ULID — stable identity + tool-facing key
	type: EntryType;
	date: string; // logical date (6am rule), YYYY-MM-DD
	logged_at: string; // true UTC instant, ISO 8601
	source: Source;
}

// Union of each adapter's entry type (type-only imports, so no runtime cycle).
export type Entry = NutritionEntry | BodyweightEntry | VitalsEntry | TcfMockEntry;

/** Build a fresh entry from a body. `id` (ULID) is the tool-facing key. */
export function createEntry<T extends EntryType, B>(
	type: T,
	body: B,
	explicitDate?: string,
	now: Date = new Date(),
): Envelope & { type: T } & B {
	return {
		id: ulid(),
		type,
		date: explicitDate ?? logicalDate(now),
		logged_at: now.toISOString(),
		source: "claude" as const,
		...body,
	};
}
