"""Which nights a run pulls. The anchor is Toronto's date, not the runner's — GitHub runners
are UTC, and a scheduled cron that fires late would otherwise shift the whole window a day.
"""

from datetime import datetime
from zoneinfo import ZoneInfo

from garmin_sync.sync import _dates_to_sync

TOR = ZoneInfo("America/Toronto")
UTC = ZoneInfo("UTC")


def test_anchors_on_today_so_last_night_is_included():
    # A 10am run must pull the night that ended that morning, not stop at the one before.
    now = datetime(2026, 7, 28, 10, 0, tzinfo=TOR)
    assert _dates_to_sync(None, 3, now=now) == ["2026-07-28", "2026-07-27", "2026-07-26"]


def test_backfill_of_one_is_just_last_night():
    now = datetime(2026, 7, 28, 10, 0, tzinfo=TOR)
    assert _dates_to_sync(None, 1, now=now) == ["2026-07-28"]


def test_late_evening_run_uses_toronto_date_not_utc():
    # 23:30 EDT on 07-28 is already 03:30 UTC on 07-29. The window must stay on 07-28.
    now = datetime(2026, 7, 28, 23, 30, tzinfo=TOR)
    assert now.astimezone(UTC).date().isoformat() == "2026-07-29"
    assert _dates_to_sync(None, 2, now=now) == ["2026-07-28", "2026-07-27"]


def test_explicit_date_wins_over_the_anchor():
    now = datetime(2026, 7, 28, 10, 0, tzinfo=TOR)
    assert _dates_to_sync("2026-07-21", 2, now=now) == ["2026-07-21", "2026-07-20"]


def test_backfill_below_one_still_pulls_one_night():
    now = datetime(2026, 7, 28, 10, 0, tzinfo=TOR)
    assert _dates_to_sync(None, 0, now=now) == ["2026-07-28"]


def test_window_walks_back_across_a_month_boundary():
    now = datetime(2026, 8, 1, 10, 0, tzinfo=TOR)
    assert _dates_to_sync(None, 3, now=now) == ["2026-08-01", "2026-07-31", "2026-07-30"]
