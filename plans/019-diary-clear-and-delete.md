# Correcting a sleep diary (issue #19, milestone 4)

**Status:** record — shipped as milestone 4.

## Context

Milestones 1–3 shipped capture. A night can be logged, accreted through the day, validated for
ordering, and filed against the right wake date. Nothing can take anything back.

There is no path to clear a diary field and no path to delete a diary row. `delete_entry` is
registry-only and the diary is a daily record, so a mis-entered night is permanent in D1. Two
things follow from that, and the second is the reason this milestone is not merely a convenience:

- Milestone 2 **deliberately omitted a correct validation rule** because of it. `attempted: false`
  should forbid `attempted_sleep_at` — you cannot have begun an attempt you did not make — but
  with no way to clear the timestamp, correcting `attempted` on a night that already carries one
  would strand a row that can never be made valid again. The missing clear path is holding a
  correctness rule hostage.
- The diary holds one row after two weeks. Volume is about to arrive: #1 (nudge surface) is what
  will finally drive nightly logging, and nightly logging at midnight produces mistakes. A stuck
  row is exactly the kind of friction that ends adherence, which the issue names as the main risk
  to the whole plan.

Order matters here. Clearing has to exist before the validation rule can be tightened, and both
should land before nudges drive volume.

## What is already there, and does not need building

**Interval clearing works today.** `returns_to_bed: []` and `naps: []` already clear a night's
intervals: supplying an array replaces the stored set, and an empty array emits the `DELETE` with
no `INSERT` after it. Verified against `logSleepDiary` by asserting on the emitted batch, not by
reading. It is untested and unmentioned in the tool description, so this milestone pins it with a
test and one sentence — it does not add a mechanism.

**`dailyRecord.clear()` exists**, but is shaped for the melatonin case rather than this one. It
takes `presentColumn` and `orphanWhen` because `sleep` has two writers and a row that loses its
dose may have nothing left in it. The diary has one writer, wants an arbitrary set of fields
cleared per call, and its row is never an orphan — you either keep the night or delete it.

## Decisions

### Two tools, not one

`clear_sleep_diary` nulls named fields. `delete_sleep_diary` removes the night.

A single tool taking an optional `fields` list would mean that **omitting an argument silently
escalates a field edit into a night deletion**. Two names make the destructive path impossible to
reach by accident, and the split already has precedent: `clear_melatonin` and `delete_entry` are
separate concepts today.

### `attempted` cannot be cleared

It is `NOT NULL` (migration 0007), so the enum of clearable fields excludes it by construction.
To undo `attempted`, delete the night.

This is the honest answer rather than a limitation worked around. `attempted` is the row's reason
to exist — a diary row without it records nothing `sleep` does not already record, and the whole
argument for a separate table was that `attempted` is what distinguishes a night Garmin cannot
see from a night it merely did not measure.

### The date defaults asymmetrically

- `clear_sleep_diary` — `date` optional, defaulting through `diaryNight()` like logging does.
- `delete_sleep_diary` — `date` **required**.

A destructive whole-night operation should not infer its target from the clock. It costs nothing:
the model fills the date in from what the user said. The asymmetry is the point.

### The validation rule stays narrow

Once clearing exists, add to `assertDiaryOrdering`'s neighbourhood: a merged record with
`attempted: false` must not carry `attempted_sleep_at`. Judged against the merged record, like
ordering, so a write flipping `attempted` is checked against the timestamp already stored.

**Only that field.** The broader rule — that an unattempted night should also reject
`est_onset_latency_min`, `remembered_awakenings`, `est_awake_minutes` and `final_wake_at` — is
tempting and wrong. "Awake all night, never tried to sleep, 480 minutes awake" is a coherent and
diagnostically useful record. `attempted_sleep_at` is the only flat contradiction: a time at which
an attempt began, on a night with no attempt.

### Where the code lives

**Generalize `dailyRecord.clear()`**, and put the row delete there too.

`clear()` gets `presentColumn` and `orphanWhen` as optional. Absent `orphanWhen`, the row is never
dropped; absent `presentColumn`, the "was there anything to clear" guard becomes an OR across the
named columns. Melatonin's call site does not change.

The row delete went to `daily-record.ts` rather than staying local, reversing what this doc first
proposed. The "one caller keeps it local" rule was borrowed from milestone 1's child handling and
does not transfer: child handling is diary-specific logic — kind mapping, sequence numbers,
replace semantics — whereas `DELETE FROM <table> WHERE logical_date = ?` is the daily-record key
convention and nothing else. Keeping it in `sleep-diary.ts` would have meant hand-writing SQL
against a daily record's own key, which is what #31 existed to remove.

## Sequencing

### 1. Generalize the clear primitive

`ClearSpec.presentColumn` and `ClearSpec.orphanWhen` become optional in `src/daily-record.ts`.
Melatonin behaviour unchanged and pinned by the existing suite.

### 2. `clear_sleep_diary`

A `fields` array validated against the clearable columns (everything owned by the diary except
`attempted`), plus the optional `date`. Returns `cleared` or `absent`.

`removed` is unreachable for the diary — with no `orphanWhen` the delete statement is never
emitted — so the diary's return type narrows rather than carrying an outcome it can never produce.

### 3. `delete_sleep_diary`

Removes the row for a required `date`. `sleep_diary_intervals` goes with it through the foreign
key's `ON DELETE CASCADE`, which D1 enforces. Returns `deleted` or `absent`.

### 4. `attempted` stops being required on every write

Optional in the schema; required by `logSleepDiary` only when the night has no stored row. See
the section below for why it belongs in this milestone rather than the next.

### 5. The deferred validation rule

`attempted: false` forbids `attempted_sleep_at` on the merged record. This lands last because it
is the step the other four exist to make safe.

### 6. Documentation

The `.claude/CLAUDE.md` tool table gains both tools, and its `delete_entry` row now reads "neither
sleep nor the diary" — the diary has its own delete path rather than reaching through the generic
one. The daily-record bullet gains clear and delete-by-date, and names both records rather than
one.

## Risks

**Generalizing `clear()` weakens the two-writer rule.** This is the one failure mode worth naming:
`sleep` is written concurrently by the Python sync, and a clear that stopped being column-scoped
would destroy Garmin data. Mitigated by leaving melatonin's call site untouched, and checked by
mutation — the existing tests pin `cleared` / `removed` / `absent`, and dropping the
`presentColumn IS NOT NULL` guard must fail them.

**`delete_sleep_diary` reaching the `sleep` table.** Different tables, so it cannot, but the test
should say so out loud: a synced `sleep` row for the same wake date survives its diary being
deleted. The two are joined on `logical_date` at read time and are otherwise independent.

**The cascade not firing.** D1 enforces declared foreign keys, verified previously and relied on
by migration 0007. Pin it: deleting a night with intervals leaves none behind.

## Verification

- Clearing a field leaves the night's other fields intact.
- Clearing on a night with nothing stored reports `absent`, and creates no row.
- `attempted` is not accepted as a clearable field.
- Deleting a night takes its intervals and leaves a same-dated `sleep` row alone.
- Deleting a night that does not exist reports `absent` rather than erroring.
- `returns_to_bed: []` and `naps: []` clear intervals — the behaviour that already works.
- A write setting `attempted: false` against a stored `attempted_sleep_at` is rejected; clearing
  the timestamp first makes the same write succeed. That pair is the milestone's real subject.
- Melatonin's clear outcomes are unchanged, by mutation.

## Folded in: `attempted` on a night that already exists

`attempted` was required on every `log_sleep_diary` call, so a later write had to restate it, and a
wrong guess overwrote the one field the separate table exists to hold. Clearing naps hit this
directly, since that routes through `log_sleep_diary` with an empty array.

It is now optional in the schema and required by `logSleepDiary` only when the night has no stored
row. The check costs nothing: `logSleepDiary` already reads the stored record to judge ordering
against the merged result, so the read was there to be used.

This is what makes the milestone's central pair work in practice. Correcting a night is
`clear_sleep_diary` for the timestamp and then `log_sleep_diary` for `attempted: false` — and the
second call no longer has to restate anything it would be guessing at.
