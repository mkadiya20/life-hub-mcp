"""Wake-date attribution — the correctness core of the sync.

These fixtures were computed from real America/Toronto wall-clock wake times, converted to the
epoch-ms UTC instant Garmin stores in `sleepEndTimestampGMT`.
"""

from garmin_sync.logical_date import wake_logical_date


def test_early_morning_wake_stays_on_wake_date():
    # 5:30am EDT wake on 2026-07-25 — the boundary case the doc calls out.
    assert wake_logical_date(1784971800000) == "2026-07-25"


def test_normal_morning_wake():
    # 6:45am EDT wake on 2026-07-25.
    assert wake_logical_date(1784976300000) == "2026-07-25"


def test_winter_wake_uses_dst_aware_offset():
    # 7:00am EST wake on 2026-01-15 (offset -5, not -4) — proves zoneinfo, not a fixed offset.
    assert wake_logical_date(1768478400000) == "2026-01-15"


def test_post_midnight_wake_is_NOT_shifted_by_6am_rule():
    # 12:30am EDT wake on 2026-07-26. The nutrition 6am rule would file this under 07-25;
    # wake-date attribution must keep it on 2026-07-26.
    assert wake_logical_date(1785040200000) == "2026-07-26"
