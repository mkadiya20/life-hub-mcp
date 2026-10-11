import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { z } from "zod";
import { dailyTotals, type NutritionEntry } from "@/adapters/nutrition";
import { type MockSection, mockStats, type TcfMockEntry } from "@/adapters/tcf-mock";
import { GitHubHandler } from "@/auth/github-handler";
import type { Props } from "@/auth/oauth-utils";
import { createEntry, type Entry } from "@/entry";
import { melatoninNight } from "@/logical-date";
import { runDueNudges } from "@/nudges";
import { type AnyAdapter, adapter } from "@/registry";
import { dateSchema, sleepNightDateSchema } from "@/schema";
import {
	clearMelatonin,
	getSleepSummary,
	logMelatonin,
	logMelatoninInput,
	sleepWindowWarnings,
} from "@/sleep";
import {
	CLEARABLE_FIELDS,
	clearSleepDiary,
	deleteSleepDiary,
	logSleepDiary,
	logSleepDiaryInput,
	nightFor,
} from "@/sleep-diary";
import { deleteEntry, getEntry, insertEntry, listEntries, updateEntry } from "@/store";
import { searchGarminExercises } from "@/garmin-exercises";
import {
	getStrengthSession,
	getStrengthSessions,
	reopenStrengthSession,
	reviewStrengthSession,
} from "@/strength";
import {
	addExercise,
	getExerciseProgress,
	getProgram,
	listExercises,
	muscleCoverage,
	nextWorkout,
	setExerciseTarget,
	setWatchUpdates,
	updateSlot,
	watchUpdatesOn,
} from "@/strength-program";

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

	private get db(): D1Database {
		return this.env.DB;
	}

	/** Register a typed write tool (log_meal, log_weight, …); description + schema from the adapter. */
	private registerWriteTool(a: AnyAdapter, name: string) {
		this.server.registerTool(
			name,
			{ description: a.logDescription, inputSchema: a.logInput },
			async (input: { date?: string }) => {
				const body = a.toBody(input);
				const entry = createEntry(a.type, body, input.date);
				await insertEntry(this.db, entry as Entry);
				return json({ id: entry.id, entry });
			},
		);
	}

	/** Register a typed edit tool (edit_meal, …). Loads by ULID id, overwrites in place; passing
	 * `date` just updates the logical_date column (no relocate). Omitting `date` leaves it. */
	private registerEditTool(a: AnyAdapter, name: string) {
		const idArg = z.string().describe("The entry id (ULID) returned by the log/get tools");
		this.server.registerTool(
			name,
			{ description: a.editDescription, inputSchema: { id: idArg, ...a.editInput } },
			async ({ id, ...patch }: { id: string; date?: string }) => {
				const existing = await getEntry(this.db, a.type, id);
				if (!existing) {
					throw new Error(`Entry not found: ${id}`);
				}
				const updated = a.applyEdit(existing, patch);
				await updateEntry(this.db, updated);
				return json({ id, entry: updated });
			},
		);
	}

	async init() {
		// Fail closed: an authenticated-but-unlisted user gets no tools.
		if (!ALLOWED_USERNAMES.has(this.props!.login)) {
			return;
		}

		this.registerWriteTool(adapter("nutrition-entry"), "log_meal");
		this.registerWriteTool(adapter("bodyweight-entry"), "log_weight");
		this.registerWriteTool(adapter("vitals-entry"), "log_vitals");
		this.registerWriteTool(adapter("tcf-mock-entry"), "log_mock");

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
				const entries = await listEntries(this.db, start_date, end_date, type);
				return json({ count: entries.length, entries });
			},
		);

		this.registerEditTool(adapter("nutrition-entry"), "edit_meal");
		this.registerEditTool(adapter("bodyweight-entry"), "edit_weight");
		this.registerEditTool(adapter("vitals-entry"), "edit_vitals");
		this.registerEditTool(adapter("tcf-mock-entry"), "edit_mock");

		this.server.registerTool(
			"delete_entry",
			{
				description:
					"Delete an entry by its `id` (the ULID returned by the log/get tools) and `type`. " +
					"Errors if no such entry exists.",
				inputSchema: {
					id: z.string().describe("The entry id (ULID)"),
					type: entryTypeSchema,
				},
			},
			async ({ id, type }) => {
				const deleted = await deleteEntry(this.db, type, id);
				if (!deleted) {
					throw new Error(`Entry not found: ${id}`);
				}
				return json({ deleted: id });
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
				const entries = await listEntries(this.db, start_date, end_date, "nutrition-entry");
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
				const entries = await listEntries(this.db, start_date, end_date, "tcf-mock-entry");
				return json(mockStats(entries as TcfMockEntry[], section as MockSection | undefined));
			},
		);

		this.server.registerTool(
			"get_sleep_summary",
			{
				description:
					"Nightly sleep rows for [start_date, end_date] inclusive — duration and stages, " +
					"sleep score, bedtime, HRV/resting HR/respiration/SpO2, and the manual " +
					"`melatonin_mg`. For sleep trends and for correlating sleep against melatonin dose. " +
					"Dates here are WAKE dates: a night is filed under the Toronto calendar date it " +
					"ENDED, so `2026-08-04` is the night slept into the morning of the 4th. This is not " +
					"the 6am-day rule the nutrition and vitals tools use. A night missing from the " +
					"results means no watch data for it, and a field missing from a night means that " +
					"measurement is unavailable — neither is a zero. Each night carries the " +
					"`configured_sleep_window` it was measured under; if `warnings` is present the range " +
					"spans a change to that window, and nights on either side are not directly " +
					"comparable, so compare within a window rather than averaging across the change. A night may " +
					"also carry a `diary`: the behavioural record the watch cannot see. A night present with " +
					"a diary but no watch fields is a night sleep was attempted and never achieved — that is " +
					"data, not a gap — UNLESS it carries `awaiting_sync`, which means the Garmin sync may " +
					"still fill it in and the night should not yet be read as sleepless. A diary logged " +
					"this morning normally looks like this.",
				inputSchema: {
					start_date: dateSchema,
					end_date: dateSchema,
				},
			},
			async ({ start_date, end_date }) => {
				const nights = await getSleepSummary(this.db, start_date, end_date);
				const warnings = sleepWindowWarnings(start_date, end_date);
				return json({ count: nights.length, nights, ...(warnings.length > 0 && { warnings }) });
			},
		);

		this.server.registerTool(
			"get_strength_sessions",
			{
				description:
					"Strength training sessions for [start_date, end_date] inclusive, as recorded by the " +
					"Garmin watch and synced nightly, so today's session normally appears tomorrow. Each " +
					"session lists its working sets grouped into exercises, in the order they were done. " +
					"Dates are 6am-Toronto days of the session's start, the same rule the nutrition tools " +
					"use; `start_local` is the watch's own clock in `time_zone`, which follows the wearer " +
					"when travelling. Every exercise has a `label_source`. `workout` means the set was done " +
					"from a planned Garmin workout and the label is exact. `detected` means the watch " +
					"guessed the exercise from wrist motion, and that guess is OFTEN WRONG: report it as " +
					"what the watch recorded, never as fact, and treat `UNKNOWN` as unidentified. " +
					"`confirmed` means the wearer has reviewed the session, so the label is theirs. " +
					"An exercise also has a `name` when it is on the wearer's exercise list. " +
					"`needs_review` marks a session that is not reviewed and has at least one detected " +
					"label; `needs_review_only` returns just those. Reps and weights are entered by hand " +
					"and are usually right, though a weight is sometimes forgotten or a rep count " +
					"mistyped. Each set has a `set_id`, which `review_strength_session` takes. Weights are given in both " +
					"`weight_kg` and `weight_lb`; a set with neither is bodyweight or had no weight " +
					"entered, which is not zero. `volume_kg` is reps x weight summed over the sets that " +
					"have both. `feel` (0-100, higher is stronger) and `effort` (1-10) are the wearer's " +
					"own answers at the end of the session, absent when not answered. A set added by hand " +
					"in Garmin Connect is listed last, whenever it was performed. A session missing from " +
					"the results means none was recorded, and a field missing from a session or set means " +
					"that value is unavailable; neither is a zero. `note` is the wearer's own words.",
				inputSchema: {
					start_date: dateSchema,
					end_date: dateSchema,
					needs_review_only: z.boolean().optional(),
				},
			},
			async ({ start_date, end_date, needs_review_only }) => {
				const sessions = await getStrengthSessions(
					this.db,
					start_date,
					end_date,
					needs_review_only ?? false,
				);
				return json({ count: sessions.length, sessions });
			},
		);

		this.server.registerTool(
			"review_strength_session",
			{
				description:
					"Review one strength session with the wearer: correct what was recorded wrongly, save " +
					"a note, and mark the session reviewed. Read the session with `get_strength_sessions` " +
					"first and show it as exercises and sets. Point out what looks wrong before asking: " +
					"detected or `UNKNOWN` labels, a set with no weight among sets that have one, a rep " +
					"count far from its neighbours. Never guess a correction; ask. Each correction names " +
					"the `set_ids` it applies to and any of: `category` with an optional `exercise` (Garmin " +
					"catalog names, found with `search_strength_exercises`; a category alone is a valid " +
					"label and clears the exercise), `reps`, and `weight` with its `unit` exactly as the " +
					"wearer said it (`weight: null` records no added weight). Fields left out are " +
					"unchanged, and sets not named are confirmed as recorded. `note` is the wearer's own " +
					"words on how the session went; an empty string clears it. Corrections overwrite what " +
					"Garmin recorded, and ANY call marks the session reviewed, after which the nightly " +
					"sync stops updating its sets, so later edits in Garmin Connect will not appear. Call " +
					"with no corrections to confirm a session as recorded. Nothing is saved if any part is " +
					"invalid. Sets cannot be added or removed here; that is done in Garmin Connect before " +
					"the review. `reopen: true`, given alone, undoes the reviewed mark so the sync takes " +
					"the sets back: Garmin's values return on the next nightly sync if the session is " +
					"under 7 days old, and an older one needs a manual re-import. Returns the session as " +
					"it now reads.",
				inputSchema: {
					activity_id: z.number().int(),
					corrections: z
						.array(
							z.object({
								set_ids: z.array(z.string()).min(1),
								category: z.string().optional(),
								exercise: z.string().optional(),
								reps: z.number().int().positive().optional(),
								weight: z.number().positive().nullable().optional(),
								unit: z.enum(["lb", "kg"]).optional(),
							}),
						)
						.optional(),
					note: z.string().optional(),
					reopen: z.boolean().optional(),
				},
			},
			async ({ activity_id, corrections, note, reopen }) => {
				if (reopen) {
					if (corrections !== undefined || note !== undefined) {
						throw new Error("`reopen` is given alone, without corrections or a note");
					}
					if (!(await reopenStrengthSession(this.db, activity_id))) {
						throw new Error(`Strength session not found: ${activity_id}`);
					}
				} else {
					await reviewStrengthSession(this.db, activity_id, { corrections, note });
				}
				return json({ session: await getStrengthSession(this.db, activity_id) });
			},
		);

		this.server.registerTool(
			"search_strength_exercises",
			{
				description:
					"Find the Garmin catalog name for an exercise, for `review_strength_session`. Give a " +
					"few plain words (`lat pulldown`, `dumbbell bench`); every word must appear in the " +
					"category or exercise name. Returns matching `categories` and `exercises` as " +
					"category + exercise pairs, shortest names first. The catalog is Garmin's and has " +
					"gaps, especially for machines: when nothing fits, use the category alone or the " +
					"nearest exercise, tell the wearer which, and put the detail in the session note.",
				inputSchema: { query: z.string().min(1) },
			},
			async ({ query }) => json(searchGarminExercises(query)),
		);

		this.server.registerTool(
			"get_strength_program",
			{
				description:
					"The training program and the exercise list. `workouts` are in rotation order: the " +
					"wearer does them in turn, whatever the weekday, so a missed day just means the next " +
					"one in line. Each slot has its current `exercise`, `sets`, a rep range, and " +
					"`alternatives` in order of preference for when the equipment is taken; `is_main` is " +
					"false while a slot sits on an alternative. `next_workout` is worked out from the " +
					"most recent session that matches a workout (`after` says which); it is advice, not a " +
					"schedule. `coverage` is weekly sets per muscle at `sessions_per_week` (default 4) " +
					"spread evenly over the workouts: `direct_sets` from exercises that train the muscle " +
					"as a primary, `indirect_sets` as a secondary. Muscles are Garmin's, per exercise. " +
					"`exercises` is the full list, including ones no slot uses. Each is tied to exactly " +
					"one Garmin catalog name, which is how recorded sets are matched to it. For an " +
					"exercise with `weight_kind` `assisted`, a recorded weight is help from the machine, " +
					"so a LOWER number is harder; `bodyweight` exercises normally record no weight. " +
					"TARGETS: each slot's `target` is what the nightly sync last worked out and put on " +
					"the watch, never something to recompute here. `weight_lb` is what the watch shows; " +
					"`base_lb` is the weight the progression rule arrived at, and the two differ when the " +
					"exercise has not been done for 10 days or more (10% lighter, 20% after 4 weeks). " +
					"`reason` says why the base is what it is: `top_of_range` (every set reached the top " +
					"of the rep range, so one step was added), `building` (same weight, more reps to " +
					"get), `changed_weight` (the wearer used a different weight and it became the base), " +
					"`history` (taken from the last session before watch workouts began), `manual` (set " +
					"by hand), `not_finished` (a set was left undone, weight held), `no_data` (nothing " +
					"yet: the watch asks the wearer to pick a weight). `flagged` true means the last " +
					"session could not be used as recorded and the target was held: `missing_weight` (a " +
					"set has no weight), `far_from_target` (the weight is more than 30% off, often a " +
					"different exercise done in that slot) or `unmatched_workout`. For a flagged slot, " +
					"offer to review that session with `review_strength_session`; once corrected, the " +
					"next nightly run uses it. A slot with `warmup` gets lighter sets first that do not " +
					"count; `open_last_set` means the last set is for as many reps as possible; `rest` " +
					"`press` waits for the wearer and `timed` moves on by itself. Each workout's `watch` " +
					"says whether it is on Garmin and when it was last updated; a `publish_error` means " +
					"the last update failed and the watch still holds the version from `published_at`, " +
					"which is safe to follow. `watch_updates` off means targets are still worked out " +
					"but the watch is left alone. Everything here is as of the last nightly run.",
				inputSchema: { sessions_per_week: z.number().positive().max(14).optional() },
			},
			async ({ sessions_per_week }) => {
				const workouts = await getProgram(this.db);
				const perWeek = sessions_per_week ?? 4;
				return json({
					workouts,
					next_workout: await nextWorkout(this.db, workouts),
					sessions_per_week: perWeek,
					coverage: muscleCoverage(workouts, perWeek),
					watch_updates: (await watchUpdatesOn(this.db)) ? "on" : "off",
					exercises: await listExercises(this.db),
				});
			},
		);

		this.server.registerTool(
			"get_exercise_progress",
			{
				description:
					"One exercise across sessions in [start_date, end_date] inclusive, oldest first, for " +
					"answering how a lift has gone. `exercise_id` is an id from `get_strength_program`. " +
					"Only trusted sets are counted: those in a reviewed session or done from a watch " +
					"workout, so a session the wearer has not reviewed may be missing. Each session lists " +
					"its sets with reps and weight, `total_reps`, and `best_weight_lb`: the heaviest set, " +
					"or for an `assisted` exercise the least help used. Sessions recorded while " +
					"travelling used different equipment and weights converted by hand, so a step change " +
					"there is not progress or regression. Progress is more reps at a weight, or more " +
					"weight at the same reps; describe what the numbers show and do not prescribe.",
				inputSchema: {
					exercise_id: z.string(),
					start_date: dateSchema,
					end_date: dateSchema,
				},
			},
			async ({ exercise_id, start_date, end_date }) =>
				json(await getExerciseProgress(this.db, exercise_id, start_date, end_date)),
		);

		this.server.registerTool(
			"add_strength_exercise",
			{
				description:
					"Add an exercise to the list, at the wearer's request. `name` is what they call it. " +
					"`garmin_category` and `garmin_exercise` are its Garmin catalog name, found with " +
					"`search_strength_exercises`; it must be a specific exercise, and no other exercise " +
					"on the list may already use it. When Garmin has no name for a machine, pick the " +
					"nearest name nothing else uses and say so: the watch will show Garmin's name. " +
					"`weight_kind` is `added` for external load, `bodyweight` when none is recorded, or " +
					"`assisted` when the recorded weight is help from a machine. Sets already recorded " +
					"under that Garmin name belong to the new exercise from then on. Adding an exercise " +
					"does not put it in the program; use `update_strength_program` for that.",
				inputSchema: {
					name: z.string().min(1),
					garmin_category: z.string(),
					garmin_exercise: z.string(),
					weight_kind: z.enum(["added", "bodyweight", "assisted"]),
				},
			},
			async (exercise) => json({ exercise: await addExercise(this.db, exercise) }),
		);

		this.server.registerTool(
			"update_strength_program",
			{
				description:
					"Change one slot of the training program, ONLY when the wearer asks for the change. " +
					"`workout_id` and `slot` are as `get_strength_program` gives them. `exercise_id` puts " +
					"a different exercise in the slot: one of its `alternatives`, or any exercise on the " +
					"list, which then joins the slot's alternatives. `sets`, `reps_min` and `reps_max` " +
					"change the prescription. Fields left out are unchanged. A one-off substitution " +
					"because equipment was taken is NOT a program change: correct that session with " +
					"`review_strength_session` and leave the program alone. A change that would leave a " +
					"muscle with no direct work is refused. Returns the workout as it now reads.",
				inputSchema: {
					workout_id: z.string(),
					slot: z.number().int().positive(),
					exercise_id: z.string().optional(),
					sets: z.number().int().positive().optional(),
					reps_min: z.number().int().positive().optional(),
					reps_max: z.number().int().positive().optional(),
				},
			},
			async (change) => {
				await updateSlot(this.db, change);
				const workouts = await getProgram(this.db);
				return json({ workout: workouts.find((w) => w.id === change.workout_id) });
			},
		);

		this.server.registerTool(
			"set_exercise_target",
			{
				description:
					"Set an exercise's target weight by hand, ONLY when the wearer asks, for example to " +
					"start lighter, to correct a target that drifted, or to give a new exercise a " +
					"starting weight. `exercise_id` is an id from `get_strength_program`; `weight` is in " +
					"`unit` exactly as they said it. It replaces the base from now on, and later sessions " +
					"progress from it by the usual rule. It reaches the watch on the next nightly run, " +
					"not immediately, and `get_strength_program` shows the old target until then: say " +
					"so. Bodyweight exercises have no weight target. To fix a wrongly recorded session, " +
					"use `review_strength_session` instead.",
				inputSchema: {
					exercise_id: z.string(),
					weight: z.number().positive(),
					unit: z.enum(["lb", "kg"]),
				},
			},
			async ({ exercise_id, weight, unit }) => {
				await setExerciseTarget(this.db, exercise_id, weight, unit);
				return json({ exercise_id, weight, unit, applies: "at the next nightly sync" });
			},
		);

		this.server.registerTool(
			"set_watch_updates",
			{
				description:
					"Pause or resume the nightly update of the two Life Hub workouts on the wearer's " +
					"Garmin watch, ONLY when they ask. Off: sessions and sleep still sync and targets " +
					"are still worked out and shown here, but the workouts on the watch are left " +
					"exactly as they are. On: the next nightly run brings them up to date. The change " +
					"takes effect at the next nightly run, not immediately.",
				inputSchema: { on: z.boolean() },
			},
			async ({ on }) => {
				await setWatchUpdates(this.db, on);
				return json({ watch_updates: on ? "on" : "off", applies: "at the next nightly sync" });
			},
		);

		this.server.registerTool(
			"log_melatonin",
			{
				description:
					"Record a melatonin dose (mg) for a night's sleep. The `sleep` table is written by " +
					"the external Garmin sync; this tool owns ONLY the manual `melatonin_mg` column and " +
					"upserts it onto that night's row (creating a partial row if the sync hasn't run " +
					"yet), never touching Garmin-sourced columns. `date` is the night the dose applies " +
					"to, identified by its WAKE date — the morning it ends, not the evening it starts. " +
					"Backdating is expected (doses are often logged the next day); omit it only for a " +
					"dose taken now, for the night now beginning. Absence of a call = NULL " +
					"(unconfirmed), never a default dose. Re-calling for the same night overwrites " +
					"both the dose and its `input_text`, so restate the message when correcting one.",
				inputSchema: logMelatoninInput,
			},
			async ({ dose_mg, date, input_text }) => {
				const day = date ?? melatoninNight();
				await logMelatonin(this.db, day, dose_mg, input_text);
				return json({ logical_date: day, melatonin_mg: dose_mg });
			},
		);

		this.server.registerTool(
			"clear_melatonin",
			{
				description:
					"Remove a melatonin dose recorded against a night, for when one was logged that was " +
					"never taken or landed on the wrong night. To CHANGE a dose, call log_melatonin " +
					"again instead — it overwrites. Like log_melatonin this owns only the " +
					"melatonin columns — the dose and its audit text go together — and never " +
					"touches Garmin-sourced sleep data; the one " +
					"exception is a row that exists solely because a dose was logged for a night the " +
					"watch has no sleep for, which is deleted outright since nothing else is in it. " +
					"`date` is the night's WAKE date and is required — this tool exists to fix a dose " +
					"on the wrong night, so it never guesses which night you mean. Reports `cleared`, " +
					"`removed` (the empty row went too), or `absent` (that night had no dose).",
				inputSchema: {
					date: dateSchema.describe(
						"Wake date (YYYY-MM-DD) of the night whose dose should be cleared",
					),
				},
			},
			async ({ date }) => {
				const outcome = await clearMelatonin(this.db, date);
				return json({ logical_date: date, outcome });
			},
		);

		this.server.registerTool(
			"log_sleep_diary",
			{
				description:
					"Record what actually happened around a night's sleep — the behavioural side the " +
					"watch cannot observe. `attempted` is the only required field and the most important " +
					"one: it separates a night spent awake by choice from a night sleep was tried and " +
					"failed, which Garmin records identically (as nothing at all). It is required for a " +
					"night with no diary yet and optional afterwards, so a later write does not have to " +
					"guess at it. Log the night even when you know nothing else; a partial diary beats " +
					"none. Calling again for the same night " +
					"updates only the fields you name and leaves the rest, so the entry can be filled in " +
					"across the day. `date` is the night's WAKE date — the morning it ended — and is worked " +
					"out from the timestamps you pass, falling back to the current time when you pass " +
					"none, so logging at bedtime and logging after waking both land on the right night " +
					"without being told. Pass `date` only when the user names a night neither the " +
					"timestamps nor the clock point at. Timestamps need their UTC offset " +
					"(2026-08-10T23:47:00-04:00), because a night crosses midnight. " +
					"Log whatever the user actually said and leave the rest out; the " +
					"fields are here to be filled in over time, not asked for. Supplying `returns_to_bed` " +
					"or `naps` REPLACES the stored set for that night rather than appending; pass an empty " +
					"array to clear one. To remove any other field use `clear_sleep_diary`, and to drop " +
					"a night altogether use `delete_sleep_diary`.",
				inputSchema: logSleepDiaryInput,
			},
			async ({ date, returns_to_bed, naps, ...write }) => {
				const day = date ?? nightFor(write);
				// The tool names the arrays for the caller; storage names them by `kind`.
				const intervals = {
					...(returns_to_bed && { return_to_bed: returns_to_bed }),
					...(naps && { nap: naps }),
				};
				await logSleepDiary(this.db, day, write, intervals);
				return json({ logical_date: day, ...write, returns_to_bed, naps });
			},
		);

		this.server.registerTool(
			"clear_sleep_diary",
			{
				description:
					"Remove fields from a night's sleep diary, leaving everything else in it alone. Use " +
					"this when a value was wrong rather than merely incomplete — writing to a diary can " +
					"only set fields, so this is the only way to take one back. `attempted` cannot be " +
					"cleared, because a diary night without it records nothing the watch does not; drop " +
					"the whole night with `delete_sleep_diary` instead. `returns_to_bed` and `naps` can be " +
					"named here too, which removes them outright. Reports `absent` when the night held " +
					"none of the named fields.",
				inputSchema: {
					date: sleepNightDateSchema
						.optional()
						.describe("Wake date (YYYY-MM-DD); defaults to the night now in progress"),
					fields: z
						.array(z.enum(CLEARABLE_FIELDS))
						.min(1)
						.describe("Which fields to remove from the night"),
				},
			},
			async ({ date, fields }) => {
				// Same night rule as writing: clearing daytime_rating at 9pm means last night.
				const day = date ?? nightFor(Object.fromEntries(fields.map((f) => [f, true])));
				return json({
					logical_date: day,
					fields,
					outcome: await clearSleepDiary(this.db, day, fields),
				});
			},
		);

		this.server.registerTool(
			"delete_sleep_diary",
			{
				description:
					"Delete a night's sleep diary entirely, including its returns to bed and naps. Use " +
					"this for a night logged against the wrong date, or one whose `attempted` was wrong " +
					"— `attempted` cannot be cleared on its own. The Garmin-measured `sleep` row for the " +
					"same night is a separate record and is not touched. `date` is required: this drops " +
					"a whole night, so it should never be inferred from the clock.",
				inputSchema: {
					date: sleepNightDateSchema.describe("Wake date (YYYY-MM-DD) of the night to delete"),
				},
			},
			async ({ date }) =>
				json({ logical_date: date, outcome: await deleteSleepDiary(this.db, date) }),
		);
	}
}

const provider = new OAuthProvider({
	apiHandler: MyMCP.serve("/mcp") as never,
	apiRoute: "/mcp",
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: GitHubHandler as never,
	tokenEndpoint: "/token",
});

/**
 * `OAuthProvider` implements `fetch` and nothing else, so a Cron Trigger cannot attach to it
 * directly. Wrapping it leaves the OAuth surface untouched and gives `scheduled` somewhere to
 * live.
 *
 * The cron runs hourly and the nudges decide for themselves whether they are due, because a cron
 * expression is UTC and would name a different Toronto hour either side of a DST switch.
 */
export default {
	fetch: (request, env, ctx) => provider.fetch(request, env, ctx),

	async scheduled(_event, env, _ctx) {
		const sent = await runDueNudges(env);
		if (sent.length > 0) console.log(`Nudges sent: ${sent.join(", ")}`);
	},
} satisfies ExportedHandler<Env>;
