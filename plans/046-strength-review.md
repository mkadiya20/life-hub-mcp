# Reviewing and correcting strength sessions (issue #46)

**Status:** proposal — built on the same branch and awaiting merge; steps 1–7 under Sequencing
are done, the remote migration and the review of imported sessions are not.

## Context

Issue #46 states the outcome: a strength session can be reviewed in Claude, its sets corrected
in place, a note added, and the session marked reviewed, after which the nightly sync leaves its
sets alone.

#42 stored sessions exactly as Garmin recorded them and anticipated this work as "user-owned
correction data beside Garmin's columns". This plan does not do that. It records why, and what
has to be true for the simpler shape to be safe.

## Approaches considered

### 1. Where a correction lives

**A. Columns beside Garmin's** (`exercise_id`, `reps_corrected`, `weight_g_corrected`,
`excluded`), read as "the correction if there is one, otherwise Garmin's". Nothing is lost and
the two writers are separated by column, the same way `sleep` separates the sync from
`log_melatonin`. Rejected on cost: four columns, a COALESCE on every read, and a "show the
original" path, for something that stops being used once sessions are done from watch
workouts, whose labels are exact.

**B. Fix it in Garmin Connect and let the sync carry it.** No write path in Life Hub at all.
Rejected: the 23 imported sessions are outside the 7-day window, relabelling them set by set in
the phone app is the tedious part this slice exists to remove, and it is unverified that a
label edited in the app comes back through the API.

**C. Overwrite Garmin's columns, and hand the session's sets to the review tool — chosen.** A
correction is an `UPDATE` of `garmin_category`, `garmin_exercise`, `reps` or `weight_g`. The
sync would revert that on its next run, so ownership of a session's sets moves on
`reviewed_at`: the sync writes them while it is NULL and skips them once it is set.

What C gives up: Garmin's original values are not kept in D1 after an overwrite. They remain in
Garmin and in `garmin-sync/raw-activities/<activity_id>.json.gz`. Reopening a session
(`reviewed_at = NULL`) and syncing it restores them.

### 2. What marks a session reviewed

**Any write through the review tool.** A separate "mark reviewed" step would allow a session
with corrections and no `reviewed_at`, which the next sync would silently revert. So there is
no half-corrected state: a call that corrects a set, saves a note, or does neither (confirming
the session as recorded) sets `reviewed_at`. Only `reopen` clears it.

The cost is that a note-only review of a workout-led session also stops later Garmin Connect
edits to it from syncing. Accepted: the user edits on the watch during the session, and
`reopen` is the way back.

### 3. What a corrected name is

**A. A Life Hub exercise table** with ids, plain names, muscles and a Garmin mapping. This is
needed by the training program, not by this slice, and is deferred to that work.

**B. Garmin's catalog names — chosen.** A corrected label is a `(category, exercise)` pair from
Garmin's public catalog (47 categories, 1,531 exercises), which is the vocabulary a watch
workout already produces, so corrected and workout-led sessions agree without a mapping. Every
pair stored today exists in the catalog (checked 2026-10-11 against all 239 sets).

The Worker carries the catalog as names only (about 39 KB) and refuses a pair that is not in
it. Without that check the model would invent plausible names. Muscles stay out of the bundle
until something reads them.

Known gap: the catalog has no entry for some machines (no chest-press machine). Those take the
nearest name, and the session note carries the rest.

### 4. Adding and removing sets

Not built. A set written by the tool would have no Garmin row behind it, and in the wearer's
experience the watch never drops one: a forgotten set is started and ended on the watch, then
filled in. Garmin's list is taken as complete.

### 5. Detecting mistakes

Not built. The model spots a missing weight between two sets at the same load, or 2 reps in a
run of 12s, from the set list it is shown. The tool description tells it to look.

## Design

### Tables — migration `0009_strength_review.sql`

```sql
ALTER TABLE strength_sessions ADD COLUMN note TEXT;          -- free text from the wearer
ALTER TABLE strength_sessions ADD COLUMN reviewed_at TEXT;   -- UTC ISO 8601; NULL = not reviewed
```

`strength_sets` is unchanged.

### Sync — `garmin-sync/src/garmin_sync/d1.py`

The session upsert is unchanged: it names Garmin's columns, so `note` and `reviewed_at` survive
it, and the session's own Garmin fields keep refreshing after review.

The two set statements gain one condition each:

- upsert: `INSERT … SELECT ?, … FROM json_each(?) WHERE NOT EXISTS (reviewed session ?)`. This
  replaces `WHERE true`, and takes the activity id a second time (three parameters).
- prune: `… AND NOT EXISTS (reviewed session for this set's activity_id)`.

A reviewed session therefore gains, loses and changes no sets. Nothing else in the sync
changes; it needs no read of D1 and reports nothing new.

### Worker — `src/`

**`src/garmin-exercises.ts`** — the catalog as `Record<category, string[]>`, with
`isGarminExercise(category, exercise?)` and a text search. Generated from Garmin's public
`Exercises.json`; the header says so.

**`src/strength.ts`**

Read changes:

- each set carries `set_id`, its `start_gmt`, which is its key;
- a session carries `reviewed` and, when present, `note`;
- `label_source` is `workout` when `wkt_step_index` is set, otherwise `confirmed` when the
  session is reviewed, otherwise `detected`;
- a session carries `needs_review`: not reviewed, and at least one `detected` set. A session
  done entirely from a workout never needs review;
- `getStrengthSessions` takes an optional `needsReviewOnly`.

Writes, both one `db.batch`:

- `reviewStrengthSession(db, activityId, { corrections, note })`. Each correction names
  `set_ids` and any of `category` + `exercise`, `reps`, `weight` + `unit`. Before anything is
  written it checks the session exists, every `set_id` belongs to it, and every name is in the
  catalog; one failure rejects the whole review. A name change sets `garmin_probability` to
  NULL, since that number described the label it replaced. A weight is converted to grams;
  `weight: null` clears it for a bodyweight set. Then `reviewed_at = now`, and `note` when
  given.
- `reopenStrengthSession(db, activityId)` clears `reviewed_at` and keeps the note.

**`src/index.ts`** — tools:

| Tool | Notes |
|---|---|
| `review_strength_session` | the write above; `reopen: true` instead of corrections reopens. Returns the session as it now reads |
| `search_strength_exercises` | text search over the catalog, so a name is found before the write and not by a failed call |
| `get_strength_sessions` | gains `needs_review_only`; description covers `confirmed`, `set_id`, and what to look for when reviewing |

`search_strength_exercises` is one tool more than the design doc listed. The alternative is
discovering names through validation errors.

Strength stays outside the adapter registry.

## Sequencing

1. Migration `0009`.
2. Sync: the two set statements and their tests against SQLite with both migrations applied.
3. Catalog module and its tests.
4. Read changes in `src/strength.ts`.
5. Review and reopen writes, tested against a real SQLite database through a D1-shaped
   wrapper (`node:sqlite`), since the SQL is the thing that can be wrong.
6. Tools in `src/index.ts`.
7. Docs: `.claude/CLAUDE.md` (the ownership rule, tools table), both READMEs.
8. Apply the migration to remote (with the user's go-ahead), merge, deploy.
9. After shipping: review the 23 imported sessions with the user, from a prepared first guess.

The migration has to be applied before the Worker deploys, and before the first sync run on the
new code: both name `reviewed_at`. Merging this branch deploys the Worker, so step 8 applies
the migration first.

## Risks

- **A deploy ordering mistake breaks the nightly sync**, not just strength: the set upsert
  would fail on a missing column. The strength step is isolated from sleep, so sleep still
  syncs, and the fix is to apply the migration.
- **An overwrite cannot be undone in place.** Reopen and sync restores Garmin's values for a
  session inside the 7-day window; an older one needs a `strength_since` run or a re-extract
  from the archive.
- **A reviewed session ignores later Garmin Connect edits.** Intended, and stated in the tool
  description so the model can say so.
- **Catalog drift.** Garmin adds exercises; the bundled copy would refuse a name the watch can
  produce. It only gates corrections, never the sync, so the effect is a refused correction and
  a regenerated file.

## Verification

- Python tests: a reviewed session keeps corrected sets, gains and loses none, and holds only
  itself; reopening hands its sets back; the review columns survive a session upsert.
- Worker tests: the read shapes above; a review that corrects name, reps and weight across
  several sets; rejection of an unknown session, a foreign `set_id` and a non-catalog name with
  nothing written; reopen.
- A dry run of the sync workflow on the branch after the migration is applied.
- On the live database: review one imported session through Claude, run the sync, confirm its
  sets are unchanged; reopen it, re-import, confirm Garmin's values are back.
