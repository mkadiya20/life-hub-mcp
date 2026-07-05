/**
 * R2 storage operations. Pure functions over an R2Bucket so they stay decoupled
 * from the MCP agent and easy to test.
 */
import {
	deserialize,
	type Entry,
	entriesPrefix,
	entryKey,
	type EntryType,
	serialize,
	suffixStem,
} from "@/entry";
import { adapter, bodyLineFor, registry } from "@/registry";

export async function putEntry(bucket: R2Bucket, key: string, entry: Entry): Promise<string> {
	await bucket.put(key, serialize(entry, bodyLineFor(entry)), {
		httpMetadata: { contentType: "text/markdown; charset=utf-8" },
	});
	return key;
}

/** Resolve a stem to an R2 key that no entry occupies, appending `-N` on collision so we
 * never silently overwrite a distinct entry (spec invariant). Same-second collisions are
 * effectively impossible for one manual user, so the probe almost always stops at the base
 * key; the suffix path only fires when a relocate/backfill lands on an occupied stem. */
export async function freeKey(
	bucket: R2Bucket,
	folder: string,
	date: string,
	stem: string,
): Promise<{ key: string; stem: string }> {
	let candidate = stem;
	for (let n = 2; ; n++) {
		const key = entryKey(folder, date, candidate);
		if (!(await bucket.head(key))) {
			return { key, stem: candidate };
		}
		candidate = suffixStem(stem, n);
	}
}

export async function deleteEntry(bucket: R2Bucket, key: string): Promise<void> {
	await bucket.delete(key);
}

/** Returns null if the key is absent. */
export async function getEntry(bucket: R2Bucket, key: string): Promise<Entry | null> {
	const object = await bucket.get(key);
	if (!object) {
		return null;
	}
	return deserialize(await object.text());
}

/** Entries with a logical date in [startDate, endDate] inclusive. A given type prefix-lists
 * that one folder; no type lists every type's folder and merges. The date sorts lexically in
 * the key, so this prefix-lists rather than scanning the whole bucket. */
export async function listEntries(
	bucket: R2Bucket,
	startDate: string,
	endDate: string,
	type?: EntryType,
): Promise<Entry[]> {
	const folders = type ? [adapter(type).folder] : Object.values(registry).map((a) => a.folder);

	const keys: string[] = [];
	for (const folder of folders) {
		let cursor: string | undefined;
		do {
			const page = await bucket.list({ prefix: entriesPrefix(folder), cursor });
			for (const o of page.objects) {
				const date = dateFromKey(o.key);
				if (date !== null && date >= startDate && date <= endDate) {
					keys.push(o.key);
				}
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
	}

	const entries = await Promise.all(
		keys.map(async (key) => {
			const object = await bucket.get(key);
			return object ? deserialize(await object.text()) : null;
		}),
	);

	return entries
		.filter((e): e is Entry => e !== null && (!type || e.type === type))
		.sort((a, b) => a.logged_at.localeCompare(b.logged_at));
}

/** Extract the logical date segment from an entry key. */
function dateFromKey(key: string): string | null {
	const match = key.match(/\/entries\/(\d{4}-\d{2}-\d{2})\//);
	return match ? match[1] : null;
}
