"""Date helpers for sleep. All derive from the GMT epoch, never the `*Local` fields (those
bake the offset in and would double-apply it through a tz conversion)."""

from __future__ import annotations

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

TORONTO = ZoneInfo("America/Toronto")


def _epoch_ms_to_toronto(ts_ms: int) -> datetime:
    return datetime.fromtimestamp(ts_ms / 1000, tz=ZoneInfo("UTC")).astimezone(TORONTO)


def wake_logical_date(sleep_end_timestamp_gmt_ms: int) -> str:
    """Wake-date logical_date: the Toronto calendar date the main block ended on."""
    return _epoch_ms_to_toronto(sleep_end_timestamp_gmt_ms).date().isoformat()


def epoch_ms_to_iso_utc(ts_ms: int | None) -> str | None:
    if ts_ms is None:
        return None
    return datetime.fromtimestamp(ts_ms / 1000, tz=ZoneInfo("UTC")).isoformat()


def epoch_ms_to_iso_local(ts_ms: int | None) -> str | None:
    if ts_ms is None:
        return None
    return _epoch_ms_to_toronto(ts_ms).isoformat()


def bedtime_offset_min(
    sleep_start_gmt_ms: int | None, logical_date: str | None
) -> float | None:
    """Minutes of sleep onset from 18:00 Toronto on the eve of logical_date (no midnight wrap).

    Measured on the WALL CLOCK: both sides are made naive before subtracting, so a DST
    transition never enters the arithmetic. A fixed 11:50pm routine reads 350 every night of
    the year, including the two transition nights — which is what makes a rolling standard
    deviation of this column measure behaviour rather than the calendar.

    The cost is that fall-back night maps 01:30 EDT and 01:30 EST, two distinct instants, to
    the same 450. Correct for "what time did you go to bed", and nothing is lost: sleep_start_gmt
    keeps the true instant, so absolute-time circadian phase stays derivable from it.
    """
    if sleep_start_gmt_ms is None or logical_date is None:
        return None
    onset = _epoch_ms_to_toronto(sleep_start_gmt_ms).replace(tzinfo=None)
    ld = datetime.fromisoformat(logical_date).date()
    anchor = datetime(ld.year, ld.month, ld.day, 18, 0) - timedelta(days=1)
    return (onset - anchor).total_seconds() / 60
