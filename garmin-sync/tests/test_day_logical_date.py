"""The 6am-Toronto day, as strength sessions use it.

The cases match `tests/logical-date.test.ts`, so the sync and the Worker file an instant under
the same date. Toronto wall-clock times carry the offset in effect on that date: -04:00 EDT,
-05:00 EST. DST in 2026 runs 03-08 to 11-01.
"""

from datetime import datetime

from garmin_sync.logical_date import day_logical_date, parse_garmin_gmt


def _at(iso: str) -> datetime:
    return datetime.fromisoformat(iso)


def test_an_evening_session_is_filed_on_that_calendar_date():
    assert day_logical_date(_at("2026-07-27T22:30:00-04:00")) == "2026-07-27"


def test_a_post_midnight_session_is_filed_on_the_previous_date():
    assert day_logical_date(_at("2026-07-28T00:30:00-04:00")) == "2026-07-27"


def test_the_day_rolls_over_at_6am_not_midnight():
    assert day_logical_date(_at("2026-07-28T05:59:59-04:00")) == "2026-07-27"
    assert day_logical_date(_at("2026-07-28T06:00:00-04:00")) == "2026-07-28"


def test_winter_uses_the_winter_offset():
    assert day_logical_date(_at("2026-01-15T07:00:00-05:00")) == "2026-01-15"


def test_the_spring_forward_morning_keeps_its_6am_boundary():
    # 2026-03-08: clocks jump 02:00 -> 03:00, so 05:30 EDT is 09:30 UTC, not 10:30.
    assert day_logical_date(_at("2026-03-08T05:30:00-04:00")) == "2026-03-07"
    assert day_logical_date(_at("2026-03-08T06:00:00-04:00")) == "2026-03-08"


def test_the_fall_back_morning_keeps_its_6am_boundary():
    # 2026-11-01: clocks fall 02:00 -> 01:00, so 05:30 EST is 10:30 UTC.
    assert day_logical_date(_at("2026-11-01T05:30:00-05:00")) == "2026-10-31"
    assert day_logical_date(_at("2026-11-01T06:00:00-05:00")) == "2026-11-01"


def test_a_session_recorded_in_india_is_filed_on_torontos_date():
    # 02:00 IST on 10-02 is 16:30 the previous evening in Toronto.
    assert day_logical_date(_at("2026-10-02T02:00:00+05:30")) == "2026-10-01"


def test_a_gmt_start_after_midnight_belongs_to_the_previous_toronto_day():
    # Garmin's startTimeGMT for an 8:31pm Toronto session.
    assert day_logical_date(parse_garmin_gmt("2026-07-23 00:31:41")) == "2026-07-22"


def test_garmin_gmt_timestamps_parse_in_every_form_it_sends():
    assert parse_garmin_gmt("2026-09-30 14:32:03").isoformat() == "2026-09-30T14:32:03+00:00"
    assert parse_garmin_gmt("2026-09-30T14:32:03.0").isoformat() == "2026-09-30T14:32:03+00:00"
    assert (
        parse_garmin_gmt("2026-10-10T17:50:57.554").isoformat()
        == "2026-10-10T17:50:57.554000+00:00"
    )
