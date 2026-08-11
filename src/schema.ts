/** Zod pieces shared across adapters; type-specific fields live in each adapter. */
import { z } from "zod";
import { melatoninNight } from "@/logical-date";

// Format + real-calendar-date check (rejects 2026-13-45, 2026-02-30, etc.).
function isCalendarDate(s: string): boolean {
	const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
	if (!m) return false;
	const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
	const dt = new Date(Date.UTC(y, mo - 1, d));
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export const dateSchema = z.string().refine(isCalendarDate, "date must be a valid YYYY-MM-DD");

/** The user's original message, verbatim. Adapters apply `.optional()` where it isn't required. */
export const inputTextSchema = z
	.string()
	.min(1)
	.describe("The user's original message, verbatim. Do not paraphrase or clean it up.");

/**
 * A night identified by its WAKE date, no later than the night now beginning. Bounds the sleep
 * tools: a dose or a diary cannot be recorded for a night further ahead than tonight, which is
 * what stops a typo like 2030-01-01 creating a row nothing will ever sync to.
 */
export const sleepNightDateSchema = dateSchema.refine(
	(d) => d <= melatoninNight(),
	"date cannot be after the night now beginning",
);
