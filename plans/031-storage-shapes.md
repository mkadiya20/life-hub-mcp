# Two data shapes, one storage mechanism (issue #31)

**Status:** record — shipped across `dfa8ce8`, `87904fd`, `6ec59e8` and `88a5e7e`; issue #31 closed.

## Context

Planning #19 (sleep diary) surfaced three separate collisions with the adapter registry. They are
symptoms of one cause: Life Hub stores two structurally different kinds of data and has a
mechanism for only one.

Issue #31 states the problem, the shape table, and the evidence. This doc records the approaches
weighed and why one was chosen, so a later reader does not re-litigate it from the diff.

The decision was requested explicitly: unify if it can be done correctly, otherwise stay minimal.

## Approaches considered

### A. Unify storage — cardinality becomes an adapter property

Add `key: {kind: "ulid"} | {kind: "logical_date"}` to `Adapter`; `store.ts` branches on it.

**Rejected.** Three reasons, in descending order of weight:

- **It does not deliver the hard case.** `sleep` has two writers — the Python sync owns the
  Garmin columns, the melatonin tools own theirs — so its upsert must stay column-scoped at the
  SQL level. A generic load-merge-write clobbers whichever writer did not run last. Sleep stays
  special-cased regardless, so the abstraction is paid for and not collected.
- **It weakens the types that work today.** `Envelope` would need `id`, `stem` and `tags`
  optional, degrading four event types that currently rely on them being present.
- **Every operation branches on `key.kind`.** That is two mechanisms sharing a name, which is
  worse than two mechanisms with two names.

### B. Event-source the daily records

Store diary edits append-only; project a per-date view at read time.

**Rejected**, though it is the most intellectually appealing option. It models "accreted through
the day" exactly and would give audit history for free. But it fits neither writer we actually
have: Garmin's sync produces a nightly snapshot, not a stream of edits, and every range read
becomes a projection. Wrong cost for a single-user tracker.

### C. Two mechanisms, shared primitives

Keep the registry for events; extract a small date-keyed module from `sleep.ts`.

**Viable, and the fallback.** Unblocks #19 with no risk to working code. Leaves the field-spec
repetition untouched and leaves two vocabularies for describing a field.

### D. Unify the field spec, keep storage honest — **chosen**

The two shapes differ in **identity** and **write semantics**. They do not differ in **how a
field is described**: both need field → validation → TS type → column → row mapping → docs. That
is exactly the thing currently written 13–16 times per adapter.

So unify that seam and leave storage deliberately separate:

- **One field-spec primitive, with the Zod shape as the single source of truth.** Adapters
  already declare `logInput` as a `ZodRawShape`; the other restatements are derivable from it.
  `z.infer` yields the TS type, `Object.keys` the column list, and a generic mapper handles
  row↔object. This is less a new abstraction than declining to re-type what Zod already knows.
- **Events keep the registry**: ULID, INSERT, edit-by-id, child tables.
- **Daily records get the date-keyed module** from C.

**Why this counts as correct unification.** It unifies what is genuinely identical and separates
what is genuinely different. Option A fails the mirror test — it unifies things that differ, and
the branching is the evidence.

### E. Full unification of events and daily records

**Rejected.** A rewrite of working, tested code across every entry type to erase a distinction
that reflects a real difference in the data.

## What planning found, and how it changed the order

Two discoveries after the approaches above were weighed. Both are why the shipped order is not
the C → D one this doc originally proposed.

**Most of the mess was Obsidian residue, not design debt.** The store was markdown files before
it was D1, and three artifacts survived: `stem` (the filename), `tags` (Obsidian grouping), and
`meals.calories/protein_g/carbs_g/fat_g` (a stored aggregate, because a markdown file had to
carry its own summary). Removing them shrinks the event envelope to
`id, logical_date, logged_at, updated_at, source` — which differs from a daily record's by
exactly `id` — and **deletes the `derived` field role entirely**, since it existed only for the
meal totals. The abstraction got simpler because the data model got more honest.

So: **schema first**, then the field spec against the final shape. Designing the abstraction
around fields about to be deleted would have been wasted work.

**D1 enforces foreign keys.** `store.ts` and `.claude/CLAUDE.md` both claimed it does not. It
does, including `ON DELETE CASCADE`: inserting an orphan child fails with
`FOREIGN KEY constraint failed`, and dropping a parent table performs an implicit DELETE that
empties its children. The first draft of migration 0006 took `meal_items` from 480 to 0 in a dry
run against a copy of production. Both claims are corrected, and 0006 copies and drops each
CHILD before its parent, deepest first.

## Sequencing

### 1. Drop the Obsidian residue — shipped (`dfa8ce8`)

Migration 0006 recreates the four event tables (SQLite refuses `DROP COLUMN` on an indexed
column or one named in a `CHECK`). Nutrition totals move to read time. Verified lossless before
applying: across all 130 meals and all four macros the derived totals reproduce the stored ones
with a worst gap of **0.000**, NULL semantics included, and live `get_daily_totals` output is
byte-identical to the pre-migration values.

### 2. Child tables declare their own foreign key

`childFk` in `src/store.ts` guesses from the table name — `meal_` prefix → `meal_id`, everything
else → `mock_id_fk`. `Adapter.childTables` becomes `{ table, fk }[]` and the guess deletes.

### 3. The field spec

One declaration per field drives the log Zod shape, the edit Zod shape (every field
`.optional()`, drop `editable: false` — mechanical across all four adapters), the TS body type
via `z.infer`, the column list, header `toRows`/`fromRows`, and `TableSchema`. Adopted vitals →
bodyweight → nutrition → tcf-mock **header only**; tcf-mock's `tasks` feeds two child tables
through a composite FK and stays hand-written rather than generalised for one caller.

### 4. Daily records, and one registry

`src/daily-record.ts` extracted from `sleep.ts`: column spec → derived type, column-scoped SQL
upsert by date, range read, NULL-dropping, clear-with-orphan-delete. Then one registry keyed by
type, each entry declaring `kind: "event" | "daily"`. This is what unblocks #19.

## Risks

- **The two-writer rule is the one thing this refactor could plausibly break.** `sleep`'s upsert
  must remain SQL-level and column-scoped. `tests/sleep.test.ts` already pins it by parsing the
  UPDATE's assignment list and requiring every assigned column to be melatonin-owned; that test
  must keep passing untouched.
- **The two-shape split is an assumption**, checked against the current backlog only. #20
  describes itself as a timestamped event; #6 and #19 are per-day. A third shape invalidates the
  split and should reopen #31 rather than be absorbed silently.
- **`childFk` is hardcoded** and currently mis-assigns the FK column for any table outside the
  two known prefixes. It is a latent bug today, not only a blocker for new types.
- **Dry-run every migration against a copy of the real backup before applying it.** That is what
  caught the cascade in 0006; a structural review of the SQL would not have. Load
  `backups/*.sql` into a scratch SQLite file, run the migration, and compare row counts.

## Verification

Step 1 is a refactor with existing coverage, so the bar is that nothing changes:

```bash
cd ~/code/personal/life-hub-mcp && npm run check
```

The suite must pass **untouched** — no edited expectations. `tests/sleep.test.ts` already covers
the read mapping, NULL-dropping, the clear tri-state, and the column scoping, so a behavioural
change during extraction shows up as a failure rather than a silent regression.

Beyond the suite, against real data once deployed: `get_sleep_summary` over a known range must
return byte-identical output to the current implementation, and a `log_melatonin` →
`get_sleep_summary` round-trip on a night with Garmin data must leave every Garmin column intact.
