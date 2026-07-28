"""Archive key space: objects are keyed by the DERIVED logical (wake) date, never by Garmin's
calendarDate. The two normally coincide, so a mismatch would stay invisible until the one night
it mattered — pin it on a night where they differ.
"""

from datetime import datetime
from zoneinfo import ZoneInfo

from garmin_sync.archive import archive_raw, load_archived, raw_key
from garmin_sync.extract import extract_sleep_row

TOR = ZoneInfo("America/Toronto")


class FakeR2:
    """Enough of R2Client for the archive round trip."""

    def __init__(self):
        self.objects: dict[str, bytes] = {}

    def put(self, key: str, body: bytes, content_type: str | None = None) -> None:
        self.objects[key] = body

    def get(self, key: str) -> bytes | None:
        return self.objects.get(key)


def _ms(dt: datetime) -> int:
    return int(dt.timestamp() * 1000)


def _payload_with_diverging_dates() -> dict:
    """Constructed divergence: calendarDate says 2026-07-20, the block ends the morning of
    07-21. Real payloads have agreed so far; this is the case that would break the round trip.
    """
    return {
        "dailySleepDTO": {
            "calendarDate": "2026-07-20",
            "sleepStartTimestampGMT": _ms(datetime(2026, 7, 20, 23, 13, tzinfo=TOR)),
            "sleepEndTimestampGMT": _ms(datetime(2026, 7, 21, 9, 12, tzinfo=TOR)),
            "sleepTimeSeconds": 32000,
        }
    }


def test_fixture_actually_diverges():
    row = extract_sleep_row(_payload_with_diverging_dates())
    assert row.garmin_calendar_date == "2026-07-20"
    assert row.logical_date == "2026-07-21"


def test_archive_round_trips_on_the_logical_date():
    r2 = FakeR2()
    raw = _payload_with_diverging_dates()
    row = extract_sleep_row(raw)

    key = archive_raw(r2, raw, row.logical_date)

    assert key == raw_key("2026-07-21")
    assert load_archived(r2, row.logical_date) == raw


def test_the_garmin_calendar_date_is_not_a_key():
    r2 = FakeR2()
    raw = _payload_with_diverging_dates()
    row = extract_sleep_row(raw)
    archive_raw(r2, raw, row.logical_date)

    # --from-archive --date therefore takes a logical date, not a calendarDate.
    assert load_archived(r2, row.garmin_calendar_date) is None


def test_missing_night_loads_as_none():
    assert load_archived(FakeR2(), "2026-07-21") is None
