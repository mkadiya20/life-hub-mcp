"""Wake-date attribution — the correctness core of the sync.

These fixtures were computed from real America/Toronto wall-clock wake times, converted to the
epoch-ms UTC instant Garmin stores in `sleepEndTimestampGMT`.
"""

from datetime import datetime
from zoneinfo import ZoneInfo

from garmin_sync.logical_date import wake_logical_date

TOR = ZoneInfo("America/Toronto")


def _ms(dt: datetime) -> int:
    return int(dt.timestamp() * 1000)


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


def test_block_spanning_midnight_is_filed_on_the_wake_date():
    # Real 2026-07-21 night: asleep 23:13 on 07-20, awake 09:12 on 07-21, so the block spans
    # midnight and the two ends fall on different dates. Attribution follows the END — filing
    # it under the sleep-start date would be 2026-07-20. Garmin's own calendarDate agrees.
    asleep = _ms(datetime(2026, 7, 20, 23, 13, tzinfo=TOR))
    awake = _ms(datetime(2026, 7, 21, 9, 12, tzinfo=TOR))

    assert wake_logical_date(awake) == "2026-07-21"
    assert wake_logical_date(asleep) == "2026-07-20"  # what a start-based rule would produce
