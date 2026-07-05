import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { z } from "zod";
import { createNutritionEntry, type EntryType, keyFromStem, reStem } from "./entry";
import { GitHubHandler } from "./github-handler";
import {
	applyNutritionEdit,
	dailyTotals,
	editNutritionInput,
	logMealInput,
	toNutritionBody,
} from "./nutrition";
import type { Props } from "./oauth-utils";
import { deleteEntry, getEntry, listEntries, putEntry } from "./store";

const NUTRITION: EntryType = "nutrition-entry";
const json = (data: unknown) => ({
	content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
});

const entryTypeSchema = z.enum(["nutrition-entry"]);
const dateArg = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD");

// Only these GitHub logins may use the server at all. Single-user: add your username.
const ALLOWED_USERNAMES = new Set<string>(["mkadiya20"]);

export class MyMCP extends McpAgent<Env, Record<string, never>, Props> {
	server = new McpServer({
		name: "Life Hub",
		version: "0.1.0",
	});

	private get bucket(): R2Bucket {
		return this.env.BUCKET;
	}

	async init() {
		// Fail closed: an authenticated-but-unlisted user gets no tools.
		if (!ALLOWED_USERNAMES.has(this.props!.login)) {
			return;
		}

		this.server.registerTool(
			"log_meal",
			{
				description:
					"Log a meal as one immutable nutrition entry. Provide per-item macros as " +
					"PER-UNIT values (you estimate them) with a `qty`; entry totals are derived as " +
					"macro x qty. Pass the user's message verbatim as `input_text` (do not " +
					"paraphrase or clean it up — it is the audit record). Omit `date` ONLY when " +
					"logging a meal being eaten right now; the server assigns the current " +
					"6am-Toronto logical date. If the user refers to an earlier meal (yesterday, " +
					"this morning, or any day they missed logging), pass an explicit `date` — the " +
					"server cannot infer a backfill. A mis-dated entry can be moved later with " +
					"edit_entry.",
				inputSchema: logMealInput,
			},
			async (input) => {
				const body = toNutritionBody(input);
				const { entry, key } = createNutritionEntry(body, input.date);
				await putEntry(this.bucket, key, entry);
				return json({ key, entry });
			},
		);

		this.server.registerTool(
			"get_entries",
			{
				description:
					"Fetch entries whose logical date is in [start_date, end_date] inclusive, " +
					"as compact JSON for analysis. Optionally filter by type.",
				inputSchema: {
					start_date: dateArg,
					end_date: dateArg,
					type: entryTypeSchema.optional(),
				},
			},
			async ({ start_date, end_date, type }) => {
				const entries = await listEntries(
					this.bucket,
					start_date,
					end_date,
					type as EntryType | undefined,
				);
				return json({ count: entries.length, entries });
			},
		);

		this.server.registerTool(
			"edit_entry",
			{
				description:
					"Correct an existing nutrition entry, addressed by its `key` (the " +
					"YYYY-MM-DD-HHMMSS stem). Items, meal, confidence, and date can change; " +
					"totals are recomputed from items. Passing `date` moves the entry to that " +
					"logical date (same internal id, new file path) — use this to fix a " +
					"mis-dated backfill. The original input_text is immutable.",
				inputSchema: {
					key: z.string().describe("The entry key / stem, e.g. 2026-06-24-214626"),
					...editNutritionInput,
				},
			},
			async ({ key, ...patch }) => {
				const objectKey = keyFromStem(NUTRITION, key);
				const existing = await getEntry(this.bucket, objectKey);
				if (!existing) {
					throw new Error(`Entry not found: ${key}`);
				}
				const updated = applyNutritionEdit(existing, patch);

				// Moving the date relocates the R2 object; put new before deleting old.
				if (patch.date && patch.date !== existing.date) {
					const { key: newKey } = reStem(NUTRITION, key, patch.date);
					await putEntry(this.bucket, newKey, updated);
					await deleteEntry(this.bucket, objectKey);
					return json({ key: newKey, entry: updated });
				}

				await putEntry(this.bucket, objectKey, updated);
				return json({ key: objectKey, entry: updated });
			},
		);

		this.server.registerTool(
			"delete_entry",
			{
				description:
					"Delete a nutrition entry by its `key` (the YYYY-MM-DD-HHMMSS stem). " +
					"Errors if no such entry exists.",
				inputSchema: {
					key: z.string().describe("The entry key / stem, e.g. 2026-06-24-214626"),
				},
			},
			async ({ key }) => {
				const objectKey = keyFromStem(NUTRITION, key);
				const existing = await getEntry(this.bucket, objectKey);
				if (!existing) {
					throw new Error(`Entry not found: ${key}`);
				}
				await deleteEntry(this.bucket, objectKey);
				return json({ deleted: objectKey });
			},
		);

		this.server.registerTool(
			"get_daily_totals",
			{
				description:
					"Per-day macro rollups for [start_date, end_date] inclusive — calories, " +
					"protein, carbs, fat, and entry count per logical date. For trend questions.",
				inputSchema: {
					start_date: dateArg,
					end_date: dateArg,
				},
			},
			async ({ start_date, end_date }) => {
				const entries = await listEntries(this.bucket, start_date, end_date, NUTRITION);
				return json({ days: dailyTotals(entries) });
			},
		);
	}
}

export default new OAuthProvider({
	apiHandler: MyMCP.serve("/mcp") as never,
	apiRoute: "/mcp",
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: GitHubHandler as never,
	tokenEndpoint: "/token",
});
