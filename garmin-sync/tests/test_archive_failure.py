"""A failed raw archive must not cost the D1 row, or the nights queued behind it.

R2 is a convenience copy; D1 is the source of truth. The failure mode being pinned here is a
transport error propagating out of the per-night loop, which discards a night Garmin already
returned and abandons every older night still to be processed.
"""

import httpx
import pytest

from garmin_sync.sync import _archive_note


class FakeR2:
    def __init__(self, error: Exception | None = None):
        self.error = error
        self.objects: dict[str, bytes] = {}

    def put(self, key: str, body: bytes, content_type: str | None = None) -> None:
        if self.error is not None:
            raise self.error
        self.objects[key] = body


def _status_error(code: int) -> httpx.HTTPStatusError:
    request = httpx.Request("PUT", "https://api.cloudflare.com/client/v4/accounts/x/r2")
    return httpx.HTTPStatusError(
        f"Server error '{code}'", request=request, response=httpx.Response(code, request=request)
    )


def test_successful_archive_reports_the_key_and_records_no_failure():
    failures: list[str] = []
    note = _archive_note(FakeR2(), {"a": 1}, "2026-07-21", failures)

    assert note == "(archived garmin-sync/raw/2026-07-21.json.gz)"
    assert failures == []


def test_a_523_is_recorded_rather_than_raised():
    """523 is Cloudflare 'origin unreachable' — the error that aborted the 2026-08-05 run."""
    failures: list[str] = []
    note = _archive_note(FakeR2(_status_error(523)), {"a": 1}, "2026-08-03", failures)

    assert "ARCHIVE FAILED" in note
    assert failures == ["2026-08-03"]


def test_a_network_error_is_recorded_rather_than_raised():
    failures: list[str] = []
    note = _archive_note(FakeR2(httpx.ConnectError("no route")), {"a": 1}, "2026-08-03", failures)

    assert "ARCHIVE FAILED" in note
    assert failures == ["2026-08-03"]


def test_every_failed_night_is_recorded_so_the_summary_can_name_them():
    failures: list[str] = []
    r2 = FakeR2(_status_error(500))
    for night in ("2026-08-05", "2026-08-04", "2026-08-03"):
        _archive_note(r2, {"a": 1}, night, failures)

    assert failures == ["2026-08-05", "2026-08-04", "2026-08-03"]


def test_a_non_transport_error_still_propagates():
    """Only transport failures are survivable; an unserializable payload is a defect."""
    failures: list[str] = []
    with pytest.raises(TypeError):
        _archive_note(FakeR2(), {"bad": object()}, "2026-07-21", failures)

    assert failures == []
