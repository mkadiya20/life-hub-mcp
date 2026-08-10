"""Sleep sync: pull (sleep + HRV) -> extract -> archive -> upsert. A night with no main sleep
block writes no row and is not archived. A failed archive is reported at the end, not fatal to
the D1 write.

  garmin-sync                       # sync last night
  garmin-sync --date 2026-07-25     # a specific night
  garmin-sync --backfill 3          # last night + 2 prior nights
  garmin-sync --dry-run             # print rows, no write
  garmin-sync --from-archive --date 2026-07-25   # re-extract from the R2 archive, no Garmin call
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import date, datetime, timedelta

import httpx

from .archive import archive_raw, load_archived, raw_key
from .config import load_config
from .d1 import D1Client
from .extract import SleepRow, extract_sleep_row
from .garmin import GarminMFARequired, fetch_hrv, fetch_sleep, make_client
from .logical_date import TORONTO
from .r2 import R2Client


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


def run(
    target: str | None, backfill: int, dry_run: bool, from_archive: bool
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

    verb = "would write" if dry_run else "wrote"
    print(f"\nDone: {verb} {written} row(s), skipped {skipped} night(s).")

    if archive_failures:
        print(
            f"ERROR: raw archive failed for {len(archive_failures)} night(s): "
            f"{', '.join(archive_failures)}. The D1 rows were written. Re-run those dates "
            f"while Garmin still serves them — the intraday arrays are not re-obtainable "
            f"once they age out of Garmin's history window.",
            file=sys.stderr,
        )
        return 1
    return 0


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
        "logical (wake) date, so --date is read as one",
    )
    args = parser.parse_args()
    raise SystemExit(run(args.date, args.backfill, args.dry_run, args.from_archive))


if __name__ == "__main__":
    main()
