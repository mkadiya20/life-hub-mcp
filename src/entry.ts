/**
 * Shared envelope + typed bodies. Every entry is a markdown file (YAML frontmatter + body
 * line); the envelope is common to all types, each body owned by a per-type adapter. This
 * file stays registry-free (type-specific behavior is injected as params) to avoid an
 * adapter↔entry import cycle.
 */
import { parse, stringify } from "yaml";
import { ulid } from "ulid";
import type { BodyweightEntry } from "@/adapters/bodyweight";
import type { NutritionEntry } from "@/adapters/nutrition";
import type { TcfMockEntry } from "@/adapters/tcf-mock";
import type { VitalsEntry } from "@/adapters/vitals";
import { logicalDate, logicalTimeStamp } from "@/logical-date";

export type EntryType = "nutrition-entry" | "bodyweight-entry" | "vitals-entry" | "tcf-mock-entry";
export type Source = "claude";

export interface Envelope {
	id: string; // ULID
	type: EntryType;
	tags: string[]; // nested tags for Obsidian grouping, e.g. ["health/nutrition"]
	date: string; // logical date (6am rule), YYYY-MM-DD
	logged_at: string; // true UTC instant, ISO 8601
	source: Source;
}

// The Entry union is assembled here from each adapter's exported entry type (type-only
// imports, so no runtime cycle). Each adapter owns its own body + entry shape.
export type Entry = NutritionEntry | BodyweightEntry | VitalsEntry | TcfMockEntry;

// Vault-root container for all entry types; each type's folder/tags come from its adapter.
const ROOT = "Life Hub";

export function entriesPrefix(folder: string): string {
	return `${ROOT}/${folder}/entries/`;
}

export function entryKey(folder: string, date: string, stem: string): string {
	return `${entriesPrefix(folder)}${date}/${stem}.md`;
}

// A stem is `{date}-{HHMMSS}` with an optional `-N` collision suffix (see freeStem).
const STEM_TIME = /^(\d{4}-\d{2}-\d{2})-(\d{6}(?:-\d+)?)$/;

/** Reconstruct the full R2 key from a stem (`{date}-{HHMMSS}`); the date is embedded in it. */
export function keyFromStem(folder: string, stem: string): string {
	const match = stem.match(STEM_TIME);
	if (!match) {
		throw new Error(`Invalid entry key "${stem}" (expected YYYY-MM-DD-HHMMSS)`);
	}
	return entryKey(folder, match[1], stem);
}

/** Re-stem a key onto a new logical date, keeping the original HHMMSS (and any suffix). */
export function reStem(
	folder: string,
	stem: string,
	newDate: string,
): { key: string; stem: string } {
	const match = stem.match(STEM_TIME);
	if (!match) {
		throw new Error(`Invalid entry key "${stem}" (expected YYYY-MM-DD-HHMMSS)`);
	}
	const newStem = `${newDate}-${match[2]}`;
	return { key: entryKey(folder, newDate, newStem), stem: newStem };
}

/** Append the next free `-N` collision suffix to a stem (the base itself is `-1`-free: it
 * has no suffix). Used to honor "never silently overwrite" when two entries collide on a key. */
export function suffixStem(stem: string, n: number): string {
	return `${stem}-${n}`;
}

/** Build a fresh entry from a body, deriving envelope fields from the clock. */
export function createEntry<T extends EntryType, B>(
	type: T,
	folder: string,
	tags: string[],
	body: B,
	explicitDate?: string,
	now: Date = new Date(),
): { entry: Envelope & { type: T } & B; key: string; stem: string } {
	// Stem's date prefix follows the chosen date so it always matches its folder (a
	// backfill date must not desync from the HHMMSS, which stays real logging time).
	const date = explicitDate ?? logicalDate(now);
	const stem = `${date}-${logicalTimeStamp(now)}`;
	const entry = {
		id: ulid(),
		type,
		tags,
		date,
		logged_at: now.toISOString(),
		source: "claude" as const,
		...body,
	};
	return { entry, key: entryKey(folder, date, stem), stem };
}

export function serialize(entry: Entry, bodyLine: string): string {
	const frontmatter = stringify(entry).trimEnd();
	return `---\n${frontmatter}\n---\n\n${bodyLine}\n`;
}

/** Frontmatter only; the body line is derived on write, never read back. */
export function deserialize(markdown: string): Entry {
	const match = markdown.match(/^---\n([\s\S]*?)\n---/);
	if (!match) {
		throw new Error("Entry file has no YAML frontmatter");
	}
	return parse(match[1]) as Entry;
}
