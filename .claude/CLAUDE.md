# Life Hub MCP Server

Standing context for Claude Code. Decisions here are settled unless the user says otherwise.

## What this is

A personal life-tracking system for a single user (`mkadiya20`). Two halves that meet only at
the D1 database:

- **`src/`** — a remote MCP server (Cloudflare Worker, TypeScript) that Claude talks to. The
  user says "3 eggs and oatmeal" in the Claude app; the LLM estimates macros and calls a tool;
  the Worker writes rows to D1.
- **`garmin-sync/`** — a self-contained Python package that pulls Garmin sleep data and strength
  sessions nightly and upserts them into the same D1, then works out the next training targets
  and keeps two workouts on the watch up to date. Runs unattended in GitHub Actions. Does not
  import from `src/`.

## Stack

- Cloudflare Workers + TypeScript for the MCP server. Do NOT propose Python/Pyodide here.
- **Cloudflare D1** for all structured, queryable data. (An earlier design used R2 markdown
  files as the primary store; that was migrated away from — see "Storage model".)
- **Cloudflare R2** for shared blobs across Life Hub: Garmin session tokens, raw payload
  archives. Not for structured rows.
- Python 3.13 + `garminconnect` for the sync, installed from `garmin-sync/uv.lock`. Garmin auth
  needs `curl_cffi` browser impersonation, which is why this half cannot run in a Worker.
- MCP over streamable HTTP, GitHub OAuth. Client is Claude (web/desktop/mobile), but keep the
  server standard MCP so other clients need zero server changes.

## Storage model

**D1 is the source of truth**, and it holds three shapes of logged data, plus reference data:

- **Events** — many per day, ULID identity, header + child tables, dispatched through the adapter
  registry (`src/registry.ts`). Adding one = an adapter file + a registry row.
- **Daily records** — at most one row per `logical_date`, which IS the identity, accreted over
  time. Built on `src/daily-record.ts`, which supplies column-scoped upsert-by-date, range reads,
  NULL-dropping, column-scoped clear and delete-by-date. `sleep` and `sleep_diary` are the two.
- **Synced sessions** — many per day, identified by the source system's own id (Garmin's
  `activityId`) and created by the sync, not by a tool. `strength_sessions` and its
  `strength_sets` are the one case, read and reviewed through `src/strength.ts`.

- **Reference data** — not logged, no date, edited in place: the exercise list and the training
  program (`src/strength-program.ts`). It says what is intended, and logged data is read against it.

Events and daily records describe their fields the same way (`src/fields.ts` for events, the
column lists for daily records), and all four appear in `src/catalog.ts`, which is the one list
of what Life Hub stores. Dispatch stays split, because only events have a ULID to dispatch on.

Tables: `meals`/`meal_items`, `weight`, `vitals`, `mocks`/`mock_tasks`/`mock_misses`/
`mock_task_weaknesses`, `sleep`, `sleep_diary`/`sleep_diary_intervals`,
`strength_sessions`/`strength_sets`, `exercises`,
`program_workouts`/`program_slots`/`program_slot_options`, `watch_targets`,
`watch_workout_versions`, `exercise_target_overrides`, `settings`.

- Entries carry a ULID `id` (stable identifier) and a `logical_date` (what dashboards group on).
- **`sleep` is a daily record, not an adapter.** Its access lives in `src/sleep.ts` on top of
  `src/daily-record.ts`, NOT in `src/adapters/`. Putting it in the event registry would wire it
  into `get_entries` and `delete_entry`, and a generic delete of a sleep row would break the
  two-writer rule below.
- **Strength sessions are synced, not an adapter**, for the same reason: a session deleted
  through `delete_entry` would reappear on the next sync. A set is keyed on
  `(activity_id, start_gmt)`. Garmin's `messageIndex` is nulled on every row once a session is
  edited in Garmin Connect, and an ordinal renumbers when a set is deleted; the start time
  survives both. The sync upserts sets by that key and prunes stored ones absent from Garmin's list.
  It never deletes and rewrites a session, because the cascade would take every set with it.
- **A strength session's sets have one owner at a time, decided by `reviewed_at`.** While it is
  NULL the sync upserts and prunes them. A review (`review_strength_session`) corrects a set by
  writing over Garmin's columns, so it always sets `reviewed_at`, and the sync's set statements
  skip a session that has one. Garmin's original values then live only in Garmin and the R2
  archive; reopening the session hands its sets back. The sync still refreshes the session
  row's own Garmin columns and never writes `note` or `reviewed_at`.
- **A strength set belongs to the exercise whose Garmin name it carries.** `exercises` has a
  unique `(garmin_category, garmin_exercise)`, always a specific exercise, and nothing is stored
  on the set. The mapping is assigned by a person, never inferred; where Garmin has no name for
  a machine the row takes the nearest unused name and its own `name` says what it is. Muscles
  are read from the bundled Garmin catalog (`src/garmin-exercises.json`) by that name, not stored.
- **The program's derived facts stay derived**: weekly sets per muscle, which workout is next
  (from the most recent session that matches one), and progress per exercise. All three count
  only trusted labels: a reviewed session, or a set done from a workout step.
- **Targets are replayed, never accumulated.** The sync's `watch` step
  (`garmin-sync/src/garmin_sync/targets.py`) works every exercise's target out from nothing on
  each run, folding over all sessions and `exercise_target_overrides` in time order, so a
  session corrected by a review changes the next run's answer with no unwinding. `watch_targets`
  is the record of what that run put on the watch, written only by the sync and rewritten every
  run; the Worker shows it and never recomputes it. The rule lives in the sync because only the
  sync can talk to Garmin.
- **A set's `wkt_step_index` only means something against the layout that was on the watch.**
  Every layout sent to Garmin is kept in `watch_workout_versions`, and a session is read
  against the latest one published before it that its sets fit. A session that fits none
  changes nothing and is flagged.
- **The sync may write to exactly the Garmin workouts it owns**: those named by
  `program_workouts.garmin_workout_id`, updated in place and never deleted, plus creating one
  where that is still NULL, and sending those to the watch. They are not scheduled: the rotation
  has no dates, so they sit in the watch's Workouts list. `settings.watch_updates` = `off` stops even that; targets are still
  worked out.
- **Totals are always DERIVED at read time, never stored as mutable aggregates.** This holds
  per entry as well as per day: a meal's macros are summed from `meal_items` on read, not kept
  on the header. A stored copy is what let the items drift out of agreement with their header
  once already (migration 0002 repaired it, and nothing noticed for weeks because reads used
  the copy).
- **D1 enforces declared foreign keys, including ON DELETE CASCADE.** Verified, and it matters:
  dropping a parent table performs an implicit DELETE that empties its children, so a migration
  recreating a parent must copy and drop the CHILD first. See `migrations/0006`.
- Migrations are numbered SQL in `migrations/`, applied with
  `wrangler d1 migrations apply life-hub --remote`.

R2 layout — one top-level prefix per owning subsystem, **nothing at bucket root**:

```
life-hub (bucket)
└── garmin-sync/
    ├── session/garmin_tokens.json
    ├── raw/<logical_date>.json.gz
    └── raw-activities/<activity_id>.json.gz
```

A future subsystem claims its own prefix. This rule exists because the bucket was once found
holding an entire synced Obsidian vault at root (~105MB) alongside dead pre-D1 nutrition files.

## Tools

Writes are typed per entry type; reads are generic.

| Tool | Notes |
|---|---|
| `log_meal` / `edit_meal` | macros estimated by the LLM, `input_text` kept for audit |
| `log_weight` / `edit_weight` | |
| `log_vitals` / `edit_vitals` | |
| `log_mock` / `edit_mock` | TCF (French exam) mock results |
| `log_melatonin` / `clear_melatonin` | write and clear ONLY the `sleep.melatonin_*` columns (see two-writer rule) |
| `get_entries` | generic, date-range, optional type filter |
| `get_daily_totals` | nutrition rollups |
| `get_sleep_summary` | nightly sleep rows + diary, wake-dated; unions both tables so diary-only nights appear. `awaiting_sync` marks a diary-only night the sync can still fill |
| `log_sleep_diary` | wake-dated behavioural record; `attempted` required to open a night, everything else accretes |
| `clear_sleep_diary` | nulls named diary fields and drops named interval kinds; `attempted` is not among them |
| `delete_sleep_diary` | drops a diary night and its intervals; leaves the `sleep` row alone |
| `get_strength_sessions` | Garmin strength sessions with sets grouped into exercises, 6am-dated. `label_source` says whether a label came from a workout step (exact), a review (confirmed) or the watch's motion detection (often wrong). `needs_review_only` lists the sessions still waiting |
| `review_strength_session` | corrects sets in place (exercise, reps, weight), saves a note, marks the session reviewed; `reopen` undoes the mark. Adds and removes no sets |
| `search_strength_exercises` | looks up Garmin catalog names (`src/garmin-exercises.json`), the only labels a correction may use |
| `get_strength_program` | the program's workouts and slots with alternatives and each slot's published target, the next workout, weekly sets per muscle, the watch state, and the exercise list |
| `get_exercise_progress` | one exercise across sessions, trusted labels only |
| `add_strength_exercise` | adds an exercise under an explicit, unused Garmin name |
| `update_strength_program` | changes one slot's exercise, sets or rep range; refuses a change that leaves a muscle with no direct work |
| `set_exercise_target` | a target weight set by hand; an event the next sync run replays, so it reaches the watch then |
| `set_watch_updates` | pauses or resumes the sync's update of the watch workouts |
| `get_mock_stats` | |
| `delete_entry` | generic, by ULID — adapter-registry types only, so neither sleep, the diary nor strength sessions |

Access is fail-closed: an authenticated but unlisted GitHub user gets no tools at all.

## Two correctness rules that are easy to break

**1. Two different logical-date rules. They are not interchangeable.**

- **Nutrition and other manual entries: 6am–6am Toronto.** A meal logged at 12:30am belongs to
  the *previous* calendar date. Applies only to implicit "now" — an explicit date is used
  verbatim. Strength sessions use this rule too, on the session's start instant.
- **Sleep: wake-date.** The Toronto calendar date the main sleep block *ended*.

  A diary write with no explicit date and no timestamp to read one off has to pick between two
  readings of the evening, and the fields it carries decide. Anything only knowable after the
  night — `daytime_rating`, `est_awake_minutes`, `remembered_awakenings`,
  `est_onset_latency_min` — names the night that ended this morning; everything else names the
  night about to begin. Both `log_sleep_diary` and `clear_sleep_diary` go through `nightFor`,
  so the rule is stated once.

Both convert via the IANA `America/Toronto` zone, never a hardcoded −5/−4 offset (DST switches
at 2am, inside the 6am window). Because both use Toronto, they still join on `logical_date`.

For sleep, always derive from `sleepEndTimestampGMT` (a true instant), and for a strength
session from `startTimeGMT`. Garmin's `*Local` epoch
fields have the offset already baked in — converting them double-applies it (verified: yields
06:01 instead of the true 10:01 wake).

**2. The `sleep` table has two writers. Both must be column-scoped.**

The Python sync owns every Garmin-sourced column; `log_melatonin` owns the `melatonin_*` ones. A naive
whole-row upsert from either side silently destroys the other's data. The sync's upsert
`COALESCE`s melatonin; `log_melatonin` touches only its own column and creates a partial row if
the night hasn't synced yet.

Clearing is scoped on the same terms: `clear_melatonin` nulls the column and never deletes a
synced night. It drops the row only where `sleep_end_gmt IS NULL` — the sync sets that on every
row it writes, so NULL there means the row exists solely because a dose was logged against it.

Related: a night with no main sleep block writes **no row** — never a zero-filled one. Genuinely
absent fields are `NULL`, never `0`.

**3. A night with no `sleep` row is not the same as a night with no data.** Garmin writes no row
when it detects no main sleep block, so "never fell asleep" and "watch not worn" look identical
to it. `sleep_diary.attempted` is the only thing that separates them, which is why
`get_sleep_summary` unions both tables instead of driving off `sleep` — otherwise the nights
worth looking at are the ones that disappear.

**4. Garmin's configured sleep window is a measurement input, and it changes.**

The watch's normal-sleep window feeds Garmin's detection prior, so nights measured under
different windows are not directly comparable. It is not recoverable from the payload, so changes
are recorded in `SLEEP_WINDOW_EPOCHS` (`src/sleep.ts`) — `effective_from` is a WAKE date, since
an evening reconfiguration first affects the night ending the next morning. Reads tag each night
with `configured_sleep_window` and warn when a range spans a change. Do not pool nights across
one.

## Automation

Three path-filtered workflows, so a change to one half never triggers the other:

- `ci.yml` — TS lint/typecheck/vitest + deploy to Workers. Paths: `src/**`, `package.json`, etc.
- `garmin-sync-ci.yml` — pytest + ruff. Paths: `garmin-sync/**`.
- `garmin-sync.yml` — the actual sync. `schedule` (`0 14 * * *` = 10:00 Toronto EDT) +
  `workflow_dispatch`, which takes a `dry_run` option. **Deliberately no push trigger** — every
  run touches Garmin's bot-defended auth. Runs share one `concurrency` group and queue, because
  each rehydrates the same session from R2 and a refresh can rotate it.

The sync runs three steps, sleep, strength, then watch, and a failure in one never stops the
others; the run fails if any did. A failed watch update leaves the previous workout on Garmin
and is retried by the next run. Each re-fetches a trailing window (`--backfill 3` nights, 7 days of
strength sessions), so a late or re-scored night, or a set edited in Garmin Connect, is silently
corrected next time. A reviewed strength session is the exception: its sets are left alone.
Session tokens round-trip through R2 so an ephemeral runner logs in silently; if Garmin ever
demands MFA unattended, the job fails loudly with a recovery message rather than hanging.

All Cloudflare credentials are **Account** API tokens, not User tokens — a User token dies with
that user's login/2FA and would break the pipeline silently.

## Tracking work

- **Idea issues** are worth remembering but are not ready to do. They carry `idea` and name a
  concrete **Trigger** that would promote them. Template: `.github/ISSUE_TEMPLATE/idea.yml`.
- **Work issues** are actionable now. They carry `next` and name observable **Done when**
  conditions. Template: `.github/ISSUE_TEMPLATE/work.yml`.
- `idea` and `next` are workflow-state labels and are mutually exclusive.
- Optional qualifier labels add only information that changes how the issue is handled:
  - `bug` — current behavior is incorrect or unreliable.
  - `research` — the outcome is resolving an unknown or making a documented decision.
  - `blocked` — otherwise-actionable work cannot proceed until a named dependency or condition clears.
- Every issue gets exactly one broad subject label:
  - `area:health` — sleep, nutrition, weight, vitals, substances, exercise, Garmin, and related health data.
  - `area:finance` — finance data, tools, analysis, and workflows.
  - `area:learning` — TCF/French and other learning or study tracking.
  - `area:platform` — shared MCP architecture, auth, storage, CI, notifications, generic analysis,
    and other cross-domain infrastructure.
  Label by the outcome the issue serves. Do not add narrower topic labels until the backlog is
  large enough that filtering by them would be useful.
- Research-backed issues should distinguish **evidence** from **assumptions** when the outcome
  depends on claims that later findings could invalidate.
- Use explicit relationships in `Related` when useful: `Supersedes #8`, `Blocked by #21`,
  `Follow-up to #2`.
- **One outcome with interdependent parts → a plan doc** in `plans/`, named
  `<issue>-<slug>.md` so it points back at the ticket it executes. Kept after shipping as a
  reference for why the change took the shape it did. A **Status:** line under the title says
  whether it is a proposal or a record, so a reader can tell without checking git.
- Issues must still be **self-contained**. A plan is a record of one change; the issue is the
  durable statement of the problem. Reference code, migrations, and tests from an issue, not
  the plan doc.

## Conventions

- Comments state current facts, not project history. If a comment would go stale, it probably
  shouldn't exist. **Delete on sight**, no exceptions asked for:
  - **Dated phrasing** — "so far", "used to", "previously", "no longer", "Stage N". A reader six
    months out has no way to check whether it's still true.
  - **The bug it now prevents.** The fix is the diff; the guard is the test name. A comment
    describing the old wrong behaviour outlives the behaviour.
  - **Rules already stated elsewhere.** Say it in one place. A second copy is a second thing to
    keep in sync, and the copies diverge silently.
  - **Justification against unbuilt work.** Pointing at an open issue dates the comment to that
    issue's lifetime and reads as speculation once it ships or closes.

  What survives: what the code does *now* and what a reader would get wrong without being told.
  A docstring on a function whose neighbours have one-liners should be a one-liner too.
  `scripts/check-comment-staleness.sh` catches the first bullet mechanically; the rest is a read.
- Discuss approach before large changes; the user reviews architecture first.
- Keep each layer independently testable.
- No secrets in code — Worker bindings/secrets, `.env` locally (gitignored), GitHub Secrets in CI.
- No external nutrition APIs (USDA/Nutritionix/etc.) — LLM-only macro estimation.
