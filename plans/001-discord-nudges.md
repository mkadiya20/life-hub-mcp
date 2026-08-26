# Nudges into Discord (issue #1)

**Status:** record — shipped.

## Context

Everything Life Hub knows how to capture manually has stopped being captured. Read from D1 on
2026-08-25:

| table | rows | last logged | |
|---|---|---|---|
| `sleep` | 34 | 2026-08-24 | automated, current |
| `vitals` | 25 | 2026-08-18 | 7 days |
| `weight` | 6 | 2026-08-17 | 8 days |
| `sleep_diary` | 1 | 2026-08-11 | 14 days |
| `meals` | 130 | 2026-08-09 | 16 days |

Only the automated table is current. 130 meals were logged and then nothing for over two weeks.
Nothing in the system announces that, asks for anything, or is ever seen unless the user opens
Claude and remembers the tools exist.

#1's stated trigger — "a first concrete habit/reminder use case" — is this.

The success-signal half of #1 (a daily "wrote N nights" ping, guarding against the sync going
quiet) is explicitly **not** in scope. It stays in the issue as the other half.

## What the sleep data dictates

Onset and wake for the 34 measured nights since 2026-07-18, last 14 nights:

- **Onset 00:27 – 06:43, median ~03:38**
- **Wake 08:46 – 14:54, median ~11:06**

This rules out the obvious schedule. A 22:00 bedtime prompt fires four to five hours before sleep
and long before the delay it is meant to capture exists. A 09:00 morning follow-up fires before
waking on most days. Times are set from this distribution, not from convention.

The six-hour spread also means no single time lands well every night. That is accepted rather
than engineered around — see below.

## Decisions

### The nightly prompt is fixed at 01:00, and only asks for a log

Rejected: an adaptive time tracking the rolling median onset.

It is appealing because sleeping earlier is the reason the sleep tracking exists at all, and it
fails for three reasons in descending order of weight:

- **It ratifies the schedule it is meant to change.** A median-following target tells a 03:38
  sleeper that 03:38 is bedtime. The version that would drive change is a target walking earlier
  over time — which is a nightly obligation that will be missed most nights, and a nudge that is
  routinely failed is a nudge that gets muted. Muting it costs the logging too, which is the part
  that actually works.
- **The median is noisy at this sample size.** n=14 across a six-hour spread; one 06:43 night
  drags the target later for a fortnight.
- **Cron cannot fire at a computed time.** It would mean firing hourly and testing proximity to a
  target, which is more machinery and more ways to be silently wrong.

So the nightly message carries nothing normative. It asks whether sleep was attempted, when the
user got into bed, and what delayed it. Its job is capture.

### The bedtime mirror is weekly and descriptive

The want behind the adaptive idea — "a general idea of my bedtime, not something to follow every
day" — is retrospective information, not a nightly instruction. That makes it a recap.

It rides along in the Sunday 12:00 message that already carries the weight/vitals reminder, so it
adds no new ping and nothing new to mute: onset median, range, and how many nights fell before a
given hour. No target, no "should".

This is also where the honest metric eventually lands. Once `could_have_stopped_at` is being
filled in, the recap can show the **chosen delay** — the gap between when the delay could have
ended and when sleep began. That is #29's subject and is not built here.

### Silent when already logged

Every nudge queries D1 first and says nothing if the record exists. This is what separates a nudge
from spam, and it is non-negotiable for anything firing daily. It also means the nightly prompt
naturally stops once the diary is written, so filling it in early is rewarded with silence.

The bedtime prompt is the one nudge with nothing to check against — the diary for the night in
progress is exactly what it is asking for — so it checks whether that night already has a row and
stays quiet if so.

### Cron gating on Toronto wall-clock, not UTC

Cron triggers fire on UTC. `garmin-sync.yml` uses `0 14 * * *` and drifts between 10:00 EDT and
09:00 EST, which is harmless for a sync and not harmless for a 01:00 bedtime prompt that would
silently become midnight every winter.

So the cron fires **hourly** — `0 * * * *` — and each nudge decides for itself whether it is due,
gating on Toronto wall-clock through the `America/Toronto` conversion in `src/logical-date.ts`.
Never a hardcoded offset, the same rule the rest of the codebase follows.

Enumerating the UTC hours for both offsets, as this doc first proposed, would work and is worse:
it puts half the schedule in `wrangler.jsonc` and half in the handler, so a nudge whose time
changes needs both edited in step. Hourly keeps the schedule in one place. Twenty-four fires a day
cost nothing, since a fire with no due nudge returns before touching D1.

### The export gets wrapped

`OAuthProvider` exposes only `fetch()` — verified against its type surface, there is no
`scheduled()` on it. A Cron Trigger therefore cannot attach to the current default export.

```ts
const provider = new OAuthProvider({ /* unchanged */ });
export default {
  fetch: (request, env, ctx) => provider.fetch(request, env, ctx),
  scheduled: (event, env, ctx) => runDueNudges(env, ctx),
};
```

The OAuth configuration itself does not change. This is the only part of the work that touches the
auth entry point.

### Outbound only

A channel webhook, posting into one dedicated `#life-hub` channel. No bot, no application, no
public endpoint, no second identity system, no Ed25519 verification. The webhook URL is a Worker
secret.

Interactivity — buttons, modals, slash commands, logging from Discord — requires a registered
Discord application with an interactions endpoint, and is deferred to its own issue.

## The schedule

| Nudge | When (Toronto) | Silent when |
|---|---|---|
| Sleep diary prompt | daily 01:00 | the night in progress already has a diary row |
| Wake follow-up | daily 13:00 | that night's diary has `final_wake_at` and `out_of_bed_at` |
| Nutrition | daily 21:00 | a meal exists for the current logical date |
| Weekly: weight, vitals, sleep recap | Sunday 12:00 | never — the recap is the point |

Wake and nutrition times are set above the medians deliberately: 13:00 clears a ~11:06 median wake,
and 21:00 leaves hours before the 6am rollover to log the day's food.

## Sequencing

1. **Wrap the export** so `scheduled()` attaches, with `fetch` unchanged.
2. **A Discord client** — one function, POST JSON to the webhook URL. Failure logs and does not
   throw; a missed nudge must never take the Worker down.
3. **The due-nudge dispatcher** — Toronto wall-clock gating, and a table of nudges each declaring
   its schedule, its "already done" query, and its message.
4. **The four nudges**, each with its silence check.
5. **The weekly recap**, reading onset from `sleep` over the past seven nights.

## Risks

**Firing at the wrong hour.** The DST gating is the whole correctness story here, and it is the
same class of bug as #7. Tests drive the dispatcher with fixed instants either side of both DST
switches rather than trusting the cron expression.

**Double-firing.** Cron delivery is at-least-once. The wall-clock gate narrows a repeat to the same
hour, so a duplicate is possible in principle. Accepted for now: a repeated reminder is harmless,
and adding dedupe state before seeing it happen is speculative. Revisit if it does.

**Becoming noise.** The real failure mode, and the reason for the silence checks and for keeping
anything normative out of the daily messages. If the channel gets muted, the feature is worse than
nothing, because the logging goes with it.

**The webhook URL leaking.** It is a write capability to the channel, held as a Worker secret and
never in the repo.

## Verification

- Each nudge fires at its Toronto hour under both EDT and EST, driven by fixed instants.
- No nudge fires at any other hour.
- Each silence check suppresses the message when the record exists and allows it when it does not.
- The weekly recap reports onset median and range over the right seven nights, and reports
  honestly when there are too few nights to summarise.
- A failing webhook POST is logged and does not propagate.
- `fetch` behaviour is unchanged by the export wrapper — the existing suite covers the MCP surface.

## Deferred: logging from Discord

Sketched only, so the message format does not have to be rebuilt later.

Discord's HTTP interactions model fits a Worker well: Discord POSTs to an Interactions Endpoint
URL, so there is no Gateway connection and no always-on process, which is why this does not need
#4. It requires:

- A registered Discord application, and an endpoint verifying Ed25519 signatures on every request.
- A **fail-closed allowlist on Discord user ID**, matching how `ALLOWED_USERNAMES` gates the MCP
  tools. A public unauthenticated route into the same D1 is the security surface this whole
  feature adds, and it is why it is a separate piece of work rather than a follow-on commit.
- Slash commands and modal forms for the sleep diary only. Structured input needs no LLM in the
  Worker and no API key; nutrition stays in Claude, because macro estimation needs one.
- A response within 3 seconds, or a deferred response followed up within 15 minutes.

The nudge messages should be written so that adding a button later does not change their text.
