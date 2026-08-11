# Two data shapes, one storage mechanism (issue #31)

**Status:** proposal.

## Context

Planning #19 (sleep diary) surfaced three separate collisions with the adapter registry. They are
symptoms of one cause: Life Hub stores two structurally different kinds of data and has a
mechanism for only one.

Issue #31 states the problem, the shape table, and the evidence. This doc records the approaches
weighed and why one was chosen, so a later reader does not re-litigate it from the diff.

The decision was requested explicitly: unify if it can be done correctly, otherwise stay minimal.

## Approaches considered

### A. Unify storage — cardinality becomes an adapter property

Add `key: {kind: "ulid"} | {kind: "logical_date"}` to `Adapter`; `store.ts` branches on it.

**Rejected.** Three reasons, in descending order of weight:

- **It does not deliver the hard case.** `sleep` has two writers — the Python sync owns the
  Garmin columns, the melatonin tools own theirs — so its upsert must stay column-scoped at the
  SQL level. A generic load-merge-write clobbers whichever writer did not run last. Sleep stays
  special-cased regardless, so the abstraction is paid for and not collected.
- **It weakens the types that work today.** `Envelope` would need `id`, `stem` and `tags`
  optional, degrading four event types that currently rely on them being present.
- **Every operation branches on `key.kind`.** That is two mechanisms sharing a name, which is
  worse than two mechanisms with two names.

### B. Event-source the daily records

Store diary edits append-only; project a per-date view at read time.

**Rejected**, though it is the most intellectually appealing option. It models "accreted through
the day" exactly and would give audit history for free. But it fits neither writer we actually
have: Garmin's sync produces a nightly snapshot, not a stream of edits, and every range read
becomes a projection. Wrong cost for a single-user tracker.

### C. Two mechanisms, shared primitives

Keep the registry for events; extract a small date-keyed module from `sleep.ts`.

**Viable, and the fallback.** Unblocks #19 with no risk to working code. Leaves the field-spec
repetition untouched and leaves two vocabularies for describing a field.

### D. Unify the field spec, keep storage honest — **chosen**

The two shapes differ in **identity** and **write semantics**. They do not differ in **how a
field is described**: both need field → validation → TS type → column → row mapping → docs. That
is exactly the thing currently written 13–16 times per adapter.

So unify that seam and leave storage deliberately separate:

- **One field-spec primitive, with the Zod shape as the single source of truth.** Adapters
  already declare `logInput` as a `ZodRawShape`; the other restatements are derivable from it.
  `z.infer` yields the TS type, `Object.keys` the column list, and a generic mapper handles
  row↔object. This is less a new abstraction than declining to re-type what Zod already knows.
- **Events keep the registry**: ULID, INSERT, edit-by-id, child tables.
- **Daily records get the date-keyed module** from C.

**Why this counts as correct unification.** It unifies what is genuinely identical and separates
what is genuinely different. Option A fails the mirror test — it unifies things that differ, and
the branching is the evidence.

### E. Full unification of events and daily records

**Rejected.** A rewrite of working, tested code across every entry type to erase a distinction
that reflects a real difference in the data.

## Sequencing

**D, delivered as C → D**, so #19 is never blocked on the larger piece.

1. **Daily-record module.** Extract from `sleep.ts`: column spec, derived type, column-scoped
   upsert by date, range read, NULL-dropping. `sleep.ts` becomes a consumer. Unblocks #19 alone.
2. **Field-spec primitive**, introduced on the diary's fields, where there is no legacy to
   preserve and the payoff is immediate.
3. **Adopt in adapters one at a time**, each its own commit, against the test suite added in
   #15's follow-up work. Stop when the return stops justifying the churn — finishing all four is
   not a requirement of this issue.

Steps 2 and 3 are separately shippable; deferring them does not strand step 1.

Explicitly out of scope: making `Envelope` fields optional, changing event storage semantics, and
touching `store.ts`'s event insert/edit/delete paths.

## Risks

- **The two-writer rule is the one thing this refactor could plausibly break.** `sleep`'s upsert
  must remain SQL-level and column-scoped. `tests/sleep.test.ts` already pins it by parsing the
  UPDATE's assignment list and requiring every assigned column to be melatonin-owned; that test
  must keep passing untouched.
- **The two-shape split is an assumption**, checked against the current backlog only. #20
  describes itself as a timestamped event; #6 and #19 are per-day. A third shape invalidates the
  split and should reopen #31 rather than be absorbed silently.
- **`childFk` is hardcoded** and currently mis-assigns the FK column for any table outside the
  two known prefixes. It is a latent bug today, not only a blocker for new types.

## Verification

Step 1 is a refactor with existing coverage, so the bar is that nothing changes:

```bash
cd ~/code/personal/life-hub-mcp && npm run check
```

The suite must pass **untouched** — no edited expectations. `tests/sleep.test.ts` already covers
the read mapping, NULL-dropping, the clear tri-state, and the column scoping, so a behavioural
change during extraction shows up as a failure rather than a silent regression.

Beyond the suite, against real data once deployed: `get_sleep_summary` over a known range must
return byte-identical output to the current implementation, and a `log_melatonin` →
`get_sleep_summary` round-trip on a night with Garmin data must leave every Garmin column intact.
