"""Sleep and strength are two steps of one run, and neither may cost the other.

Sleep's intraday arrays age out of Garmin's history window, so a strength bug that aborted the
run before sleep was written would lose data that cannot be fetched again.
"""

from types import SimpleNamespace

import httpx
import pytest

from garmin_sync import sync
from garmin_sync.sync import _run_strength, _strength_window, run


@pytest.fixture
def calls(monkeypatch):
    """Stub everything `run` touches outside the steps; record which steps ran."""
    ran: list[str] = []
    config = SimpleNamespace(garmin=0, r2=0, d1=SimpleNamespace(api_token="t"))
    monkeypatch.setattr(sync, "load_config", lambda **_: config)
    monkeypatch.setattr(sync, "R2Client", lambda cfg: object())
    monkeypatch.setattr(sync, "D1Client", lambda cfg: object())
    monkeypatch.setattr(sync, "make_client", lambda garmin, r2: object())
    monkeypatch.setattr(sync, "_run_sleep", lambda *a: ran.append("sleep") or True)
    monkeypatch.setattr(sync, "_run_strength", lambda *a: ran.append("strength") or True)
    monkeypatch.setattr(sync, "run_watch", lambda *a, **k: ran.append("watch") or True)
    return ran


def _boom(*_):
    raise RuntimeError("boom")


def test_every_step_runs_and_a_clean_run_exits_zero(calls):
    assert run(None, 1, False, False) == 0
    assert calls == ["sleep", "strength", "watch"]


def test_a_sleep_failure_still_lets_strength_run(calls, monkeypatch):
    monkeypatch.setattr(sync, "_run_sleep", _boom)

    assert run(None, 1, False, False) == 1
    assert calls == ["strength", "watch"]


def test_a_strength_failure_still_leaves_sleep_done(calls, monkeypatch):
    monkeypatch.setattr(sync, "_run_strength", _boom)

    assert run(None, 1, False, False) == 1
    assert calls == ["sleep", "watch"]


def test_a_watch_failure_leaves_sleep_and_strength_done(calls, monkeypatch):
    monkeypatch.setattr(sync, "run_watch", _boom)

    assert run(None, 1, False, False) == 1
    assert calls == ["sleep", "strength"]


def test_a_re_extract_from_the_archive_does_not_touch_the_watch(calls):
    assert run(None, 1, False, True) == 0
    assert calls == ["sleep", "strength"]


def test_a_step_reporting_failure_fails_the_run_without_raising(calls, monkeypatch):
    monkeypatch.setattr(sync, "_run_strength", lambda *a: False)

    assert run(None, 1, False, False) == 1
    assert calls == ["sleep", "watch"]


@pytest.mark.parametrize("only", ["sleep", "strength", "watch"])
def test_only_runs_one_step(calls, only):
    assert run(None, 1, False, False, only=only) == 0
    assert calls == [only]


def test_the_strength_window_is_inclusive_and_anchored_on_today():
    now = sync.datetime(2026, 10, 10, 12, 0, tzinfo=sync.TORONTO)

    assert _strength_window(None, 7, now) == ("2026-10-04", "2026-10-10")
    assert _strength_window(None, 1, now) == ("2026-10-10", "2026-10-10")
    assert _strength_window("2026-07-01", 7, now) == ("2026-07-01", "2026-10-10")


# --- the strength step itself -------------------------------------------------------------


def _activity(activity_id: int, start: str, type_key: str = "strength_training") -> dict:
    return {
        "activityId": activity_id,
        "activityType": {"typeKey": type_key},
        "startTimeGMT": start,
        "startTimeLocal": start,
    }


class FakeR2:
    def __init__(self, error: Exception | None = None):
        self.error = error
        self.objects: dict[str, bytes] = {}

    def put(self, key: str, body: bytes, content_type: str | None = None) -> None:
        if self.error is not None:
            raise self.error
        self.objects[key] = body

    def get(self, key: str) -> bytes | None:
        return self.objects.get(key)


class FakeD1:
    def __init__(self):
        self.written: list[tuple[int, int]] = []

    def upsert_strength(self, session, sets) -> None:
        self.written.append((session.activity_id, len(sets)))


@pytest.fixture
def garmin(monkeypatch):
    """Three activities in the window: two strength, one not. Sets fetches can be made to fail."""
    failing: set[int] = set()

    def sets(_client, activity_id):
        if activity_id in failing:
            raise RuntimeError("garmin 500")
        return {
            "exerciseSets": [
                {"setType": "ACTIVE", "startTime": "2026-10-09T14:00:00.0", "repetitionCount": 10}
            ]
        }

    monkeypatch.setattr(
        sync,
        "fetch_activities",
        lambda *_: [
            _activity(20, "2026-10-09 14:00:00"),
            _activity(30, "2026-10-09 18:00:00", "pickleball"),
            _activity(10, "2026-10-08 14:00:00"),
        ],
    )
    monkeypatch.setattr(sync, "fetch_exercise_sets", sets)
    monkeypatch.setattr(sync, "fetch_activity", lambda *_: {"summaryDTO": {}})
    return failing


def test_only_strength_sessions_are_written_oldest_first(garmin):
    r2, d1 = FakeR2(), FakeD1()

    assert _run_strength(None, r2, d1, None, 7, False, None) is True
    assert d1.written == [(10, 1), (20, 1)]
    assert sorted(r2.objects) == [
        "garmin-sync/raw-activities/10.json.gz",
        "garmin-sync/raw-activities/20.json.gz",
    ]


def test_one_failing_session_does_not_cost_the_others(garmin):
    garmin.add(10)
    d1 = FakeD1()

    assert _run_strength(None, FakeR2(), d1, None, 7, False, None) is False
    assert d1.written == [(20, 1)]


def test_a_failed_archive_still_writes_the_session_and_fails_the_step(garmin):
    request = httpx.Request("PUT", "https://api.cloudflare.com/client/v4/accounts/x/r2")
    error = httpx.HTTPStatusError(
        "Server error '523'", request=request, response=httpx.Response(523, request=request)
    )
    d1 = FakeD1()

    assert _run_strength(None, FakeR2(error), d1, None, 7, False, None) is False
    assert d1.written == [(10, 1), (20, 1)]


def test_a_dry_run_writes_nothing_to_d1(garmin, capsys):
    assert _run_strength(None, FakeR2(), None, None, 7, False, None) is True
    assert "DRY-RUN" in capsys.readouterr().out


def test_a_session_re_extracts_from_its_archive_without_calling_garmin(garmin, monkeypatch):
    r2, d1 = FakeR2(), FakeD1()
    _run_strength(None, r2, None, None, 7, False, None)
    monkeypatch.setattr(sync, "fetch_activities", _boom)
    monkeypatch.setattr(sync, "fetch_exercise_sets", _boom)

    assert _run_strength(None, r2, d1, None, 7, True, 20) is True
    assert d1.written == [(20, 1)]


def test_from_archive_without_an_activity_skips_the_step(garmin):
    d1 = FakeD1()

    assert _run_strength(None, FakeR2(), d1, None, 7, True, None) is True
    assert d1.written == []
