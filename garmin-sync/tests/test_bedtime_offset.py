"""bedtime_offset_min — minutes of sleep onset from 18:00 the evening before logical_date.

The doc's stated anchor ("18:00 of the timestamp's day") is wrong for early-morning onsets;
the correct anchor is 18:00 on logical_date - 1. These fixtures pin both the doc's intended
values and the pathological 2:28am case that exposed the bug.
"""

from datetime import datetime
from zoneinfo import ZoneInfo

from garmin_sync.logical_date import bedtime_offset_min

TOR = ZoneInfo("America/Toronto")


def _ms(dt: datetime) -> int:
    return int(dt.timestamp() * 1000)


def test_real_sample_early_morning_onset():
    # Real 2026-07-25 night: onset 02:28 EDT, logical_date 2026-07-25. Anchor = 6pm on 07-24.
    onset = _ms(datetime(2026, 7, 25, 2, 28, 9, tzinfo=TOR))
    assert round(bedtime_offset_min(onset, "2026-07-25")) == 508


def test_1150pm_onset_matches_doc():
    # Bed 11:50pm on 07-24 for logical_date 07-25 -> 350 min after 6pm.
    onset = _ms(datetime(2026, 7, 24, 23, 50, tzinfo=TOR))
    assert round(bedtime_offset_min(onset, "2026-07-25")) == 350


def test_1210am_onset_matches_doc():
    # Bed 12:10am on 07-25 for logical_date 07-25 -> 370 min (honest 20-min gap vs 11:50pm).
    onset = _ms(datetime(2026, 7, 25, 0, 10, tzinfo=TOR))
    assert round(bedtime_offset_min(onset, "2026-07-25")) == 370


def test_no_midnight_wrap_between_1150_and_1210():
    # The whole point of the 6pm anchor: 12:10am reads as LATER than 11:50pm, not 23h earlier.
    earlier = bedtime_offset_min(_ms(datetime(2026, 7, 24, 23, 50, tzinfo=TOR)), "2026-07-25")
    later = bedtime_offset_min(_ms(datetime(2026, 7, 25, 0, 10, tzinfo=TOR)), "2026-07-25")
    assert later > earlier
    assert round(later - earlier) == 20


def test_absent_inputs_return_none():
    assert bedtime_offset_min(None, "2026-07-25") is None
    assert bedtime_offset_min(123, None) is None
