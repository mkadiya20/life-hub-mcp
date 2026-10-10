# garmin-sync

Pulls Garmin sleep data and upserts one nightly summary row per night into the Life Hub D1
database. Self-contained Python package; does not import from or touch the TypeScript worker
in `../src` — the two halves meet only at the D1 `sleep` table (`../migrations/0003_sleep.sql`).

**Read-only against Garmin** — only `get_sleep_data` is called; never a write/upload/delete.

## Layout

```
src/garmin_sync/
  config.py        # load + validate .env (Garmin + Cloudflare D1 + R2 creds)
  garmin.py        # login (token reuse, rehydrated/persisted via R2) + get_sleep_data
  logical_date.py  # wake-date attribution (sleep's OWN rule, not the 6am nutrition cutoff)
  extract.py       # raw JSON -> SleepRow; missing night -> None
  archive.py       # gzip raw JSON -> R2 (garmin-sync/raw/<logical_date>.json.gz)
  d1.py            # D1 REST client: parameterized UPSERT on logical_date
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

Apply the sleep-table migrations to the D1 database (from the repo root):

```sh
wrangler d1 migrations apply life-hub --remote   # 0003 creates + 0004 expands the sleep table
```

## Run

```sh
garmin-sync --dry-run              # extract + print rows, write NOTHING to D1
garmin-sync                        # sync last night -> upsert to D1
garmin-sync --date 2026-07-25      # sync a specific night (Garmin calendarDate)
garmin-sync --backfill 3           # sync last night + the 2 prior nights (upsert-safe)
garmin-sync --from-archive --date 2026-07-25
                                   # re-extract from the R2 archive (no Garmin call) to
                                   # backfill new columns for already-captured nights.
                                   # --date here is a logical (wake) date — archives are
                                   # keyed by logical_date, not Garmin's calendarDate
```

Two Garmin calls per night: `get_sleep_data` (required) + `get_hrv_data` (optional — its
failure just leaves the HRV columns NULL). Write path: **pull → archive raw (gzip) → extract
summary → upsert row**. A night with no main sleep block writes **no row** (never a
zero-filled one). Re-running any night is idempotent (UPSERT on `logical_date`).

`--from-archive` re-extracts from the R2 gzip archive instead of calling Garmin — used to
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
- Both the Garmin session token and the raw archive live in R2 now (`garmin-sync/session/
  garmin_tokens.json`, `garmin-sync/raw/<logical_date>.json.gz`) — local disk is no longer
  read or written by the sync path. A local `raw/` directory may still exist from before the
  move to R2; it's an untouched redundant copy, not what the code reads.
- Intraday time-series (HR/HRV/stress/SpO2/movement curves) are **not** stored as columns —
  only the ~20 summary scalars. The gzipped raw archive keeps every field re-extractable.
