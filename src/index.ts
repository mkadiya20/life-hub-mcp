import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { z } from "zod";
import { dailyTotals, type NutritionEntry } from "@/adapters/nutrition";
import { type MockSection, mockStats, type TcfMockEntry } from "@/adapters/tcf-mock";
import { GitHubHandler } from "@/auth/github-handler";
import type { Props } from "@/auth/oauth-utils";
import { createEntry, type Entry, keyFromStem, reStem } from "@/entry";
import { type AnyAdapter, adapter } from "@/registry";
import { dateSchema } from "@/schema";
import { deleteEntry, freeKey, getEntry, listEntries, putEntry } from "@/store";

const json = (data: unknown) => ({
	content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
});

const entryTypeSchema = z.enum([
	"nutrition-entry",
	"bodyweight-entry",
	"vitals-entry",
	"tcf-mock-entry",
]);

const mockSectionSchema = z.enum(["reading", "listening", "writing"]);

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

	/** Register a typed write tool (log_meal, log_weight, …) sharing the create+store handler. */
	private registerWriteTool(a: AnyAdapter, name: string, description: string) {
		this.server.registerTool(
			name,
			{ description, inputSchema: a.logInput },
			async (input: { date?: string }) => {
				const body = a.toBody(input);
				const { entry, stem } = createEntry(a.type, a.folder, a.tags, body, input.date);
				const { key } = await freeKey(this.bucket, a.folder, entry.date, stem);
				await putEntry(this.bucket, key, entry as Entry);
				return json({ key, entry });
			},
		);
	}

	/** Register a typed edit tool (edit_meal, edit_weight, …); `date` relocates the R2 object. */
	private registerEditTool(a: AnyAdapter, name: string, description: string) {
		const keyArg = z.string().describe("The entry key / stem, e.g. 2026-06-24-214626");
		this.server.registerTool(
			name,
			{ description, inputSchema: { key: keyArg, ...a.editInput } },
			async ({ key, ...patch }: { key: string; date?: string }) => {
				const objectKey = keyFromStem(a.folder, key);
				const existing = await getEntry(this.bucket, objectKey);
				if (!existing) {
					throw new Error(`Entry not found: ${key}`);
				}
				const updated = a.applyEdit(existing, patch);

				if (patch.date && patch.date !== existing.date) {
					const { stem: relocated } = reStem(a.folder, key, patch.date);
					const { key: newKey } = await freeKey(this.bucket, a.folder, patch.date, relocated);
					await putEntry(this.bucket, newKey, updated);
					await deleteEntry(this.bucket, objectKey);
					return json({ key: newKey, entry: updated });
				}

				await putEntry(this.bucket, objectKey, updated);
				return json({ key: objectKey, entry: updated });
			},
		);
	}

	async init() {
		// Fail closed: an authenticated-but-unlisted user gets no tools.
		if (!ALLOWED_USERNAMES.has(this.props!.login)) {
			return;
		}

		this.registerWriteTool(
			adapter("nutrition-entry"),
			"log_meal",
			"Log a meal as one immutable nutrition entry. Provide per-item macros as PER-UNIT " +
				"values (you estimate them) with a `qty`; entry totals are derived as macro x qty. " +
				"Pass the user's message verbatim as `input_text` (do not paraphrase or clean it " +
				"up — it is the audit record). Omit `date` ONLY when logging a meal being eaten " +
				"right now; the server assigns the current 6am-Toronto logical date. If the user " +
				"refers to an earlier meal (yesterday, this morning, or any day they missed " +
				"logging), pass an explicit `date` — the server cannot infer a backfill. A " +
				"mis-dated entry can be moved later with edit_entry.",
		);

		this.registerWriteTool(
			adapter("bodyweight-entry"),
			"log_weight",
			"Log a bodyweight measurement as one immutable entry. `weight_lbs` is required; " +
				"`waist_in`, `body_fat_pct`, and `notes` are optional. Pass the user's message " +
				"verbatim as `input_text` if they gave one. Omit `date` ONLY when logging a " +
				"weigh-in taken right now (6am-Toronto logical date); pass an explicit `date` to " +
				"backfill an earlier day. A mis-dated entry can be moved later with edit_entry.",
		);

		this.registerWriteTool(
			adapter("vitals-entry"),
			"log_vitals",
			"Log a vitals reading as one immutable entry: blood pressure and/or resting heart " +
				"rate. Provide `systolic_mmhg` + `diastolic_mmhg` together (both or neither) and/or " +
				"`resting_hr_bpm`; at least one measurement is required. `notes` optional. Pass the " +
				"user's message verbatim as `input_text` if they gave one. Omit `date` ONLY when " +
				"logging a reading taken right now (6am-Toronto logical date); pass an explicit " +
				"`date` to backfill an earlier day. A mis-dated entry can be moved later with " +
				"edit_entry.",
		);

		this.registerWriteTool(
			adapter("tcf-mock-entry"),
			"log_mock",
			"Log one French TCF mock-exam result as an immutable entry. `mock_id` is the mock's " +
				"label (e.g. BonTCF-CE-03); `section` is reading | listening | writing; `score` is " +
				"0–699 for reading/listening or /20 for writing. Body branches by section: for " +
				"READING/LISTENING pass `questions_total` and a `misses[]` array of ONLY the wrong/" +
				"slow questions — each { q_number (1-based, the fatigue signal), result (wrong|slow), " +
				"category, key_term?, note? }. YOU assign `category` from the user's raw recall: " +
				"speed | vocab | inference | grammar | distractor | detail | mishearing | other " +
				"(detail/mishearing are listening-flavored; `other` is a last resort). NEVER tag " +
				"fatigue — it is derived from q_number, not a category. For WRITING pass a `tasks[]` " +
				"array of { task_number, task_score, weaknesses[] (task_response|coherence|" +
				"vocab_range|grammar|register|other), note? } — do NOT pass misses/questions_total. " +
				"Pass the user's raw notes verbatim as `input_text`. Omit `date` ONLY for a mock " +
				"taken today (6am-Toronto logical date); pass an explicit `date` to backfill. A " +
				"mis-logged entry can be fixed with edit_mock.",
		);

		this.server.registerTool(
			"get_entries",
			{
				description:
					"Fetch entries whose logical date is in [start_date, end_date] inclusive, as " +
					"compact JSON for analysis. Omit `type` to get every type (e.g. to overlay " +
					"nutrition against bodyweight); pass `type` to narrow to one.",
				inputSchema: {
					start_date: dateSchema,
					end_date: dateSchema,
					type: entryTypeSchema.optional(),
				},
			},
			async ({ start_date, end_date, type }) => {
				const entries = await listEntries(this.bucket, start_date, end_date, type);
				return json({ count: entries.length, entries });
			},
		);

		this.registerEditTool(
			adapter("nutrition-entry"),
			"edit_meal",
			"Correct a nutrition entry by its `key` (the YYYY-MM-DD-HHMMSS stem). Change items, " +
				"meal, or confidence; totals are recomputed from items. Passing `date` moves the " +
				"entry to that logical date (same internal id, new file path) — use this to fix a " +
				"mis-dated backfill. The original input_text is immutable.",
		);

		this.registerEditTool(
			adapter("bodyweight-entry"),
			"edit_weight",
			"Correct a bodyweight entry by its `key` (the YYYY-MM-DD-HHMMSS stem). Change " +
				"weight_lbs, waist_in, body_fat_pct, or notes. Passing `date` moves the entry to " +
				"that logical date (same internal id, new file path) — use this to fix a mis-dated " +
				"backfill.",
		);

		this.registerEditTool(
			adapter("vitals-entry"),
			"edit_vitals",
			"Correct a vitals entry by its `key` (the YYYY-MM-DD-HHMMSS stem). Change " +
				"systolic_mmhg, diastolic_mmhg, resting_hr_bpm, or notes; blood pressure stays " +
				"all-or-nothing and the entry must keep at least one measurement. Passing `date` " +
				"moves the entry to that logical date (same internal id, new file path) — use this " +
				"to fix a mis-dated backfill.",
		);

		this.registerEditTool(
			adapter("tcf-mock-entry"),
			"edit_mock",
			"Correct a TCF mock entry by its `key` (the YYYY-MM-DD-HHMMSS stem). Change mock_id, " +
				"score, questions_total, or notes; passing `misses` or `tasks` REPLACES the whole " +
				"array (send the full corrected list, not a delta). The section/payload rules still " +
				"apply after the edit (MCQ needs misses+questions_total, writing needs tasks). " +
				"Passing `date` moves the entry to that logical date (same internal id, new file " +
				"path) — use this to fix a mis-dated backfill.",
		);

		this.server.registerTool(
			"delete_entry",
			{
				description:
					"Delete an entry by its `key` (the YYYY-MM-DD-HHMMSS stem) and `type`. Errors " +
					"if no such entry exists.",
				inputSchema: {
					key: z.string().describe("The entry key / stem, e.g. 2026-06-24-214626"),
					type: entryTypeSchema,
				},
			},
			async ({ key, type }) => {
				const objectKey = keyFromStem(adapter(type).folder, key);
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
					start_date: dateSchema,
					end_date: dateSchema,
				},
			},
			async ({ start_date, end_date }) => {
				const entries = await listEntries(this.bucket, start_date, end_date, "nutrition-entry");
				return json({ days: dailyTotals(entries as NutritionEntry[]) });
			},
		);

		this.server.registerTool(
			"get_mock_stats",
			{
				description:
					"TCF mock analytics for [start_date, end_date] inclusive. For reading/listening: " +
					"category distribution, front/mid/back-third distribution (the fatigue signal, by " +
					"q_number), and score trend across mocks. For writing: criterion distribution and " +
					"per-task score trend (which task consistently drags). Omit `section` for all " +
					"sections; pass it to scope to one.",
				inputSchema: {
					start_date: dateSchema,
					end_date: dateSchema,
					section: mockSectionSchema.optional(),
				},
			},
			async ({ start_date, end_date, section }) => {
				const entries = await listEntries(this.bucket, start_date, end_date, "tcf-mock-entry");
				return json(mockStats(entries as TcfMockEntry[], section as MockSection | undefined));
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
