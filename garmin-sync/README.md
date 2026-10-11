# garmin-sync

Pulls Garmin sleep data and strength sessions into the Life Hub D1 database: one summary row
per night, and one row per strength session with a row per working set. Self-contained Python
package; does not import from or touch the TypeScript worker in `../src` — the two halves meet
only at the D1 tables (`sleep`, `strength_sessions`, `strength_sets`; see `../migrations/`).

**Read-only against Garmin** — every call is a read; never a write/upload/delete.

## Layout

```
src/garmin_sync/
  config.py        # load + validate .env (Garmin + Cloudflare D1 + R2 creds)
  garmin.py        # login (token reuse, rehydrated/persisted via R2) + the read calls
  logical_date.py  # the two date rules: wake date for sleep, 6am-Toronto day for sessions
  extract.py       # raw JSON -> SleepRow; missing night -> None
  strength.py      # activity payloads -> SessionRow + SetRows
  archive.py       # gzip raw JSON -> R2
  d1.py            # D1 REST client: parameterized, column-scoped upserts
  r2.py            # R2 REST client: get/put/delete (Bearer token, no S3 SigV4/boto3)
  sync.py          # orchestration + CLI
tests/             # pytest for the correctness-critical pure functions
samples/  raw/     # gitignored (personal health data)
```

R2 layout (bucket `life-hub`, shared across Life Hub — not exclusive to this pipeline):
```
garmin-sync/
  session/garmin_tokens.json       # Garmin login session, rehydrated/persisted each run
  raw/<logical_date>.json.gz       # full raw nightly payload, gzipped
  raw-activities/<activity_id>.json.gz   # one strength session: list record, sets, detail
```
Convention: every object lives under its owning subsystem's top-level prefix (`garmin-sync/`
here); nothing is ever written at bucket root.

## Setup

```sh
cd garmin-sync
uv sync --locked --extra dev             # Python from .python-version, packages from uv.lock
source .venv/bin/activate

cp .env.example .env                     # fill in Garmin + Cloudflare D1/R2 creds
```

Dependencies are pinned in `uv.lock`, and CI installs from it, so the unattended sync only
changes when the lockfile does. After editing `pyproject.toml`, run `uv lock` and commit the
result.

`.env` needs (see `.env.example`):
- `GARMIN_EMAIL`, `GARMIN_PASSWORD`
- `LIFEHUB_D1_ACCOUNT_ID`, `LIFEHUB_D1_DATABASE_ID` (the life-hub DB id), `LIFEHUB_D1_API_TOKEN`
  (scoped **D1 Edit**) — namespaced `LIFEHUB_D1_*` so they never collide with wrangler's own
  `CF_*`/`CLOUDFLARE_*` credential vars
- `LIFEHUB_R2_BUCKET`, `LIFEHUB_R2_API_TOKEN` (scoped **Object Read & Write** on the `life-hub`
  bucket only) — reuses `LIFEHUB_D1_ACCOUNT_ID` for the account id, same Cloudflare account

All three Cloudflare tokens (D1, R2, and the Worker's own deploy token) should be **Account API
Tokens**, not User API Tokens — a User token dies if that user's Cloudflare login/2FA/access
ever changes, which is exactly the kind of silent breakage this pipeline is built to avoid.

Apply the migrations to the D1 database (from the repo root):

```sh
wrangler d1 migrations apply life-hub --remote
```

## Run

```sh
garmin-sync --dry-run              # extract + print rows, write NOTHING to D1
garmin-sync                        # last night, plus the last 7 days of strength sessions
garmin-sync --date 2026-07-25      # sync a specific night (Garmin calendarDate)
garmin-sync --backfill 3           # sync last night + the 2 prior nights (upsert-safe)
garmin-sync --from-archive --date 2026-07-25
                                   # re-extract from the R2 archive (no Garmin call) to
                                   # backfill new columns for already-captured nights.
                                   # --date here is a logical (wake) date — archives are
                                   # keyed by logical_date, not Garmin's calendarDate
garmin-sync --only strength --strength-since 2026-07-01
                                   # import strength history from a date
garmin-sync --from-archive --only strength --activity 24555510933
                                   # re-extract one strength session from the R2 archive
```

The run is two steps, sleep then strength. A failure in one is reported and the other still
runs; the exit code is non-zero if either failed. `--only sleep|strength` runs one.

Two Garmin calls per night: `get_sleep_data` (required) + `get_hrv_data` (optional — its
failure just leaves the HRV columns NULL). Write path: **pull → archive raw (gzip) → extract
summary → upsert row**. A night with no main sleep block writes **no row** (never a
zero-filled one). Re-running any night is idempotent (UPSERT on `logical_date`).

Strength sessions: one call lists the last 7 days of activities, then two per strength session,
`get_activity_exercise_sets` and `get_activity` (the only place the end-of-workout Self
Evaluation answers appear). Write path: **pull → archive raw → extract → upsert the session →
upsert its sets → prune stored sets absent from Garmin's list**. A set is keyed on its start time, which
survives an edit in Garmin Connect; Garmin's own `messageIndex` does not. Re-running is
idempotent, and the 7-day window is what picks up a set corrected in the app after the fact.

Watch: after the two pulls, the run reads the program and every stored session from D1, replays
them into a target per exercise (`targets.py`), builds one Garmin workout per program workout
with the target in each step's note (`watch_workout.py`), and updates the workout it owns on
Garmin where the result differs from what it last sent. `--only watch` runs this alone, and
`--dry-run` prints the targets and both workouts and writes nothing. These two workouts are the
only things the sync ever writes to Garmin; `settings.watch_updates` = `off` in D1 stops that.

A session reviewed in Life Hub (`strength_sessions.reviewed_at` set by the Worker) keeps its
sets as they are: the set upsert and the prune both skip it, because a review corrects sets by
writing over Garmin's values. The session row's own Garmin columns still refresh.

`--from-archive` re-extracts from the R2 gzip archive instead of calling Garmin — used to
backfill newly-added columns onto already-captured nights. It backfills everything **except**
the HRV columns (the archive holds only the sleep payload, not the HRV payload), which stay
NULL until a live re-sync.

**Two-writer table.** The nightly sync owns the Garmin columns; the `log_melatonin` MCP tool
(in the TS worker) owns the manual `melatonin_mg` column. Both writes are column-scoped, so
neither clobbers the other — a hand-entered melatonin dose survives every re-sync.

## Tests

```sh
pytest          # both date rules, extraction, the D1 writes against SQLite, step isolation
ruff check src tests
```

## Notes

- `sleep.logical_date` is the **wake-date** (America/Toronto calendar date of the main block's
  end), intentionally different from the worker's 6am-Toronto nutrition rule.
  `strength_sessions.logical_date` uses the 6am rule, on the session's start. Both use the
  Toronto tz, so they still join on `logical_date`.
- Both the Garmin session token and the raw archive live in R2 now (`garmin-sync/session/
  garmin_tokens.json`, `garmin-sync/raw/<logical_date>.json.gz`) — local disk is no longer
  read or written by the sync path. A local `raw/` directory may still exist from before the
  move to R2; it's an untouched redundant copy, not what the code reads.
- Intraday time-series (HR/HRV/stress/SpO2/movement curves) are **not** stored as columns —
  only the ~20 summary scalars. The gzipped raw archive keeps every field re-extractable.
