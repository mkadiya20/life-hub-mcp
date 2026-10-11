# Life Hub

A personal life-tracking system. Two halves that meet only at a
[Cloudflare D1](https://developers.cloudflare.com/d1/) database:

- **`src/`** — a remote [MCP](https://modelcontextprotocol.io) server (Cloudflare Worker) for
  manual logging. You type a freeform meal in Claude ("3 eggs, oatmeal, a chicken breast,
  rice"); the model estimates macros and calls a tool; the Worker writes rows to D1.
- **`garmin-sync/`** — a Python package that pulls Garmin sleep data nightly and upserts it into
  the same database, unattended via GitHub Actions. See [its README](garmin-sync/README.md).

```
Claude app ──parse+estimate──▶ MCP tool ──▶ Worker ──┐
                                                     ├──▶ D1 (life-hub)
Garmin API ──▶ garmin-sync (GitHub Actions, daily) ──┘
                     │
                     └──▶ R2: session token + raw payload archive
```

## Storage

**D1 is the source of truth.** A header table per entry type plus child tables where needed,
dispatched through the adapter registry in [`src/registry.ts`](src/registry.ts) — adding a type
is one adapter file and one registry row.

| Domain | Tables |
|---|---|
| Nutrition | `meals`, `meal_items` |
| Bodyweight | `weight` |
| Vitals | `vitals` |
| TCF mocks (French exam prep) | `mocks`, `mock_tasks`, `mock_misses`, `mock_task_weaknesses` |
| Sleep (Garmin) | `sleep` |
| Strength training (Garmin) | `strength_sessions`, `strength_sets` |
| Training program | `exercises`, `program_workouts`, `program_slots`, `program_slot_options` |

Every entry carries a ULID `id` and a `logical_date`. Daily and weekly totals are **derived at
read time**, never stored as mutable aggregates. Schema lives in [`migrations/`](migrations/),
applied with `wrangler d1 migrations apply life-hub --remote`.

[Cloudflare R2](https://developers.cloudflare.com/r2/) holds blobs rather than rows — currently
the Garmin session token and gzipped raw payload archives. One top-level prefix per owning
subsystem; nothing at bucket root.

## Two logical-date rules

They are deliberately different and must not be interchanged. Both convert through the IANA
`America/Toronto` zone (DST-aware), never a fixed offset.

- **Manual entries — 6am to 6am.** A meal logged at 12:30am belongs to the *previous* calendar
  date. Applies only to an implicit "now"; an explicit date from the user is used verbatim.
- **Sleep — wake-date.** The Toronto calendar date the main sleep block ended, derived from
  Garmin's GMT timestamp.

Because both use Toronto dates, the two still join on `logical_date`.

## Tools

Writes are typed per entry type, so each tool's schema shows exactly that type's fields. Reads
are generic over the shared envelope.

| Tool | Kind | Purpose |
|---|---|---|
| `log_meal` / `edit_meal` | write | Nutrition entry; totals derived from per-unit macros × qty. Raw input text is kept for audit. |
| `log_weight` / `edit_weight` | write | Bodyweight, optional waist / body-fat / notes. |
| `log_vitals` / `edit_vitals` | write | Blood pressure, heart rate, and related readings. |
| `log_mock` / `edit_mock` | write | TCF mock exam results, per-task breakdown. |
| `log_melatonin` | write | Melatonin dose for a night. Writes **only** `sleep.melatonin_mg`. |
| `get_entries` | read | Entries in a date range as compact JSON; optional type filter. |
| `get_daily_totals` | read | Per-day nutrition rollups. |
| `get_mock_stats` | read | Aggregate TCF mock performance. |
| `get_strength_sessions` | read | Garmin strength sessions in a date range, sets grouped into exercises. |
| `review_strength_session` | write | Correct a session's sets (exercise, reps, weight), add a note, mark it reviewed. |
| `search_strength_exercises` | read | Look up Garmin's catalog name for an exercise. |
| `get_strength_program` | read | The training program, the next workout, weekly sets per muscle, and the exercise list. |
| `get_exercise_progress` | read | One exercise across sessions. |
| `add_strength_exercise` | write | Add an exercise under a Garmin catalog name. |
| `update_strength_program` | write | Change a program slot's exercise, sets or rep range. |
| `set_exercise_target` | write | Set an exercise's target weight by hand. |
| `set_watch_updates` | write | Pause or resume updates to the workouts on the watch. |
| `delete_entry` | read | Delete by ULID + type. |

Access is fail-closed: an authenticated GitHub user not in `ALLOWED_USERNAMES`
([`src/index.ts`](src/index.ts)) gets no tools at all.

### The `sleep` table has two writers

The Python sync owns every Garmin-sourced column; `log_melatonin` owns `melatonin_mg`. Both
writes are **column-scoped**, so neither clobbers the other — a hand-entered dose survives every
re-sync. A naive whole-row upsert from either side would silently destroy the other's data.

## Stack

- Cloudflare Workers + TypeScript; Durable Object for MCP session state
- Cloudflare D1 for structured data, R2 for blobs
- MCP over streamable HTTP, built on the [`agents`](https://www.npmjs.com/package/agents) SDK
- GitHub OAuth via
  [`@cloudflare/workers-oauth-provider`](https://www.npmjs.com/package/@cloudflare/workers-oauth-provider),
  gated to an allowlist
- Python 3.13 + [`garminconnect`](https://github.com/cyberjunky/python-garminconnect) for the
  sync. Garmin's auth needs `curl_cffi` browser impersonation, which is why that half cannot run
  in a Worker.

Entries carry nested `tags` (e.g. `health/nutrition`) intended for Obsidian grouping. No vault
sync is currently wired up — the data model keeps the field, but nothing consumes it today.

## Development

```bash
npm install          # deps + lefthook pre-commit hook
npm run dev          # wrangler dev
npm run check        # lint + format check + type-check
```

Tools can be exercised against the `/mcp` endpoint with the
[MCP Inspector](https://github.com/modelcontextprotocol/inspector) or any MCP client.

## Deployment

Bindings (D1 `life-hub`, KV `OAUTH_KV`, Durable Object `MCP_OBJECT`) are declared in
`wrangler.jsonc`.

Worker secrets, via `npx wrangler secret put <NAME>`:

- `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` — from a GitHub OAuth App whose callback is
  `https://<worker-url>/callback`
- `COOKIE_ENCRYPTION_KEY` — e.g. `openssl rand -hex 32`

Pushes to `master` that touch Worker paths deploy automatically via `ci.yml`. Then add
`https://<worker-url>/mcp` as a custom connector in Claude and authenticate through GitHub.

All Cloudflare API tokens used here — D1, R2, and the deploy token — should be **Account** API
tokens, not User tokens: a User token dies with that user's login or 2FA changes, which would
break the unattended sync silently.

## Automation

Three path-filtered GitHub Actions workflows, so a change to one half never triggers the other:

| Workflow | Trigger | Does |
|---|---|---|
| `ci.yml` | push/PR on `src/**`, `package.json`, `wrangler.jsonc`, … | lint, type-check, deploy |
| `garmin-sync-ci.yml` | push/PR on `garmin-sync/**` | pytest + ruff |
| `garmin-sync.yml` | daily cron + manual dispatch | runs the Garmin sync (sleep, strength, watch workouts) |

The sync workflow deliberately has **no push trigger** — every run touches Garmin's
bot-defended auth, so a code push shouldn't cause one.

## Tracking work

Future work lives in GitHub issues labelled `idea`, each gated on a trigger condition rather
than a priority. Design docs for in-flight work live in `plans/` and are committed, so deleting
one on completion stays recoverable through git history.
