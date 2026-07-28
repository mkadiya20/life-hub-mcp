# Date correctness sweep (issue #7)

**Status:** shipped 2026-07-28 in #14 (`0e8ef08`); #7 closed.

## Context

A check of the 2026-07-28 scheduled Garmin sync turned into a date-handling audit of both
halves of the repo. The sync itself was healthy — it ran (2h08m late, GitHub cron queueing),
wrote three settled nights, archived each to R2. But the run surfaced that last night was never
requested at all, and pulling that thread found six more date defects.

The root cause is shared: **three logical-date rules coexist** — 6am–6am Toronto for manual
entries, wake-date for sleep, and (newly named here) the melatonin night — and the code lets
them leak into each other's territory. One leak was actively corrupting data.

Intended outcome: every date rule is explicit, named, and pinned by a test, so the next leak
fails CI instead of silently mis-filing a night.

Decisions settled before implementation:

- **No data migration needed.** `sleep.melatonin_mg` had never been written; every sleep row in
  D1 is Garmin backfill. The rule change was safe to make outright.
- **The cron stays at `0 14 * * *`.** More confirmation-state samples are wanted before
  retuning the hour (issue #10). Manual `workflow_dispatch` covers a too-early run — and only
  actually works once item 2 lands.
- **Add vitest** for the TypeScript half, which had no test runner at all.
- **`bedtime_offset_min` should be wall-clock**, not elapsed time. It already was — see item 5.

## Work

Seven items. 1, 4, 5, 6, 7 are mutually independent; 2 and 3 are one line and ship together.

### 0. Plan folder + convention update

Create `plans/` and put this plan in it — issue number prefix so a plan doc is traceable to its
ticket. Update the **Tracking work** bullet in `.claude/CLAUDE.md`, which said plan docs are
deleted once shipped; they are now kept as references.

### 1. `log_melatonin` writes to the wrong night

`src/index.ts` used `date ?? logicalDate()` — the nutrition 6am rule — for a value written to
`sleep.logical_date`, which is a wake-date. Every pre-bed dose landed one night early.

In `src/logical-date.ts`:

- Add a `nextCalendarDate(date: string)` helper mirroring the existing
  `previousCalendarDate(year, month, day)` — same trick of using UTC math purely for calendar
  rollover, no timezone involved.
- Export `melatoninNight(instant = new Date())` returning `nextCalendarDate(logicalDate(instant))`.
  The 6am rule already pulls a post-midnight instant back a day, so `+1` resolves both a 22:30
  and a 00:30 dose to the same wake date. Keep it a distinct named export rather than a
  parameter on `logicalDate` — the whole failure mode here is two rules being treated as one.

In `src/index.ts`: swap the default to `melatoninNight()`, and reword the tool description —
"omit it only to mean today" is ambiguous when three day-boundary rules are in play.

### 2 + 3. Sync anchor: yesterday → today, and UTC → Toronto

`garmin-sync/src/garmin_sync/sync.py` carried both bugs on one line:

```python
anchor = date.fromisoformat(target) if target else date.today() - timedelta(days=1)
```

`date.today()` is the runner's UTC date while every `logical_date` written is Toronto-derived,
and the `- 1` meant a 10am run never asked for the night that ended that morning.

Give `_dates_to_sync` an injectable `now` (default `None` → `datetime.now(TORONTO)`), reusing
the `TORONTO` zone already defined in `logical_date.py` rather than declaring a second one.
Anchor becomes today's Toronto date. `--date` still wins verbatim.

The injectable `now` is the prerequisite for testing this at all — ambient `date.today()` is
exactly why the function had no tests.

Follow-on doc edits, since the default behaviour changes: the `sync.py` module docstring, the
`--backfill` help text, and the **Run** section of `garmin-sync/README.md`.

### 4. `--from-archive` reads by the wrong key

Archives are written under `row.logical_date` (derived) but were read under `cdate` (the
requested Garmin `calendarDate`). Identical on every night observed so far, but item 6 exists
precisely because they aren't guaranteed to agree.

Resolved by making the key space explicit rather than by changing it: the archive key **is**
the logical date — that matches `raw_key()`, the R2 layout in CLAUDE.md, and the D1 primary
key. So `--from-archive --date X` takes a *logical* date, while live mode's `--date X` takes a
Garmin `calendarDate`.

Rejected the alternative of archiving under `cdate`: it would key R2 objects by Garmin's date
while D1 keys by ours, which is the same class of bug one level down.

### 5. `bedtime_offset_min` — not a bug; made explicit and tested

**The audit was wrong about this one.** It claimed the function returned true elapsed time
because it subtracted two aware datetimes, and that a fixed routine would therefore read an
hour off on the two DST-transition nights. Verified against both 2026 transitions: old and new
implementations agree to the microsecond on every fixture.

CPython ignores the common tzinfo when subtracting two aware datetimes that share the *same*
tzinfo object, returning the naive difference. Both operands carried the same `TORONTO`
`ZoneInfo` instance, so no offset ever entered the arithmetic — it was already wall-clock.

Kept the change anyway, reframed: make both sides naive before subtracting so the intent is on
the page rather than resting on a rule that is easy to misread. The correctness of the column
had been depending on an unstated invariant — normalizing either operand through UTC first
would have silently switched it to elapsed time without touching this line.

The tests are the real deliverable here: DST behaviour had no coverage at all. A fixed 11:50pm
routine now demonstrably reads 350 on both sides of a transition, which is what lets the
rolling-SD metric in issue #8 measure behaviour rather than the calendar. Fall-back night maps
01:30 EDT and 01:30 EST to the same 450 — ambiguous by construction, once a year, and the right
answer for a "what time did you go to bed" metric.

### 6. Midnight-crossing attribution test

Pure test work. The archived 2026-07-21 night is asleep `2026-07-20T23:13` local, awake
`2026-07-21T09:12` local — a sleep block that spans midnight.

The meaningful assertion is that attribution follows the block's **end**, not its start:
`wake_logical_date` returns `2026-07-21`, which is Garmin's `calendarDate` and is *not* the
sleep-start date. A future refactor to `sleepStartTimestampGMT` then fails loudly.

The wake instant itself (09:12) is nowhere near midnight, so this does not duplicate the
existing `test_post_midnight_wake_is_NOT_shifted_by_6am_rule` — that one covers the
midnight-adjacent wake, this one covers the midnight-spanning block.

Fixtures are built synthetically from those wall-clock times. The real payload lives in R2 and
`samples/`/`raw/` are gitignored as personal health data, so a test must not depend on it.

### 7. Stale schema comment

`migrations/0003_sleep.sql` documented `logical_date` as derived from `sleepEndTimestampLocal`
— the exact field the code deliberately avoids, because the `*Local` fields bake the offset in
and double-apply it through a conversion. Comment-only fix; D1 tracks applied migrations by
name, so nothing re-runs.

## Tests

The Python pure functions were already well covered. The gaps were date *selection*, which had
no tests at all, and the TypeScript half, which had no test runner at all.

**vitest** — `vitest` devDependency, a `"test": "vitest run"` script, and a `Test` step in
`ci.yml`, mirroring how `garmin-sync-ci.yml` runs pytest as its own step. The date functions
are pure and use `Intl.DateTimeFormat`, which works in plain Node, so no
`@cloudflare/vitest-pool-workers` is needed.

| Item | Test |
|---|---|
| 1 | `src/logical-date.test.ts`: 22:30 and 00:30 doses resolving to the same wake date; a dose across a DST boundary; month/year rollover; and an assertion that `melatoninNight() !== logicalDate()` for an evening instant, so the rules can't be silently re-merged |
| 2+3 | `_dates_to_sync` with `now` injected: window includes today's wake date; a 23:30 EDT instant (03:30 UTC the next day) still yields the Toronto window — the regression test for item 3; `--date` still overrides |
| 4 | Round-trip through a fake R2 client on a night where `calendarDate != logical_date`, asserting key written == key read |
| 5 | Fixtures on both 2026 transition nights asserting wall-clock semantics, plus the fall-back ambiguity |
| 6 | `wake_logical_date` on the 2026-07-21 instant, asserting it equals the wake date and not the sleep-start date |

## Verification

```sh
npm run test && npm run check          # vitest + oxlint + oxfmt + tsc
cd garmin-sync && pytest && ruff check src tests
```

`garmin-sync --dry-run --backfill 3` is the natural end-to-end check for items 2–4, but it
needs Garmin/D1/R2 credentials, so it has to be run locally from `garmin-sync/.env` or observed
on the next scheduled run. The tell that item 2 worked: the run log lists today's date as the
first night rather than yesterday's.

Item 1 can't be verified until the Worker deploys on merge to master. After that,
`log_melatonin` with no `date` should write to the night now beginning.
