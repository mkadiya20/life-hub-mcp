# Sleep read and correction path (issue #2)

**Status:** shipped 2026-08-05 in #15 (`71d2b62`); #2 closed.

## Context

Issue #2 states the problem: the `sleep` table is the only table with no read path and no
correction path, so the melatonin-taper correlation the pipeline exists to answer cannot be
asked, and a mis-logged dose can only be undone with `wrangler d1 execute`.

What has changed since the issue was written is that its trigger is now comfortably met. Seven
consecutive scheduled syncs succeeded, 2026-07-29 through 2026-08-04, each returning
`enhanced_confirmed_final` for every night it touched, including the freshest. D1 holds roughly
2026-07-18 through 2026-08-04. The data is trustworthy and unreadable.

Intended outcome: ask "how did sleep score track against melatonin dose?" in the Claude app and
get an answer, and clear a wrong dose without a shell.

## Decisions settled before implementation

- **`clear_melatonin(date)`, not a nullable dose on `log_melatonin`.** `log_melatonin` already
  upserts, so re-calling it with a new dose corrects a wrong value, backdating included; the one
  operation genuinely missing is clearing. Folding clearing into `log_melatonin` as
  `dose_mg: z.number().positive().nullable()` is safe in itself — `.nullable()` leaves the field
  in `required`, so only an explicit `null` clears and an omitted field is a schema error, unlike
  `.optional()`. It fails on `date`, which is optional and defaults to `melatoninNight()`:
  clearing would inherit that default and silently clear the night now beginning. Making `date`
  conditionally required is not expressible here, because `registerTool` takes a `ZodRawShape`
  with no object to `.refine()`, so the rule would become a runtime `throw` the model cannot see.
  A second tool keeps every constraint in the schema, and gives each path one SQL shape and one
  description — clearing can delete a row, which is a surprising thing to document under a name
  beginning `log_`.
- **Clearing an orphan partial row deletes it.** Nulling the column on a row that exists only
  because `log_melatonin` created it leaves a night whose every metric is NULL — in a read that
  is indistinguishable from "watch not worn," and it is permanent if the date was a typo the
  sync will never reach. So: null the column, then drop the row if and only if nothing
  Garmin-sourced is present.
- **No sleep adapter in the registry.** `Adapter<>` assumes a ULID `id`, a `stem`, an envelope,
  and `toBody`/`applyEdit`. Sleep has none of those, is keyed on `logical_date`, and is written
  by an external process. It gets a standalone module instead.
- **Scoped tools, not a generic SQL tool**, for the reason #2 gives: `sleep` shares a database
  with every other tracker, and an unscoped query tool grants cross-tracker access nothing
  validates. Same objection that gates `run_analysis` in #11.
- **#8 stays out.** Its trigger is "alongside the sleep read tool," but the window size and
  output shape are easier to settle with the read tool in hand.

## Work

Two milestones. Stop after milestone 1, verify, report, and confirm before starting 2.

### 1. `src/sleep.ts` and `get_sleep_summary`

New module `src/sleep.ts`. It imports `dateSchema` from `@/schema` and the null helpers from
`@/rows`, and nothing from `@/registry` or `@/store` — sleep does not go through the adapter
dispatch.

**`SleepNight` + `sleepNightFromRow(row: Row): SleepNight`** — a pure row-to-object mapping with
no D1 in it, using `numOrNull` / `strOrNull` from `src/rows.ts` the way the adapters do. Columns
surfaced per night:

| group | columns |
|---|---|
| key + manual | `logical_date`, `melatonin_mg` |
| duration | `total_sleep_s`, `deep_s`, `light_s`, `rem_s`, `awake_s`, `awake_count`, `unmeasurable_sleep_s` |
| timing | `sleep_start_local`, `sleep_end_local`, `bedtime_offset_min` |
| score | `sleep_score`, `score_feedback`, `sleep_need_baseline`, `sleep_need_actual`, `sleep_need_feedback` |
| physiology | `resting_hr`, `avg_hr`, `avg_overnight_hrv`, `hrv_baseline`, `hrv_weekly_avg`, `hrv_status`, `avg_respiration`, `avg_sleep_stress`, `avg_spo2`, `lowest_spo2`, `restless_moments`, `body_battery_change` |
| provenance | `sleep_window_confirmation_type` |

Left out on purpose: `garmin_calendar_date`, `sleep_start_gmt` / `sleep_end_gmt`, `logged_at`
and `source` are reference and provenance, not analysis inputs; `deep_pct` / `rem_pct` /
`light_pct` are derivable from the stage seconds already returned.

**NULL keys are dropped from the emitted object**, so a night the watch missed reads as absent
rather than a wall of nulls, and a 30-night pull stays compact.

**`getSleepSummary(db, startDate, endDate)`** — one `SELECT * FROM sleep WHERE logical_date >= ?
AND logical_date <= ? ORDER BY logical_date`, mapped through `sleepNightFromRow`. Same shape as
`listEntries` in `src/store.ts`.

**Register `get_sleep_summary`** in `src/index.ts` alongside `get_daily_totals`, taking
`start_date` / `end_date` through the shared `dateSchema`. Two things the description has to
carry, because a caller gets them wrong otherwise: `logical_date` is the WAKE date, the morning
the night ended, which is not the 6am rule every other tool uses; and a missing night means no
watch data, never zero.

### 2. `clear_melatonin`

**`clearMelatonin(db, date)`** in `src/sleep.ts`, as one `db.batch([...])`:

```sql
UPDATE sleep SET melatonin_mg = NULL WHERE logical_date = ? AND melatonin_mg IS NOT NULL;
DELETE FROM sleep WHERE logical_date = ? AND melatonin_mg IS NULL AND sleep_end_gmt IS NULL;
```

`sleep_end_gmt` is the orphan test. The sync sets it on every row it writes, and a night with no
main sleep block writes no row at all, so NULL there means nothing Garmin-sourced ever landed.
The outcomes come from the statements' `meta.changes`, the way `deleteEntry` in `src/store.ts`
already reads them.

The `melatonin_mg IS NOT NULL` guard on the UPDATE is what makes those counts mean anything.
SQLite counts a row as changed when an UPDATE matches it, whether or not the value differs, so
without the guard a night that never had a dose reports `cleared`. With it, `changes = 0` means
a dose did not exist, which is the question the caller is asking.

Three outcomes, not four: `absent` covers both "no row for that night" and "a row with no dose."
They are indistinguishable to a caller and neither is actionable differently, so the tool's
contract is about doses, not rows.

**Register `clear_melatonin`** in `src/index.ts` directly after `log_melatonin`. `date` is
required, with no implicit "now": clearing the wrong night is precisely the mistake this tool
exists to fix, so it should not be guessable. The description states that it nulls one column
and does not touch a synced night's Garmin data, and that the date is a wake date. It returns
which of the three outcomes happened, so the assistant reports rather than assumes.

**Update `.claude/CLAUDE.md`**: two rows in the Tools table, and a note in the two-writer-rule
section that clearing is column-scoped on the same terms as writing.

## Tests

`src/sleep.test.ts`, vitest, following `src/logical-date.test.ts`. All against the pure mapping
and the outcome logic — no D1 mock, consistent with keeping each layer independently testable.

| Case | Assertion |
|---|---|
| full row | every listed column maps through with its type intact |
| sparse row | NULL columns are absent from the object, not present as `null` |
| partial row | a melatonin-only row yields exactly `logical_date` + `melatonin_mg` |
| wake-date rule | a row whose `garmin_calendar_date` differs from `logical_date` keys on `logical_date` |
| clear outcomes | the `meta.changes` pairs map to cleared / removed / absent |

## Verification

```sh
npm run check          # oxlint + oxfmt + tsc + vitest
```

Against real data, note this machine's wrangler is not authorized for the remote D1 (`code:
7403`); the working credentials are the `LIFEHUB_D*` values in `garmin-sync/.env` and the
GitHub Secrets. Either re-auth wrangler or go through the D1 REST API the sync already uses.

1. Read 2026-07-18 to 2026-08-04 back and check the scores and stage seconds are sane, and that
   any night without watch data is absent rather than zero-filled.
2. **Confirm the two-writer rule in production** — the verification gap #2 exists to close, and
   which no run log can answer, since the sync's `melatonin=None` line reports what it wrote,
   not what is stored. `log_melatonin` on a night that already has Garmin data, then
   `get_sleep_summary` over that date: the dose is there and every Garmin column survived.
3. After the next scheduled sync, re-read the same night — `melatonin_mg` must survive the
   upsert's `COALESCE`.
4. `clear_melatonin` on that night: reports cleared, dose gone, Garmin columns still present.
5. `clear_melatonin` on a future date carrying a `log_melatonin`-only row: reports the row
   removed, and `get_sleep_summary` no longer lists that night.

`ci.yml` deploys the Worker on merge to master (paths `src/**`), so the tools reach the Claude
app on merge.

## Noted, not in scope

Issue #10 (sync trigger hour) is answerable now, and the answer is recorded there rather than
here: four of nine usable scheduled runs missed the freshest night entirely, and the
`confirmation=` counts the issue proposed measuring have no variance to measure.

An earlier revision of this section claimed those runs all captured their freshest night. That
was wrong — the scan behind it grepped for `no main block` while the log string is
`no main sleep block`, so every skipped night was invisible.
