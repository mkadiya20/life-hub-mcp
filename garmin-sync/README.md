# garmin-sync

Pulls Garmin sleep data and upserts one nightly summary row per night into the Life Hub D1
database. Self-contained Python package; does not import from or touch the TypeScript worker
in `../src` — the two halves meet only at the D1 `sleep` table (`../migrations/0003_sleep.sql`).

**Read-only against Garmin** — only `get_sleep_data` is called; never a write/upload/delete.

## Layout

```
src/garmin_sync/
  config.py        # load + validate .env (Garmin + Cloudflare D1 creds)
  garmin.py        # login (token reuse) + get_sleep_data
  logical_date.py  # wake-date attribution (sleep's OWN rule, not the 6am nutrition cutoff)
  extract.py       # raw JSON -> SleepRow; missing night -> None
  archive.py       # gzip raw JSON -> raw/<logical_date>.json.gz
  d1.py            # D1 REST client: parameterized UPSERT on logical_date
  sync.py          # orchestration + CLI
tests/             # pytest for the correctness-critical pure functions
probe.py           # Stage 1 field-discovery script (kept for reference)
samples/  raw/     # gitignored (personal health data)
```

## Setup

```sh
cd garmin-sync
python3 -m venv .venv --copies          # already created if you ran Stage 1
source .venv/bin/activate
pip install --upgrade -e '.[dev]'        # installs the package + pytest/ruff

cp .env.example .env                     # fill in Garmin creds + Cloudflare D1 creds
```

`.env` needs (see `.env.example`):
- `GARMIN_EMAIL`, `GARMIN_PASSWORD`
- `LIFEHUB_D1_ACCOUNT_ID`, `LIFEHUB_D1_DATABASE_ID` (the life-hub DB id), `LIFEHUB_D1_API_TOKEN`
  (scoped **D1 Edit**) — namespaced `LIFEHUB_D1_*` so they never collide with wrangler's own
  `CF_*`/`CLOUDFLARE_*` credential vars

Apply the sleep-table migrations to the D1 database (from the repo root):

```sh
wrangler d1 migrations apply life-hub --remote   # 0003 creates + 0004 expands the sleep table
```

## Run

```sh
garmin-sync --dry-run              # extract + print rows, write NOTHING to D1
garmin-sync                        # sync yesterday -> upsert to D1
garmin-sync --date 2026-07-25      # sync a specific night (Garmin calendarDate)
garmin-sync --backfill 3           # sync yesterday + the 2 prior nights (upsert-safe)
garmin-sync --from-archive --date 2026-07-25
                                   # re-extract from raw/<date>.json.gz (no Garmin call) to
                                   # backfill new columns for already-captured nights
```

Two Garmin calls per night: `get_sleep_data` (required) + `get_hrv_data` (optional — its
failure just leaves the HRV columns NULL). Write path: **pull → archive raw (gzip) → extract
summary → upsert row**. A night with no main sleep block writes **no row** (never a
zero-filled one). Re-running any night is idempotent (UPSERT on `logical_date`).

`--from-archive` re-extracts from the local gzip archive instead of calling Garmin — used to
backfill newly-added columns onto already-captured nights. It backfills everything **except**
the HRV columns (the archive holds only the sleep payload, not the HRV payload), which stay
NULL until a live re-sync.

**Two-writer table.** The nightly sync owns the Garmin columns; the `log_melatonin` MCP tool
(in the TS worker) owns the manual `melatonin_mg` column. Both writes are column-scoped, so
neither clobbers the other — a hand-entered melatonin dose survives every re-sync.

## Tests

```sh
pytest          # wake-date derivation, extraction, missing-night handling
ruff check src tests
```

## Notes

- `logical_date` is the **wake-date** (America/Toronto calendar date of the main block's end),
  intentionally different from the worker's 6am-Toronto nutrition rule. Both use the Toronto
  tz, so they still join on `logical_date`.
- Raw archives are local (`raw/`) in Stage 2; they move to R2 in Stage 3 when the job runs
  unattended in GitHub Actions.
- Intraday time-series (HR/HRV/stress/SpO2/movement curves) are **not** stored as columns —
  only the ~20 summary scalars. The gzipped raw archive keeps every field re-extractable.
