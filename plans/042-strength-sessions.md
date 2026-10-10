# Strength sessions from Garmin into D1 (issue #42)

**Status:** proposal — built on the same branch and awaiting merge; steps 1–3 and 5 below are done,
the remote migration and the history import are not.

## Context

Issue #42 states the outcome: every Garmin strength session, history included, stored by the
nightly sync, with one read tool. It is read-only against Garmin and is the base that label
correction, effort notes, a training program and watch workouts will later build on.

This doc records the choices #42 leaves open and the order of work. Three of them were settled
by looking at the 23 sessions already on the account, and one of those overturns an assumption
written into the issue.

## Approaches considered

### 1. Which storage shape

`plans/031-storage-shapes.md` warns that the event/daily split is an assumption, and that a
third shape "should reopen #31 rather than be absorbed silently". A strength session is that
third shape: many per day like an event, but with an identity Life Hub does not mint and a
writer that is not a Claude tool.

**A. An adapter in the event registry.** Rejected, for the reason `sleep` was kept out:
registration wires a type into `get_entries` and `delete_entry`, and a session deleted there
reappears on the next sync. It would also need a ULID nothing uses, since the upsert key has to
be Garmin's `activityId`.

**B. A daily record.** Rejected. `src/daily-record.ts` is keyed on `logical_date` with at most
one row per date. Two sessions in a day is ordinary.

**C. Its own module, declared as a third kind — chosen.** `src/strength.ts` owns the reads,
`src/catalog.ts` gains `kind: "synced"`, and the storage model in `.claude/CLAUDE.md` names
three shapes. Nothing is generalised: there is one caller, and #31's own lesson was not to
unify things that differ. If daytime Garmin data (#6) later arrives with the same identity and
writer, that is the second caller and the moment to extract a shared piece.

What it shares with the other two shapes is what they already share with each other: `Row`
helpers, `TableSchema` documentation and a catalog entry.

### 2. What identifies a set

The issue assumed "the set's position within the session". The data says otherwise.

| Candidate | Finding across 23 sessions, 238 working sets |
|---|---|
| Garmin's `messageIndex` | **Null on every row in 5 sessions**, all from July. Editing a session in Garmin Connect nulls it on every row. Unusable |
| Ordinal position among working sets | Always derivable, but deleting a set in Garmin Connect renumbers every later one, so anything keyed to it would silently attach to the wrong set |
| Set start time (`startTime`, GMT) | Present and unique on every working set |

**Chosen: `(activity_id, start_gmt)`.** A start time comes from the watch and names the same
physical set whatever happens around it.

**Verified 2026-10-10** by editing the 2026-09-30 session in Garmin Connect (one set's reps
changed, one set added) and diffing a fresh pull against the saved payload:

- Every existing row kept its `startTime`, the edited set included.
- `messageIndex` went from 0..24 to null on **every** row. That is what happened to the five
  July sessions: they were edited in the app.
- The added set got a unique `startTime`, but it is the phone's wall-clock time when the set
  was added (`2026-10-10T17:50:57.554`, IST written into the GMT field, ten days after the
  session), with fractional seconds, null reps and weight, and no `wktStepIndex`. It keys
  cleanly and sorts last. Its time says nothing about when it was performed.
- The three bodyweight sets' `weight` changed from `null` to **`-1.0`**. Garmin has three
  spellings for "no load": `null`, `0` and `-1`.
- The trailing REST row disappeared and `summaryDTO.activeSets` went 12 → 13. The list
  record's `totalSets` counts working sets (13); `summaryDTO.totalSets` counts every row (25).

### 3. Rest rows

Garmin interleaves REST rows with working sets. Stored as rows they would need a key and would
outnumber the data anyone asks about. **Chosen:** `rest_after_s` on the set before, summing
consecutive rests, and `NULL` after the last set, where trailing rests are just the time before
the activity was stopped.

### 4. How the sync fails

Today any exception ends the run. With two domains in one run, a strength bug would take the
sleep sync down with it, and sleep's intraday arrays age out of Garmin's history window.

**Chosen:** each domain runs inside its own boundary; a failure is reported and the other still
runs; the process exits non-zero if either failed. `GarminMFARequired` stays fatal to both,
since neither can proceed without a session.

## Design

### Tables — migration `0008_strength.sql`

```sql
CREATE TABLE strength_sessions (
  activity_id        INTEGER PRIMARY KEY,   -- Garmin activityId; upsert key
  logical_date       TEXT NOT NULL,         -- 6am-Toronto day of start_gmt
  start_gmt          TEXT NOT NULL,         -- ISO 8601 UTC
  start_local        TEXT,                  -- watch's own clock; reference only
  time_zone          TEXT,                  -- Garmin timeZoneId
  name               TEXT,
  duration_s         REAL,
  avg_hr             REAL,
  max_hr             REAL,
  calories           REAL,
  garmin_workout_id  INTEGER,               -- NULL unless done from a Garmin workout
  feel               INTEGER,               -- summaryDTO.directWorkoutFeel, 0-100
  effort             INTEGER,               -- summaryDTO.directWorkoutRpe, 10-100
  logged_at          TEXT NOT NULL,
  source             TEXT NOT NULL DEFAULT 'garmin'
);
CREATE INDEX strength_sessions_date ON strength_sessions (logical_date);

CREATE TABLE strength_sets (
  activity_id         INTEGER NOT NULL REFERENCES strength_sessions (activity_id) ON DELETE CASCADE,
  start_gmt           TEXT NOT NULL,        -- set identity within the session
  duration_s          REAL,
  rest_after_s        REAL,
  reps                INTEGER,              -- NULL when Garmin recorded 0 or none
  weight_g            REAL,                 -- grams as sent; NULL for none, 0 or negative
  garmin_category     TEXT,                 -- exercises[0].category, may be 'UNKNOWN'
  garmin_exercise     TEXT,                 -- exercises[0].name, often NULL
  garmin_probability  REAL,
  wkt_step_index      INTEGER,              -- non-NULL when the set came from a workout step
  PRIMARY KEY (activity_id, start_gmt)
);
```

`feel` and `effort` are stored as Garmin sends them. Only two points on those scales are
verified against what the watch displayed (Strong = 75, Moderate = 30), so the read tool
reports numbers and their scale rather than a word mapping nobody has checked.

Sets are ordered by `start_gmt`; no ordinal is stored.

### Sync — `garmin-sync/`

- **`logical_date.py`** gains the 6am-Toronto rule for an instant, with the same cases as
  `tests/logical-date.test.ts` (both DST days, the 05:59/06:00 edge).
- **`strength.py`** (new): `extract_session(activity, sets, detail) -> (SessionRow, [SetRow])`,
  pure. Filters to ACTIVE rows, folds rests, maps reps of 0 and weights of 0 or below to
  `None`, and parses start times with or without fractional seconds.
- **`garmin.py`**: three read wrappers (activity list by date, exercise sets, activity detail).
- **`archive.py`**: `garmin-sync/raw-activities/<activity_id>.json.gz`, holding the list record,
  the sets and the detail together, so one object re-extracts one session.
- **`d1.py`**: session upsert on `activity_id`; set upsert on the composite key; then a prune,
  `DELETE … WHERE activity_id = ? AND start_gmt NOT IN (…)`. The sets travel as one JSON array
  parameter read with `json_each`, so a session is three statements whatever its length and
  D1's 100-bound-parameter limit never applies. Every assignment list names Garmin-owned
  columns only.
- **`sync.py`**: sleep and strength become two steps with separate failure boundaries. New
  flags: `--only sleep|strength`, `--strength-days N` (default 7) and `--strength-since DATE`
  for the import. `--dry-run` covers both; `--from-archive` re-extracts one session named with
  `--activity`.
- **`garmin-sync.yml`**: a `strength_since` input on the manual trigger. There are no Garmin
  credentials on a development machine, so the history import runs in Actions.

Writes are not atomic across the session row and its sets, since each is a separate REST call.
The order is session, sets, prune, and a run that dies midway leaves a state the next run
repairs, because every step is an idempotent upsert inside a 7-day window.

Call budget per night: one list call, plus two per strength session in the window.

### Worker — `src/`

- **`src/strength.ts`**: `getStrengthSessions(db, start, end)`, two queries (sessions in range,
  then their sets), grouped in code. Consecutive sets with the same Garmin label form one
  exercise. Each exercise carries `label_source: "workout" | "detected"` from `wkt_step_index`.
  Weights are returned in kg and lb. Set count, rep total and volume are computed here.
- **`src/catalog.ts`**: `kind: "event" | "daily" | "synced"`.
- **`src/index.ts`**: `get_strength_sessions(start_date, end_date)`. Its description says dates
  are 6am-Toronto days, that `detected` labels come from wrist motion and are often wrong, and
  that a missing weight means bodyweight or not entered, not zero.

## Sequencing

1. **Verify the set key.** Done 2026-10-10; see approach 2. The key holds.
2. **Migration 0008**, applied locally, then remotely. It only creates tables.
3. **Sync:** date rule, extraction, archive, D1 writes, the two-step run, the workflow input.
   Checked with a `dry_run` dispatch from the branch before merge.
4. **History import:** one manual run with `strength_since`, then compare per-session set counts
   in D1 against Garmin's.
5. **Worker:** `src/strength.ts`, catalog, tool, tests, `.claude/CLAUDE.md`.

Everything ships in one PR with this doc. The one ordering constraint is that the migration is
applied to the remote database **before** the merge: the sync on `master` starts writing to the
new tables on its next run. If it ran first, the strength step would fail and sleep would still
sync, but that is a failed run to avoid, not a plan.

## Risks

- **Column ownership.** Follow-up work adds user corrections beside Garmin's columns. The upsert
  and the prune are the two statements that could destroy them, so both are pinned by tests
  that parse the SQL, the way `tests/sleep.test.ts` pins melatonin.
- **The prune.** A malformed or truncated set list from Garmin would delete real sets. The
  prune is skipped when the fetched list is empty, and the raw archive is written first.
- **A session deleted in Garmin Connect stays in D1.** Detecting it means treating "absent from
  the list" as "deleted", which a transient short list would turn into data loss. Left out
  deliberately.
- **Sleep regressions.** `sync.py` is restructured around the code that has run unattended for
  months. The existing sleep tests must pass untouched, and the dry-run dispatch is compared
  with the previous night's real output.
- **A third shape with one caller.** If #6 produces a second, extract then. Building the
  abstraction now would be designing against a guess.

## Verification

```bash
cd garmin-sync && uv run pytest && uv run ruff check src tests
npm run check
```

Tests added:

- Extraction from trimmed inline payloads in the shape of real ones, as `test_extract.py` does
  for sleep: a freestyle session, a session done from a workout, null `messageIndex`,
  consecutive rests, null, zero and `-1` weight, zero reps, and a set added in the app (start
  time after the session, fractional seconds, null reps).
- The 6am rule, including a session whose `startTimeLocal` is in IST and one starting after
  midnight GMT that belongs to the previous Toronto day.
- Upsert and prune SQL, executed against SQLite with the migration applied: a re-sync leaves
  columns Garmin does not own untouched, never deletes and reinserts a session, prunes only
  within its own session, and does not prune on an empty list.
- A forced failure in each step leaves the other step's result intact and the exit code
  non-zero.
- Worker: grouping into exercises, `label_source`, unit conversion, `NULL` weight reads as
  absent, and `get_entries` returning no strength rows.

Against real data, after the import: 23 sessions and 238 sets as of 2026-09-30 plus anything
since, per-session set counts equal to the list record's `totalSets`, and the 2026-09-30 session
showing twelve `workout`-labelled sets with `feel` 75 and `effort` 30.
