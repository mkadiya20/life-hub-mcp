/**
 * Everything Life Hub stores, in one list. Four kinds, because they are genuinely different:
 * an `event` carries a ULID and allows many rows per date; a `daily` record is keyed on
 * `logical_date` and holds at most one; a `synced` session allows many rows per date but is
 * identified by the source system's own id and written by the sync, not by a tool; `reference`
 * data is not logged at all: it says what is intended, has no date, and is edited in place.
 *
 * This is for describing the store — schema docs, and anything that needs to enumerate it.
 * Dispatch stays split: `registry` for events, since only they have ULID identity.
 */
import type { TableSchema } from "@/rows";
import { registry } from "@/registry";
import { sleepSchema } from "@/sleep";
import { sleepDiarySchema } from "@/sleep-diary";
import { strengthSchema } from "@/strength";
import { programSchema } from "@/strength-program";

export interface CatalogEntry {
	kind: "event" | "daily" | "synced" | "reference";
	schema: TableSchema;
}

export const catalog: CatalogEntry[] = [
	...Object.values(registry).map((a): CatalogEntry => ({ kind: "event", schema: a.schema })),
	{ kind: "daily", schema: sleepSchema },
	{ kind: "daily", schema: sleepDiarySchema },
	{ kind: "synced", schema: strengthSchema },
	{ kind: "reference", schema: programSchema },
];
