# Life Hub MCP Server

Standing context for Claude Code. Decisions here are settled unless the user says otherwise.

## What this is

A personal life-tracking system for a single user (`mkadiya20`). Two halves that meet only at
the D1 database:

- **`src/`** — a remote MCP server (Cloudflare Worker, TypeScript) that Claude talks to. The
  user says "3 eggs and oatmeal" in the Claude app; the LLM estimates macros and calls a tool;
  the Worker writes rows to D1.
- **`garmin-sync/`** — a self-contained Python package that pulls Garmin sleep data nightly and
  upserts it into the same D1. Runs unattended in GitHub Actions. Does not import from `src/`.

## Stack

- Cloudflare Workers + TypeScript for the MCP server. Do NOT propose Python/Pyodide here.
- **Cloudflare D1** for all structured, queryable data. (An earlier design used R2 markdown
  files as the primary store; that was migrated away from — see "Storage model".)
- **Cloudflare R2** for shared blobs across Life Hub: Garmin session tokens, raw payload
  archives. Not for structured rows.
- Python 3.10 + `garminconnect` for the sync. Garmin auth needs `curl_cffi` browser
  impersonation, which is why this half cannot run in a Worker.
- MCP over streamable HTTP, GitHub OAuth. Client is Claude (web/desktop/mobile), but keep the
  server standard MCP so other clients need zero server changes.

## Storage model

**D1 is the source of truth.** Header table + child tables per entry type, dispatched through
the adapter registry (`src/registry.ts`). Adding a type = one adapter file + one registry row.

Tables: `meals`/`meal_items`, `weight`, `vitals`, `mocks`/`mock_tasks`/`mock_misses`/
`mock_task_weaknesses`, `sleep`.

- Entries carry a ULID `id` (stable identifier) and a `logical_date` (what dashboards group on).
- **`sleep` is outside the registry.** Its primary key is `logical_date`, it has no ULID, stem
  or envelope, and it is written externally — none of the `Adapter<>` contract fits. Its access
  lives in `src/sleep.ts`, a peer of `src/store.ts`, NOT in `src/adapters/`. Registering it
  would silently wire it into `get_entries` and `delete_entry`, which dispatch over the whole
  registry, and a generic delete of a sleep row would break the two-writer rule below.
- Daily/weekly totals are always DERIVED at read time, never stored as mutable aggregates.
- Migrations are numbered SQL in `migrations/`, applied with
  `wrangler d1 migrations apply life-hub --remote`.

R2 layout — one top-level prefix per owning subsystem, **nothing at bucket root**:

```
life-hub (bucket)
└── garmin-sync/
    ├── session/garmin_tokens.json
    └── raw/<logical_date>.json.gz
```

A future subsystem claims its own prefix. This rule exists because the bucket was once found
holding an entire synced Obsidian vault at root (~105MB) alongside dead pre-D1 nutrition files.

## Tools

Writes are typed per entry type; reads are generic.

| Tool | Notes |
|---|---|
| `log_meal` / `edit_meal` | macros estimated by the LLM, `input_text` kept for audit |
| `log_weight` / `edit_weight` | |
| `log_vitals` / `edit_vitals` | |
| `log_mock` / `edit_mock` | TCF (French exam) mock results |
| `log_melatonin` / `clear_melatonin` | write and clear ONLY `sleep.melatonin_mg` (see two-writer rule) |
| `get_entries` | generic, date-range, optional type filter |
| `get_daily_totals` | nutrition rollups |
| `get_sleep_summary` | nightly sleep rows, wake-dated; NULL columns omitted, never zeroed |
| `get_mock_stats` | |
| `delete_entry` | generic, by ULID — adapter-registry types only, so never sleep |

Access is fail-closed: an authenticated but unlisted GitHub user gets no tools at all.

## Two correctness rules that are easy to break

**1. Two different logical-date rules. They are not interchangeable.**

- **Nutrition and other manual entries: 6am–6am Toronto.** A meal logged at 12:30am belongs to
  the *previous* calendar date. Applies only to implicit "now" — an explicit date is used
  verbatim.
- **Sleep: wake-date.** The Toronto calendar date the main sleep block *ended*.

Both convert via the IANA `America/Toronto` zone, never a hardcoded −5/−4 offset (DST switches
at 2am, inside the 6am window). Because both use Toronto, they still join on `logical_date`.

For sleep, always derive from `sleepEndTimestampGMT` (a true instant). Garmin's `*Local` epoch
fields have the offset already baked in — converting them double-applies it (verified: yields
06:01 instead of the true 10:01 wake).

**2. The `sleep` table has two writers. Both must be column-scoped.**

The Python sync owns every Garmin-sourced column; `log_melatonin` owns `melatonin_mg`. A naive
whole-row upsert from either side silently destroys the other's data. The sync's upsert
`COALESCE`s melatonin; `log_melatonin` touches only its own column and creates a partial row if
the night hasn't synced yet.

Clearing is scoped on the same terms: `clear_melatonin` nulls the column and never deletes a
synced night. It drops the row only where `sleep_end_gmt IS NULL` — the sync sets that on every
row it writes, so NULL there means the row exists solely because a dose was logged against it.

Related: a night with no main sleep block writes **no row** — never a zero-filled one. Genuinely
absent fields are `NULL`, never `0`.

## Automation

Three path-filtered workflows, so a change to one half never triggers the other:

- `ci.yml` — TS lint/typecheck/vitest + deploy to Workers. Paths: `src/**`, `package.json`, etc.
- `garmin-sync-ci.yml` — pytest + ruff. Paths: `garmin-sync/**`.
- `garmin-sync.yml` — the actual sync. `schedule` (`0 14 * * *` = 10:00 Toronto EDT) +
  `workflow_dispatch`. **Deliberately no push trigger** — every run touches Garmin's
  bot-defended auth.

The sync re-fetches a trailing window (`--backfill 3`) each run, so a late or re-scored night is
silently corrected next time. Session tokens round-trip through R2 so an ephemeral runner logs in
silently; if Garmin ever demands MFA unattended, the job fails loudly with a recovery message
rather than hanging.

All Cloudflare credentials are **Account** API tokens, not User tokens — a User token dies with
that user's login/2FA and would break the pipeline silently.

## Tracking work

- **Someday ideas → Idea issues** (`idea` label) using
  `.github/ISSUE_TEMPLATE/idea.yml`. An Idea is worth keeping but is not ready to do; its
  defining field is a concrete **Trigger** — the condition that promotes it from someday to now.
- **Actionable work → Work issues** (`next` label) using
  `.github/ISSUE_TEMPLATE/work.yml`. A Work issue is ready to do now; its defining field is
  concrete **Done when** criteria describing the observable state required to close it.
- Research-backed Work should record the evidence it rests on and distinguish any assumptions
  from durable requirements. If later evidence invalidates an assumption, update or supersede
  the issue rather than preserving a stale premise as if it were a software invariant.
- Keep every issue **independently shippable and self-contained**. Reference code, migrations,
  tests, and durable issue relationships directly from the issue. Use explicit relationships
  such as `Supersedes #8`, `Blocked by #21`, or `Follow-up to #2` when they clarify the graph.
- **One outcome with interdependent parts → a plan doc** in `plans/`, named
  `<issue>-<slug>.md` so it points back at the ticket it executes. Kept after shipping as a
  reference for why the change took the shape it did. A **Status:** line under the title says
  whether it is a proposal or a record, so a reader can tell without checking git. The plan is
  the implementation record; the issue remains the durable statement of the problem and outcome.

## Conventions

- Comments state current facts, not project history. If a comment would go stale, it probably
  shouldn't exist. **Delete on sight**, no exceptions asked for:
  - **Dated phrasing** — "so far", "used to", "previously", "no longer", "Stage N". A reader six
    months out has no way to check whether it's still true.
  - **The bug it now prevents.** The fix is the diff; the guard is the test name. A comment
    describing the old wrong behaviour outlives the behaviour.
  - **Rules already stated elsewhere.** Say it in one place. A second copy is a second thing to
    keep in sync, and the copies diverge silently.
  - **Justification against unbuilt work.** Pointing at an open issue dates the comment to that
    issue's lifetime and reads as speculation once it ships or closes.

  What survives: what the code does *now* and what a reader would get wrong without being told.
  A docstring on a function whose neighbours have one-liners should be a one-liner too.
  `scripts/check-comment-staleness.sh` catches the first bullet mechanically; the rest is a read.
- Discuss approach before large changes; the user reviews architecture first.
- Keep each layer independently testable.
- No secrets in code — Worker bindings/secrets, `.env` locally (gitignored), GitHub Secrets in CI.
- No external nutrition APIs (USDA/Nutritionix/etc.) — LLM-only macro estimation.
