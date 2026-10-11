# The exercise list and training program in Life Hub (issue #48)

**Status:** proposal — built on the same branch and awaiting merge; steps 1–6 under Sequencing
are done, the two remote migrations are not.

## Context

Issue #48 states the outcome: Life Hub holds the user's exercise list and training program, and
Claude can show the program, check muscle coverage, show progress per exercise and change the
program on request. Next-workout targets and the watch are later work that reads this.

This doc records the choices #48 leaves open.

## Approaches considered

### 1. How a set finds its exercise

**A. An `exercise_id` on every set.** Exact, and lets two Life Hub exercises share a Garmin
name. Rejected: it is a second label on a set beside Garmin's, the review tool and the sync
would both have to keep it right, and the reviewed history would need back-filling.

**B. A lookup on the Garmin name — chosen.** `exercises` has a unique
`(garmin_category, garmin_exercise)`. A set belongs to the exercise whose pair it carries, and
to none if no row has it. Nothing is stored on the set. A watch workout built from the program
produces these same names, so workout-led sets resolve with no extra step.

The cost is one Garmin name per exercise. Where Garmin has no name for a machine, the row takes
the nearest unused name as a stand-in and its own `name` says what it is. In the agreed routine
that is one row: the ab crunch machine, on `CRUNCH/WEIGHTED_CRUNCH`.

A category-only label (`SHOULDER_PRESS` with no exercise) never resolves. Every row names a
specific exercise.

### 2. Where muscles live

**A. An `exercise_muscles` table**, filled when a row is created. Rejected: it copies a pure
function of the Garmin name into D1, and the copy can disagree with the catalog.

**B. Read from the bundled catalog — chosen.** `src/garmin-exercises.json` grows from names to
names with primary and secondary muscles. An exercise's muscles are looked up from its Garmin
name on read, so they are Garmin's by construction and never the model's.

### 3. The shape of a slot

A slot has an ordered list of options. Rank 0 is the main exercise and the rest are its
alternatives; the slot points at whichever option is current. Swapping to an alternative moves
the pointer and leaves the list as it was, so swapping back is the same operation.

- `program_workouts (id, name, position)` — `position` is the rotation order.
- `program_slots (workout_id, position, exercise_id, sets, reps_min, reps_max)`
- `program_slot_options (workout_id, position, rank, exercise_id)`

One program, no versions. A change log is needed once changes are made unattended, and belongs
to that work.

### 4. Which workout is next

Not stored. A counter drifts the first time a session is done off-plan or imported late.

Each session is matched to the workout whose slot options account for most of its sets, using
only trusted labels (a reviewed session, or a set from a workout step). The next workout is the
one after the most recent matched session's, in rotation order, and the first one when nothing
matches. A session that matches no workout is skipped.

This is a heuristic until sessions are done from Life Hub's own watch workouts, at which point
`garmin_workout_id` identifies the workout exactly.

### 5. What "covered" means

No list of required muscle groups is written down. A change is refused when a muscle that is a
primary muscle of at least one current slot would have none afterwards. The seeded routine sets
the baseline: chest, shoulders, lats, traps, biceps, triceps, hamstrings, lower back, quads,
calves, abs.

Weekly sets per muscle are derived: a slot's sets count as direct for its exercise's primary
muscles and indirect for its secondary ones, scaled by sessions per week spread evenly over the
workouts.

### 6. What kind of data this is

Not an event, a daily record or a synced session: nothing here is logged. `src/catalog.ts`
gains `kind: "reference"` for tables that describe intent and are edited in place. They stay
outside the adapter registry.

## Design

### Tables — migration `0010_strength_program.sql`

`exercises (id TEXT PRIMARY KEY, name, garmin_category, garmin_exercise, weight_kind)` with
`UNIQUE (garmin_category, garmin_exercise)` and `weight_kind` one of `added`, `bodyweight`,
`assisted`. `assisted` means a recorded weight is help, not load, so a lower number is harder.

Plus the three program tables above, seeded with the agreed routine: 12 slots, their
alternatives, and the assisted dip, which is in the history and reads wrongly as bodyweight.

### Data change — migration `0011_strength_label_tidy.sql`

In reviewed sessions only, since a review is what makes a label the user's:

- `SHOULDER_PRESS` with no exercise → `BARBELL_SHOULDER_PRESS`
- `LATERAL_RAISE` with no exercise → `DUMBBELL_LATERAL_RAISE`
- `CRUNCH` with no exercise → `WEIGHTED_CRUNCH`, for sessions recorded in `America/New_York`

The crunch sets recorded in `Asia/Kolkata` are a different exercise and stay as they are. A
migration is the record of the change; it finds no rows on a fresh database.

### Worker — `src/`

- **`src/garmin-exercises.ts`** — the catalog with muscles; `garminMuscles(category, exercise)`.
- **`src/strength-program.ts`** — reads (the exercise list, the program, next workout,
  coverage, progress for one exercise) and writes (add an exercise, change a slot).
- **`src/strength.ts`** — an exercise group carries the Life Hub `name` when its Garmin pair is
  on the list.

Tools:

| Tool | Notes |
|---|---|
| `get_strength_program` | workouts and slots with alternatives, the next workout, weekly direct and indirect sets per muscle at `sessions_per_week` (default 4), and the exercise list |
| `get_exercise_progress` | one exercise across sessions, trusted labels only: each session's sets, top set and volume |
| `add_strength_exercise` | a new row with an explicit Garmin name; refused when the name is not in the catalog or another exercise has it |
| `update_strength_program` | a slot's exercise (an option, or any listed exercise, which joins the options), sets or rep range; refused when a covered muscle would lose its last direct slot |

## Sequencing

1. Catalog with muscles.
2. Migration `0010` and the program module's reads, tested against SQLite.
3. Writes and their refusals.
4. `get_strength_sessions` naming, the tools, the catalog kind.
5. Migration `0011`.
6. Docs.
7. Apply both migrations to remote (with the user's go-ahead) before merge, since merging
   deploys a Worker that reads the new tables.

## Risks

- **A stand-in name is shown on the watch.** Accepted for the one machine affected.
- **The next-workout heuristic can be wrong** after an unusual session. It is advice until
  watch workouts carry the link, and the tool says which session it was derived from.
- **The tidy cannot be undone from D1.** The three category-only labels were the user's own
  review output and the specific names are theirs too; reopening a session and re-importing it
  restores Garmin's originals, not the category-only state.

## Verification

- Every seeded exercise is in Garmin's catalog, and the seeded program covers the baseline.
- Coverage, next workout and progress are tested on a SQLite database with both migrations.
- Each refusal writes nothing.
- On the live database after the tidy: no reviewed set is left on the three category-only
  labels except the 13 `Asia/Kolkata` crunch sets, and set counts are unchanged.
