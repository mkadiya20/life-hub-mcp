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

    A clock position, not elapsed time: both sides are naive so a DST transition never enters
    the arithmetic and a fixed bedtime reads the same all year. Fall-back night therefore maps
    01:30 EDT and 01:30 EST to the same 450; sleep_start_gmt keeps the true instant.
    """
    if sleep_start_gmt_ms is None or logical_date is None:
        return None
    onset = _epoch_ms_to_toronto(sleep_start_gmt_ms).replace(tzinfo=None)
    ld = datetime.fromisoformat(logical_date).date()
    anchor = datetime(ld.year, ld.month, ld.day, 18, 0) - timedelta(days=1)
    return (onset - anchor).total_seconds() / 60
