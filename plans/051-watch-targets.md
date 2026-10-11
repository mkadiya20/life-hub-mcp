# Next targets and the two workouts on the watch (issue #51)

**Status:** proposal — built on the same branch and awaiting merge; steps 2–7 under Sequencing
are done. The migration is not applied, the delivery check is open, and nothing but a
placeholder workout has been sent to Garmin.

## Context

Issue #51 states the outcome: Life Hub owns two workouts on the watch, each set's note carries
its target, and the nightly sync turns a finished session into the next targets and updates the
workout. This doc records where that logic lives and how it stays correct when a session is
corrected after the fact.

## Approaches considered

### 1. Where the rule runs

Only the Python sync can talk to Garmin, and the Worker cannot be called by it. So either the
rule is written twice, or one side computes and the other reads the result from D1.

**Chosen: the sync computes, the Worker reads.** A third step in the run, `watch`, after sleep
and strength: read the program and the sessions from D1, work out targets, build the two
workouts, update Garmin, and store what it published. The Worker shows that stored result and
never recomputes it. One implementation of the rule, next to the only code that can act on it.

### 2. How targets are kept

**A. A current-target row per exercise, changed in place after each session.** Rejected: it
needs a per-session "already applied" marker, and a session corrected by a review after it was
applied cannot be re-applied without unwinding what came after it.

**B. A log of changes, one row per session and exercise.** Same problem one level down: a
corrected session rewrites history in the middle of the log.

**C. Replay — chosen.** Targets are a pure function of the program, the sessions and any manual
overrides. Every run starts from nothing and folds over the sessions in order. Running twice
gives the same answer by construction, and a review that fixes a missing weight or relabels a
swapped exercise simply changes the next run's answer.

What is stored is what was published, not a running state:

- `watch_targets` — one row per exercise: the weight sent to the watch, why, and from which
  session. Rewritten by every run. This is a record of what the watch was told, which the
  Worker cannot derive, so it is not a derived total in the sense the storage rules forbid.
- `exercise_target_overrides` — a weight the user set by hand through Claude, with a timestamp.
  The replay treats it as an event at that time.

No seed rows. An exercise with no override and no session from a Life Hub workout takes its
base from the most recent trusted session that contains it, which is the agreed starting point.

### 3. Matching a set to its slot

A recorded set carries `wktStepIndex`, the index of the workout step it came from. Inside a
repeat group every iteration shares one index (checked on the 2026-09-30 session), so an index
names an exercise's working sets as a block and their order gives the set number.

The index only means something against the version of the workout that was on the watch, and
the workout changes: a warm-up appears, a slot gains a set, an exercise is swapped. So each
published version is kept:

- `watch_workout_versions (workout_id, published_at, steps)` — `steps` is a JSON list of
  `{index, exercise_id, slot, role}` with `role` one of `warmup`, `work`.

A session is read against the latest version published before it started. The watch may not
have synced that version yet, so the match is checked: every set's Garmin label must agree with
its step. If it does not, the previous version is tried; if none fits, the session changes
nothing and is flagged.

After a review relabels a set (a swapped exercise), the set counts toward the exercise it now
names, with the slot's rep range.

### 4. The rule

Per exercise, per session, on the working sets only. `W` is the working weight: the weight
most of those sets used, the heaviest on a tie.

| Case | Next base |
|---|---|
| A set has no reps recorded | unchanged (the step was skipped or not finished) |
| A working set has no weight, on an exercise that is not bodyweight | unchanged, flagged |
| `W` is more than 30% away from the base | unchanged, flagged |
| Every planned set was done at `W` or more and reached `reps_max` | `max(base, W + step)` |
| Otherwise | `W` |

`max(base, W + step)` is what makes a lighter restart end the moment its targets are met: a
session at 70 lb against a base of 90 that hits every rep goes back to 90, not to 75.

The gap reduction is applied when the workout is built, not stored: 10% off the base when the
exercise was last done 10 or more days before the run, 20% at 28 or more, rounded to the
exercise's step. It therefore stays inside the 30% band.

Bodyweight exercises carry no weight and no weight target; their note gives the rep range.
For an assisted exercise the step is subtracted, since less help is harder.

### 5. Publishing

`update_workout` on a stored `workoutId`, never delete and recreate, so a failure leaves the
previous version in place. `program_workouts` gains `garmin_workout_id`, `published_at`,
`publish_error` and `publish_failed_at`, written only by the sync.

After each create or update the workout is sent to the watch with `push_workout_to_device`,
Garmin Connect's "send to device", and is recorded as published only once that is accepted. A
placeholder uploaded with no schedule and then sent this way appeared in the watch's Workouts
list on its next sync (2026-10-11). Whether the upload alone would have delivered it was not
separated out. Nothing is scheduled: the rotation has no dates.

### 6. The switch

A `settings (key, value)` table with `watch_updates` = `on` | `off`, written by a Worker tool
and read by the sync before it touches Garmin. Off still computes and stores targets.

## Design

### Tables — migration `0012_watch_targets.sql`

- `exercises.weight_step_lb REAL NOT NULL DEFAULT 5`
- `program_slots`: `rest_kind` (`press` | `timed`), `rest_s`, `warmup` (0/1), `open_last_set`
  (0/1), seeded as agreed: press on bench press, shoulder press, deadlift and leg press;
  warm-ups on bench press and deadlift; an open last set on lateral raise, curl, pushdown, leg
  curl, calf raise and the ab machine.
- `program_workouts`: the four publish columns.
- `watch_targets`, `watch_workout_versions`, `exercise_target_overrides`, `settings`.

### Sync — `garmin-sync/`

- `targets.py` — the replay and the rule, pure functions over rows. No I/O.
- `watch_workout.py` — builds one Garmin workout and its step list from a program workout and
  targets. Per slot: warm-up steps (bench and deadlift: about half the target, never under 45
  lb, and about three quarters; one within 10 lb of the next set is dropped), a repeat group of
  the working sets with the rep count at `reps_max` and the note `95 lb · 6–10 reps`, an
  open-ended last set where the slot has one, and the slot's rest.
- `d1.py` — reads for the program and sessions; writes for the published result.
- `sync.py` — the `watch` step, isolated like the other two, with `--only watch`. `--dry-run`
  prints targets and workouts and writes nothing anywhere.

### Worker — `src/`

- `get_strength_program` adds, per slot, the published target, its reason and whether it is
  flagged; per workout, when it was last published and any publish error; and whether watch
  updates are on. `next_workout` uses `garmin_workout_id` when the last session has one.
- `set_exercise_target` — a manual override.
- `set_watch_updates` — the switch.

## Sequencing

1. The delivery check with a placeholder workout.
2. Migration `0012`.
3. `targets.py` with a test per rule case, then replay tests including a session corrected
   after the fact.
4. `watch_workout.py` and its step list, tested against the payload shape Garmin accepted in
   the 2026-10-11 test.
5. D1 reads and writes, the `watch` step, dry run in CI on the branch.
6. Worker reads and the two tools.
7. Docs.
8. Apply the migration (with the user's go-ahead), merge, then one manual run with the user
   watching before the schedule takes over.

## Risks

- **The rule is only as good as its inputs.** A forgotten swap inside 30% of the base is taken
  as a real weight. The band is a floor on damage, not a detector.
- **A version mismatch holds targets.** Training before the phone has synced a new version is
  checked by label, which catches a changed exercise but not a changed set count.
- **Garmin's private API can change.** The step is isolated, fails loudly in the run, and
  leaves the watch on its last good workout.
- **Replay cost grows with history.** One query per run over sessions done from two workouts;
  years of training is a few thousand rows.

## Verification

- Unit tests for every row of the rule table, the gap reduction, warm-up selection, and replay
  idempotence.
- A dry run of the workflow on the branch, read against the agreed starting weights.
- The first real publish is a manual run confirmed on the watch.
