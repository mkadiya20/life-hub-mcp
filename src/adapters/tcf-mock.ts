/**
 * TCF mock adapter: one immutable entry per mock exam. The outer envelope is shared; the
 * inner body branches by section. Reading/listening are MCQ (score 0–699) and carry a
 * `misses[]` array of question-level failures; writing is task-scored (/20) and carries a
 * `tasks[]` array of per-task rubric weaknesses.
 *
 * Fatigue is deliberately NOT a category — it is a pattern, derived at read time from the
 * `q_number` distribution (front/mid/back third), never tagged per-miss. That is why
 * `q_number` is a first-class field. See mockStats.
 */
import { z } from "zod";
import type { Envelope } from "@/entry";
import type { Adapter } from "@/registry";
import type { ChildRows, PreparedWrite, Row, TableSchema } from "@/rows";
import {
	ENVELOPE_COLUMNS,
	envelopeFromColumns,
	envelopeToColumns,
	numOrNull,
	orNull,
	strOrNull,
} from "@/rows";
import { dateSchema, inputTextSchema } from "@/schema";

export type MockSection = "reading" | "listening" | "writing";

export const sectionSchema = z.enum(["reading", "listening", "writing"]);
export const resultSchema = z.enum(["wrong", "slow"]);

// MCQ miss categories (reading + listening). `detail`/`mishearing` are listening-flavored
// and simply never appear in reading stats. `other` is a pressure valve; if it climbs past
// ~2% of misses we're missing a category.
export const mcqCategorySchema = z.enum([
	"speed",
	"vocab",
	"inference",
	"grammar",
	"distractor",
	"detail",
	"mishearing",
	"other",
]);

// Writing rubric criteria (per-task weaknesses).
export const criterionSchema = z.enum([
	"task_response",
	"coherence",
	"vocab_range",
	"grammar",
	"register",
	"other",
]);

export const missSchema = z.object({
	q_number: z
		.number()
		.int()
		.positive()
		.describe("1-based question number; drives the fatigue/third analysis"),
	result: resultSchema.describe(
		"wrong = picked wrong option; slow = would've gotten it with more time",
	),
	category: mcqCategorySchema.describe(
		"you assign this; never tag fatigue — it is derived from q_number",
	),
	key_term: z.string().min(1).optional().describe("the word/connector/distractor that broke it"),
	note: z.string().min(1).optional().describe("free-form recall of what happened"),
});

export const taskSchema = z.object({
	task_number: z.number().int().positive().describe("1-based task number (e.g. 1, 2, 3)"),
	task_score: z.number().nonnegative().describe("this task's raw score (e.g. rubric /6)"),
	weaknesses: z
		.array(criterionSchema)
		.default([])
		.describe("rubric dimensions that cost points on this task"),
	note: z.string().min(1).optional().describe("free-form recall of what dragged this task"),
});

export type TcfMiss = z.infer<typeof missSchema>;
export type TcfTask = z.infer<typeof taskSchema>;

export interface TcfMockBody {
	mock_id: string;
	section: MockSection;
	score: number;
	questions_total?: number; // MCQ only
	misses?: TcfMiss[]; // MCQ only
	tasks?: TcfTask[]; // writing only
	notes?: string;
	input_text?: string;
}

export type TcfMockEntry = Envelope & { type: "tcf-mock-entry" } & TcfMockBody;

const isMcq = (section: MockSection) => section === "reading" || section === "listening";

export const logMockInput = {
	mock_id: z.string().min(1).describe('human label for the mock, e.g. "BonTCF-CE-03"'),
	section: sectionSchema,
	score: z.number().nonnegative().describe("0–699 for reading/listening, /20 for writing"),
	questions_total: z
		.number()
		.int()
		.positive()
		.optional()
		.describe("required for reading/listening; total questions in the section"),
	misses: z
		.array(missSchema)
		.optional()
		.describe("reading/listening only: the wrong/slow questions (not all questions)"),
	tasks: z.array(taskSchema).optional().describe("writing only: per-task scores + weaknesses"),
	notes: z.string().min(1).optional(),
	input_text: inputTextSchema.optional(),
	date: dateSchema.optional(),
};

export type LogMockInput = {
	mock_id: string;
	section: MockSection;
	score: number;
	questions_total?: number;
	misses?: TcfMiss[];
	tasks?: TcfTask[];
	notes?: string;
	input_text?: string;
	date?: string;
};

export const editMockInput = {
	mock_id: z.string().min(1).optional(),
	section: sectionSchema.optional(),
	score: z.number().nonnegative().optional(),
	questions_total: z.number().int().positive().optional(),
	misses: z.array(missSchema).optional(),
	tasks: z.array(taskSchema).optional(),
	notes: z.string().min(1).optional(),
	date: dateSchema.optional(),
};

export type EditMockInput = {
	mock_id?: string;
	section?: MockSection;
	score?: number;
	questions_total?: number;
	misses?: TcfMiss[];
	tasks?: TcfTask[];
	notes?: string;
	date?: string;
};

/** Enforce the section→payload branch (a discriminated union can't be a flat ZodRawShape). */
function assertMock(m: Pick<TcfMockBody, "section" | "questions_total" | "misses" | "tasks">) {
	if (isMcq(m.section)) {
		if (m.tasks !== undefined) {
			throw new Error(`${m.section} is MCQ — provide misses, not tasks`);
		}
		if (m.questions_total === undefined) {
			throw new Error(`${m.section} requires questions_total`);
		}
		if (!m.misses || m.misses.length === 0) {
			throw new Error(`${m.section} requires at least one miss (log the wrong/slow questions)`);
		}
	} else {
		// writing
		if (m.misses !== undefined || m.questions_total !== undefined) {
			throw new Error("writing is task-scored — provide tasks, not misses/questions_total");
		}
		if (!m.tasks || m.tasks.length === 0) {
			throw new Error("writing requires at least one task");
		}
	}
}

export function toMockBody(input: LogMockInput): TcfMockBody {
	assertMock(input);
	return {
		mock_id: input.mock_id,
		section: input.section,
		score: input.score,
		questions_total: input.questions_total,
		misses: input.misses,
		tasks: input.tasks,
		notes: input.notes,
		input_text: input.input_text,
	};
}

/** Merge patch onto the entry; `misses`/`tasks` replace the whole array if provided. Re-run
 * the branch guard so an edit can't produce an invalid section/payload combination. */
export function applyMockEdit(entry: TcfMockEntry, patch: EditMockInput): TcfMockEntry {
	const merged: TcfMockEntry = {
		...entry,
		date: patch.date ?? entry.date,
		mock_id: patch.mock_id ?? entry.mock_id,
		section: patch.section ?? entry.section,
		score: patch.score ?? entry.score,
		questions_total: patch.questions_total ?? entry.questions_total,
		misses: patch.misses ?? entry.misses,
		tasks: patch.tasks ?? entry.tasks,
		notes: patch.notes ?? entry.notes,
	};
	assertMock(merged);
	return merged;
}

// --- Read aggregation -------------------------------------------------------------------

type Third = "front" | "mid" | "back";

/** Bucket a question into thirds by position. q_number is 1-based; total is the section size. */
function thirdOf(qNumber: number, total: number): Third {
	const ratio = (qNumber - 1) / total;
	if (ratio < 1 / 3) return "front";
	if (ratio < 2 / 3) return "mid";
	return "back";
}

export interface McqSectionStats {
	section: "reading" | "listening";
	mocks: number;
	total_misses: number;
	categories: Record<string, number>;
	thirds: Record<Third, number>; // fatigue signal: misses per third by q_number
	trend: { mock_id: string; date: string; score: number; misses: number }[];
}

export interface WritingStats {
	section: "writing";
	mocks: number;
	criteria: Record<string, number>;
	task_trend: { mock_id: string; date: string; task_number: number; task_score: number }[];
	// Per-task-number averages — surfaces which task consistently drags the /20.
	by_task: { task_number: number; count: number; avg_score: number }[];
}

export interface MockStats {
	mcq: McqSectionStats[];
	writing?: WritingStats;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

function mcqStats(section: "reading" | "listening", entries: TcfMockEntry[]): McqSectionStats {
	const categories: Record<string, number> = {};
	const thirds: Record<Third, number> = { front: 0, mid: 0, back: 0 };
	const trend: McqSectionStats["trend"] = [];
	let total = 0;

	for (const e of entries) {
		const misses = e.misses ?? [];
		total += misses.length;
		for (const m of misses) {
			categories[m.category] = (categories[m.category] ?? 0) + 1;
			if (e.questions_total) thirds[thirdOf(m.q_number, e.questions_total)] += 1;
		}
		trend.push({ mock_id: e.mock_id, date: e.date, score: e.score, misses: misses.length });
	}
	trend.sort((a, b) => a.date.localeCompare(b.date));

	return { section, mocks: entries.length, total_misses: total, categories, thirds, trend };
}

function writingStats(entries: TcfMockEntry[]): WritingStats {
	const criteria: Record<string, number> = {};
	const taskTrend: WritingStats["task_trend"] = [];
	const perTask = new Map<number, { count: number; sum: number }>();

	for (const e of entries) {
		for (const t of e.tasks ?? []) {
			for (const w of t.weaknesses) criteria[w] = (criteria[w] ?? 0) + 1;
			taskTrend.push({
				mock_id: e.mock_id,
				date: e.date,
				task_number: t.task_number,
				task_score: t.task_score,
			});
			const agg = perTask.get(t.task_number) ?? { count: 0, sum: 0 };
			agg.count += 1;
			agg.sum += t.task_score;
			perTask.set(t.task_number, agg);
		}
	}
	taskTrend.sort((a, b) => a.date.localeCompare(b.date) || a.task_number - b.task_number);

	const byTask = [...perTask.entries()]
		.map(([task_number, { count, sum }]) => ({
			task_number,
			count,
			avg_score: round1(sum / count),
		}))
		.sort((a, b) => a.task_number - b.task_number);

	return {
		section: "writing",
		mocks: entries.length,
		criteria,
		task_trend: taskTrend,
		by_task: byTask,
	};
}

/** Roll up mock entries into per-section stats. MCQ sections get category + third (fatigue)
 * distribution + score trend; writing gets criterion distribution + per-task score trend.
 * Pass `section` to scope to one. */
export function mockStats(entries: TcfMockEntry[], section?: MockSection): MockStats {
	const wanted = section ? entries.filter((e) => e.section === section) : entries;
	const mcq: McqSectionStats[] = [];
	for (const s of ["reading", "listening"] as const) {
		if (section && section !== s) continue;
		const forSection = wanted.filter((e) => e.section === s);
		if (forSection.length > 0) mcq.push(mcqStats(s, forSection));
	}

	let writing: WritingStats | undefined;
	if (!section || section === "writing") {
		const w = wanted.filter((e) => e.section === "writing");
		if (w.length > 0) writing = writingStats(w);
	}

	return { mcq, writing };
}

// --- D1 row (de)serialization ------------------------------------------------------------

function toMockRows(e: TcfMockEntry): PreparedWrite {
	const header: Row = {
		...envelopeToColumns(e),
		mock_id: e.mock_id,
		section: e.section,
		score: e.score,
		questions_total: orNull(e.questions_total),
		notes: orNull(e.notes),
		input_text: orNull(e.input_text),
	};

	const children: PreparedWrite["children"] = [];
	if (isMcq(e.section)) {
		children.push({
			table: "mock_misses",
			rows: (e.misses ?? []).map((m, i) => ({
				mock_id_fk: e.id,
				seq: i,
				q_number: m.q_number,
				result: m.result,
				category: m.category,
				key_term: orNull(m.key_term),
				note: orNull(m.note),
			})),
		});
	} else {
		const tasks = e.tasks ?? [];
		children.push({
			table: "mock_tasks",
			rows: tasks.map((t) => ({
				mock_id_fk: e.id,
				task_number: t.task_number,
				task_score: t.task_score,
				note: orNull(t.note),
			})),
		});
		children.push({
			table: "mock_task_weaknesses",
			rows: tasks.flatMap((t) =>
				t.weaknesses.map((criterion) => ({
					mock_id_fk: e.id,
					task_number: t.task_number,
					criterion,
				})),
			),
		});
	}
	return { header, children };
}

function mockFromRows(header: Row, children: ChildRows): TcfMockEntry {
	const section = header.section as MockSection;
	const base = {
		...envelopeFromColumns(header, "tcf-mock-entry"),
		type: "tcf-mock-entry" as const,
		mock_id: String(header.mock_id),
		section,
		score: Number(header.score),
		questions_total: numOrNull(header.questions_total),
		notes: strOrNull(header.notes),
		input_text: strOrNull(header.input_text),
	};

	if (isMcq(section)) {
		const misses: TcfMiss[] = (children.mock_misses ?? [])
			.slice()
			.sort((a, b) => Number(a.seq) - Number(b.seq))
			.map((r) => ({
				q_number: Number(r.q_number),
				result: r.result as TcfMiss["result"],
				category: r.category as TcfMiss["category"],
				key_term: strOrNull(r.key_term),
				note: strOrNull(r.note),
			}));
		return { ...base, misses };
	}

	// writing: rebuild tasks[], attaching weaknesses grouped by task_number.
	const weaknessesByTask = new Map<number, string[]>();
	for (const w of children.mock_task_weaknesses ?? []) {
		const tn = Number(w.task_number);
		const list = weaknessesByTask.get(tn) ?? [];
		list.push(String(w.criterion));
		weaknessesByTask.set(tn, list);
	}
	const tasks: TcfTask[] = (children.mock_tasks ?? [])
		.slice()
		.sort((a, b) => Number(a.task_number) - Number(b.task_number))
		.map((r) => {
			const tn = Number(r.task_number);
			return {
				task_number: tn,
				task_score: Number(r.task_score),
				weaknesses: (weaknessesByTask.get(tn) ?? []) as TcfTask["weaknesses"],
				note: strOrNull(r.note),
			};
		});
	return { ...base, tasks };
}

const logDescription =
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
	"mis-logged entry can be fixed with edit_mock.";

const editDescription =
	"Correct a TCF mock entry by its `id` (the ULID from log_mock/get_entries). Change " +
	"mock_id, score, questions_total, or notes; passing `misses` or `tasks` REPLACES the " +
	"whole array (send the full corrected list, not a delta). The section/payload rules " +
	"still apply after the edit (MCQ needs misses+questions_total, writing needs tasks). " +
	"A normal edit leaves the date untouched; pass `date` ONLY to move a mis-dated entry " +
	"to a different logical date.";

const schema: TableSchema = {
	table: "mocks",
	purpose: "one row per TCF mock exam; body branches by section (MCQ vs writing)",
	columns: [
		...ENVELOPE_COLUMNS,
		{ name: "mock_id", type: "TEXT", note: "human label, e.g. BonTCF-CE-03" },
		{ name: "section", type: "TEXT" },
		{ name: "score", type: "REAL", note: "0-699 for reading/listening, /20 for writing" },
		{ name: "questions_total", type: "INTEGER", note: "MCQ only; NULL for writing" },
		{ name: "notes", type: "TEXT", note: "optional" },
		{ name: "input_text", type: "TEXT", note: "user's raw notes, or NULL" },
	],
	enums: { section: ["reading", "listening", "writing"] },
	children: [
		{
			table: "mock_misses",
			purpose: "reading/listening only: one row per wrong/slow question (NOT all questions)",
			columns: [
				{ name: "mock_id_fk", type: "TEXT", note: "FK -> mocks.id" },
				{ name: "seq", type: "INTEGER", note: "order within the mock (0-based)" },
				{ name: "q_number", type: "INTEGER", note: "1-based; front/mid/back third = fatigue" },
				{ name: "result", type: "TEXT" },
				{ name: "category", type: "TEXT", note: "you assign it; fatigue is NOT a category" },
				{ name: "key_term", type: "TEXT", note: "the word/connector that broke it, or NULL" },
				{ name: "note", type: "TEXT", note: "optional" },
			],
			enums: {
				result: ["wrong", "slow"],
				category: [
					"speed",
					"vocab",
					"inference",
					"grammar",
					"distractor",
					"detail",
					"mishearing",
					"other",
				],
			},
		},
		{
			table: "mock_tasks",
			purpose: "writing only: one row per writing task",
			columns: [
				{ name: "mock_id_fk", type: "TEXT", note: "FK -> mocks.id" },
				{ name: "task_number", type: "INTEGER", note: "1-based" },
				{ name: "task_score", type: "REAL", note: "this task's raw score" },
				{ name: "note", type: "TEXT", note: "optional" },
			],
		},
		{
			table: "mock_task_weaknesses",
			purpose: "writing only: rubric weaknesses per task (one row per criterion)",
			columns: [
				{ name: "mock_id_fk", type: "TEXT", note: "FK -> mocks.id (with task_number)" },
				{ name: "task_number", type: "INTEGER", note: "FK -> mock_tasks.task_number" },
				{ name: "criterion", type: "TEXT", note: "rubric dimension" },
			],
			enums: {
				criterion: ["task_response", "coherence", "vocab_range", "grammar", "register", "other"],
			},
		},
	],
	examples: [
		{
			question: "reading/listening score trend",
			sql: "SELECT logical_date, mock_id, score FROM mocks WHERE section IN ('reading','listening') ORDER BY logical_date",
		},
		{
			question: "which miss categories are most common",
			sql: "SELECT category, COUNT(*) n FROM mock_misses GROUP BY category ORDER BY n DESC",
		},
	],
};

export const tcfMockAdapter: Adapter<TcfMockBody, LogMockInput, EditMockInput> = {
	type: "tcf-mock-entry",
	table: "mocks",
	childTables: [
		{ table: "mock_misses", fk: "mock_id_fk" },
		{ table: "mock_tasks", fk: "mock_id_fk" },
		{ table: "mock_task_weaknesses", fk: "mock_id_fk" },
	],
	logInput: logMockInput,
	editInput: editMockInput,
	logDescription,
	editDescription,
	schema,
	toBody: toMockBody,
	applyEdit: applyMockEdit,
	toRows: toMockRows,
	fromRows: mockFromRows,
};
