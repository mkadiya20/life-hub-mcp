"""Garmin sync: sleep, then strength sessions, then the watch. The steps fail independently, and
the run exits non-zero if any did.

Sleep: pull (sleep + HRV) -> extract -> archive -> upsert. A night with no main sleep block
writes no row and is not archived. A failed archive is reported at the end, not fatal to the D1
write.

Strength: list recent activities -> for each strength session pull its sets and detail ->
archive -> extract -> upsert the session and its sets.

Watch: read the program and every session from D1 -> work out targets -> update the two
workouts Life Hub owns on Garmin -> record what was published.

  garmin-sync                       # last night, and the last 7 days of strength sessions
  garmin-sync --date 2026-07-25     # a specific night
  garmin-sync --backfill 3          # last night + 2 prior nights
  garmin-sync --dry-run             # print rows, no write
  garmin-sync --only watch          # recompute targets and update the watch workouts
  garmin-sync --only strength --strength-since 2026-07-01   # import strength history
  garmin-sync --from-archive --date 2026-07-25   # re-extract a night from R2, no Garmin call
  garmin-sync --from-archive --only strength --activity 24555510933
"""

from __future__ import annotations

import argparse
import json
import sys
import traceback
from collections.abc import Callable
from datetime import date, datetime, timedelta

import httpx

from .archive import (
    activity_key,
    archive_activity,
    archive_raw,
    load_archived,
    load_archived_activity,
    raw_key,
)
from .config import load_config
from .d1 import D1Client
from .extract import SleepRow, extract_sleep_row
from .garmin import (
    GarminMFARequired,
    fetch_activities,
    fetch_activity,
    fetch_exercise_sets,
    fetch_hrv,
    fetch_sleep,
    make_client,
)
from .logical_date import TORONTO
from .r2 import R2Client
from .strength import SessionRow, SetRow, extract_session, is_strength
from .watch import run_watch

STRENGTH_DAYS_DEFAULT = 7


def _dates_to_sync(
    target: str | None, backfill: int, now: datetime | None = None
) -> list[str]:
    """Nights to pull, newest first. Anchors on today so a morning run gets the night that just
    ended, and on Toronto's date rather than the runner's — runners are UTC, and a cron that
    fires late enough would otherwise shift the whole window a day.
    """
    anchor = (
        date.fromisoformat(target) if target else (now or datetime.now(TORONTO)).date()
    )
    return [(anchor - timedelta(days=i)).isoformat() for i in range(max(backfill, 1))]


def _summarize(row: SleepRow) -> str:
    # D1 only holds a row's latest state (backfill overwrites it), so this line is the only
    # record of whether the night was already settled at pull time.
    return (
        f"logical_date={row.logical_date} (garmin={row.garmin_calendar_date}) "
        f"total={row.total_sleep_s}s score={row.sleep_score} rhr={row.resting_hr} "
        f"hrv={row.avg_overnight_hrv} bedtime_off={row.bedtime_offset_min} "
        f"melatonin={row.melatonin_mg} confirmation={row.sleep_window_confirmation_type}"
    )


def _archive_note(r2: R2Client, raw: dict, logical_date: str, failures: list[str]) -> str:
    """Archive the raw payload and describe the outcome for the run log.

    A transport failure is recorded and reported at the end, never raised: D1 is the source of
    truth, and a night Garmin already returned must not be discarded because a blob store was
    briefly unreachable. Anything other than a transport error still propagates — a payload that
    cannot be serialized is a defect, not a hiccup.
    """
    try:
        return f"(archived {archive_raw(r2, raw, logical_date)})"
    except httpx.HTTPError as exc:
        failures.append(logical_date)
        return f"(ARCHIVE FAILED: {exc})"


def _emit(row: SleepRow, cdate: str, d1: D1Client | None, extra: str) -> None:
    if row.garmin_calendar_date != row.logical_date:
        print(
            f"[{cdate}] note: derived logical_date {row.logical_date} != "
            f"garmin calendarDate {row.garmin_calendar_date} (wake-date attribution)."
        )
    if d1 is None:
        print(f"[{cdate}] DRY-RUN {extra}")
        print(json.dumps(row.as_dict(), indent=2, default=str))
    else:
        d1.upsert_sleep(row)
        print(f"[{cdate}] upserted -> {_summarize(row)} {extra}")


def _run_sleep(
    client, r2: R2Client, d1: D1Client | None, target: str | None, backfill: int, from_archive: bool
) -> bool:
    """Sync the requested nights. False if a night's raw archive failed."""
    written = 0
    skipped = 0
    archive_failures: list[str] = []
    for cdate in _dates_to_sync(target, backfill):
        if from_archive:
            # Archives are keyed by logical_date, so cdate is read as one here; live mode below
            # sends it to Garmin as a calendarDate instead.
            raw = load_archived(r2, cdate)
            if raw is None:
                print(f"[{cdate}] no archive at {raw_key(cdate)} — skipping.")
                skipped += 1
                continue
            row = extract_sleep_row(raw, hrv=None)
        else:
            raw = fetch_sleep(client, cdate)
            row = extract_sleep_row(raw, hrv=fetch_hrv(client, cdate))

        if row is None:
            print(f"[{cdate}] no main sleep block — skipping (no row written).")
            skipped += 1
            continue

        if from_archive:
            extra = "(from archive)"
        else:
            extra = _archive_note(r2, raw, row.logical_date, archive_failures)

        _emit(row, cdate, d1, extra)
        written += 1

    verb = "would write" if d1 is None else "wrote"
    print(f"\nSleep: {verb} {written} row(s), skipped {skipped} night(s).")

    if archive_failures:
        print(
            f"ERROR: raw archive failed for {len(archive_failures)} night(s): "
            f"{', '.join(archive_failures)}. The D1 rows were written. Re-run those dates "
            f"while Garmin still serves them — the intraday arrays are not re-obtainable "
            f"once they age out of Garmin's history window.",
            file=sys.stderr,
        )
        return False
    return True


def _strength_window(
    since: str | None, days: int, now: datetime | None = None
) -> tuple[str, str]:
    """Dates to list activities over, inclusive, anchored on Toronto's today like sleep is."""
    today = (now or datetime.now(TORONTO)).date()
    start = date.fromisoformat(since) if since else today - timedelta(days=max(days, 1) - 1)
    return start.isoformat(), today.isoformat()


def _emit_strength(
    session: SessionRow, sets: list[SetRow], d1: D1Client | None, extra: str
) -> None:
    tag = f"[{session.activity_id}]"
    if d1 is None:
        print(f"{tag} DRY-RUN {extra}")
        print(json.dumps({**session.as_dict(), "sets": [s.as_dict() for s in sets]}, indent=2))
    else:
        d1.upsert_strength(session, sets)
        print(
            f"{tag} upserted -> logical_date={session.logical_date} sets={len(sets)} "
            f"workout={session.garmin_workout_id} feel={session.feel} effort={session.effort} "
            f"{extra}"
        )


def _sync_session(
    payload: dict, r2: R2Client, d1: D1Client | None, archive_failures: list[str] | None
) -> None:
    """Archive one session's payloads, then write it. `archive_failures` is None when the
    payload came from the archive and there is nothing to store back."""
    activity_id = int(payload["activity"]["activityId"])
    if archive_failures is None:
        extra = "(from archive)"
    else:
        try:
            extra = f"(archived {archive_activity(r2, payload, activity_id)})"
        except httpx.HTTPError as exc:
            archive_failures.append(str(activity_id))
            extra = f"(ARCHIVE FAILED: {exc})"
    session, sets = extract_session(payload["activity"], payload["sets"], payload["detail"])
    _emit_strength(session, sets, d1, extra)


def _run_strength(
    client,
    r2: R2Client,
    d1: D1Client | None,
    since: str | None,
    days: int,
    from_archive: bool,
    activity_id: int | None,
) -> bool:
    """Sync strength sessions in the window. False if any session or archive failed."""
    if from_archive:
        if activity_id is None:
            print("\nStrength: --from-archive needs --activity; skipping.")
            return True
        payload = load_archived_activity(r2, activity_id)
        if payload is None:
            print(f"[{activity_id}] no archive at {activity_key(activity_id)} — skipping.")
            return True
        _sync_session(payload, r2, d1, None)
        return True

    start, end = _strength_window(since, days)
    activities = [a for a in fetch_activities(client, start, end) if is_strength(a)]

    failed: list[str] = []
    archive_failures: list[str] = []
    # Oldest first, so an import that dies partway has filled history in order.
    for activity in sorted(activities, key=lambda a: a["startTimeGMT"]):
        activity_id = int(activity["activityId"])
        try:
            payload = {
                "activity": activity,
                "sets": fetch_exercise_sets(client, activity_id),
                "detail": fetch_activity(client, activity_id),
            }
            _sync_session(payload, r2, d1, archive_failures)
        except Exception:  # noqa: BLE001 — one bad session must not cost the rest
            traceback.print_exc()
            failed.append(str(activity_id))

    verb = "would write" if d1 is None else "wrote"
    done = len(activities) - len(failed)
    print(f"\nStrength: {verb} {done} session(s) from {start} to {end}.")

    if failed:
        print(f"ERROR: strength sync failed for: {', '.join(failed)}.", file=sys.stderr)
    if archive_failures:
        print(
            f"ERROR: raw archive failed for strength session(s): {', '.join(archive_failures)}. "
            f"The D1 rows were written.",
            file=sys.stderr,
        )
    return not failed and not archive_failures


def _step(name: str, step: Callable[[], bool]) -> bool:
    """Run one step, turning an exception into a reported failure so the next still runs."""
    try:
        return step()
    except Exception:  # noqa: BLE001 — the boundary between steps
        traceback.print_exc()
        print(f"ERROR: the {name} step failed; see the traceback above.", file=sys.stderr)
        return False


def run(
    target: str | None,
    backfill: int,
    dry_run: bool,
    from_archive: bool,
    only: str | None = None,
    strength_days: int = STRENGTH_DAYS_DEFAULT,
    strength_since: str | None = None,
    activity_id: int | None = None,
) -> int:
    cfg = load_config(require_d1=not dry_run)
    r2 = R2Client(cfg.r2)
    try:
        client = None if from_archive else make_client(cfg.garmin, cfg.r2)
    except GarminMFARequired as exc:
        # Print alone, no traceback — this is what a CI failure notification shows.
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    d1 = None if dry_run else D1Client(cfg.d1)
    # The watch step reads its inputs from D1 even on a dry run.
    reader = D1Client(cfg.d1) if cfg.d1.api_token else None

    ok = True
    if only in (None, "sleep"):
        ok &= _step("sleep", lambda: _run_sleep(client, r2, d1, target, backfill, from_archive))
    if only in (None, "strength"):
        ok &= _step(
            "strength",
            lambda: _run_strength(
                client, r2, d1, strength_since, strength_days, from_archive, activity_id
            ),
        )
    if only in (None, "watch") and not (from_archive and only is None):
        ok &= _step("watch", lambda: run_watch(client, reader, dry_run=dry_run))
    return 0 if ok else 1


def main() -> None:
    parser = argparse.ArgumentParser(prog="garmin-sync", description=__doc__)
    parser.add_argument(
        "--date",
        help="night to sync (YYYY-MM-DD); default: last night. Live mode takes a Garmin "
        "calendarDate; --from-archive takes a logical (wake) date, which is how archives "
        "are keyed",
    )
    parser.add_argument(
        "--backfill",
        type=int,
        default=1,
        metavar="N",
        help="also re-sync the N-1 nights before the target (upsert-safe); default 1",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="extract and print rows without writing to D1",
    )
    parser.add_argument(
        "--from-archive",
        action="store_true",
        help="re-extract from the R2 raw archive instead of calling Garmin (backfill new "
        "columns for already-captured nights; HRV columns stay NULL). Archives are keyed by "
        "logical (wake) date, so --date is read as one. For strength, names one session with "
        "--activity",
    )
    parser.add_argument(
        "--only",
        choices=("sleep", "strength", "watch"),
        help="run one step instead of all three",
    )
    parser.add_argument(
        "--strength-days",
        type=int,
        default=STRENGTH_DAYS_DEFAULT,
        metavar="N",
        help="re-sync strength sessions from the last N days (upsert-safe), so a set edited "
        f"in Garmin Connect is corrected; default {STRENGTH_DAYS_DEFAULT}",
    )
    parser.add_argument(
        "--strength-since",
        metavar="DATE",
        help="sync strength sessions from this date (YYYY-MM-DD) to today; overrides "
        "--strength-days. For importing history",
    )
    parser.add_argument(
        "--activity",
        type=int,
        metavar="ID",
        help="with --from-archive: the Garmin activityId of the strength session to re-extract",
    )
    args = parser.parse_args()
    if args.activity is not None and not args.from_archive:
        parser.error("--activity only applies with --from-archive")
    raise SystemExit(
        run(
            args.date,
            args.backfill,
            args.dry_run,
            args.from_archive,
            args.only,
            args.strength_days,
            args.strength_since,
            args.activity,
        )
    )


if __name__ == "__main__":
    main()
