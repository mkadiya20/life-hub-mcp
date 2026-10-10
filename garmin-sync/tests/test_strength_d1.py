"""The strength writes, run for real against SQLite with the migrations applied.

What is pinned here is ownership. The Worker's review tool owns `note` and `reviewed_at`, and
owns a session's sets once it is reviewed. D1 enforces ON DELETE CASCADE, so the three
statements below are the ones that could destroy that data: an upsert that replaced a row, a
prune that deleted more than it should, or a set write that reached a reviewed session.
"""

import sqlite3
from pathlib import Path

import pytest

from garmin_sync.config import D1Config
from garmin_sync.d1 import D1Client, build_session_upsert_sql, build_sets_upsert_sql
from garmin_sync.strength import SessionRow, SetRow

MIGRATIONS = Path(__file__).resolve().parents[2] / "migrations"
STRENGTH_MIGRATIONS = ("0008_strength.sql", "0009_strength_review.sql")


class SqliteD1(D1Client):
    """D1Client with the REST call swapped for a local SQLite connection."""

    def __init__(self, conn: sqlite3.Connection):
        super().__init__(D1Config("account", "database", "token"))
        self.conn = conn
        self.statements: list[str] = []

    def _query(self, sql: str, params: list[object]) -> dict:
        self.statements.append(sql)
        self.conn.execute(sql, params)
        return {"success": True}


@pytest.fixture
def d1() -> SqliteD1:
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA foreign_keys = ON")
    for name in STRENGTH_MIGRATIONS:
        conn.executescript((MIGRATIONS / name).read_text())
    return SqliteD1(conn)


def _session(**over) -> SessionRow:
    base = dict(
        activity_id=1,
        logical_date="2026-09-30",
        start_gmt="2026-09-30T14:32:03+00:00",
        start_local="2026-09-30T20:02:03",
        time_zone="Asia/Kolkata",
        name="Push",
        duration_s=2196.8,
        avg_hr=117.0,
        max_hr=149.0,
        calories=246.0,
        garmin_workout_id=None,
        feel=None,
        effort=None,
        logged_at="2026-10-01T00:00:00+00:00",
        source="garmin",
    )
    return SessionRow(**{**base, **over})


def _set(start: str, **over) -> SetRow:
    base = dict(
        start_gmt=start,
        duration_s=60.0,
        rest_after_s=120.0,
        reps=12,
        weight_g=9062.0,
        garmin_category="BENCH_PRESS",
        garmin_exercise=None,
        garmin_probability=99.6,
        wkt_step_index=None,
    )
    return SetRow(**{**base, **over})


def _rows(d1: SqliteD1, sql: str, *params: object) -> list[tuple]:
    return d1.conn.execute(sql, params).fetchall()


A, B, C = "2026-09-30T14:32:03+00:00", "2026-09-30T14:36:35+00:00", "2026-09-30T14:40:15+00:00"


def test_a_session_and_its_sets_are_written_with_their_types_intact(d1):
    d1.upsert_strength(_session(feel=75, effort=30), [_set(A), _set(B, weight_g=None, reps=None)])

    assert _rows(d1, "SELECT activity_id, logical_date, feel, effort FROM strength_sessions") == [
        (1, "2026-09-30", 75, 30)
    ]
    assert _rows(
        d1,
        "SELECT start_gmt, reps, typeof(reps), weight_g, typeof(weight_g), typeof(duration_s) "
        "FROM strength_sets ORDER BY start_gmt",
    ) == [(A, 12, "integer", 9062.0, "real", "real"), (B, None, "null", None, "null", "real")]


def test_running_twice_changes_nothing(d1):
    for _ in range(2):
        d1.upsert_strength(_session(), [_set(A), _set(B)])

    assert _rows(d1, "SELECT COUNT(*) FROM strength_sessions") == [(1,)]
    assert _rows(d1, "SELECT COUNT(*) FROM strength_sets") == [(2,)]


def test_a_set_edited_in_garmin_is_corrected_in_place(d1):
    d1.upsert_strength(_session(), [_set(A, reps=10)])
    d1.upsert_strength(_session(), [_set(A, reps=11)])

    assert _rows(d1, "SELECT start_gmt, reps FROM strength_sets") == [(A, 11)]


def test_a_set_garmin_no_longer_lists_is_removed_and_the_others_are_kept(d1):
    d1.upsert_strength(_session(), [_set(A), _set(B), _set(C)])
    d1.upsert_strength(_session(), [_set(A), _set(C)])

    assert _rows(d1, "SELECT start_gmt FROM strength_sets ORDER BY start_gmt") == [(A,), (C,)]


def test_the_prune_stays_inside_its_own_session(d1):
    d1.upsert_strength(_session(activity_id=1), [_set(A)])
    d1.upsert_strength(_session(activity_id=2), [_set(B)])
    d1.upsert_strength(_session(activity_id=1), [_set(C)])

    assert _rows(d1, "SELECT activity_id, start_gmt FROM strength_sets ORDER BY 1") == [
        (1, C),
        (2, B),
    ]


def test_an_empty_set_list_leaves_stored_sets_alone(d1):
    """An empty list is more likely a bad response than a session with every set deleted."""
    d1.upsert_strength(_session(), [_set(A), _set(B)])
    before = len(d1.statements)
    d1.upsert_strength(_session(), [])

    assert _rows(d1, "SELECT COUNT(*) FROM strength_sets") == [(2,)]
    assert [s.split()[0] for s in d1.statements[before:]] == ["INSERT"]  # the session only


def _review(d1: SqliteD1, activity_id: int = 1) -> None:
    d1.conn.execute(
        "UPDATE strength_sessions SET reviewed_at = '2026-10-02T00:00:00+00:00', "
        "note = 'felt strong' WHERE activity_id = ?",
        [activity_id],
    )


def test_a_resync_never_touches_the_review_columns(d1):
    d1.upsert_strength(_session(), [_set(A)])
    _review(d1)

    d1.upsert_strength(_session(name="Renamed"), [_set(A)])

    assert _rows(d1, "SELECT name, note, reviewed_at FROM strength_sessions") == [
        ("Renamed", "felt strong", "2026-10-02T00:00:00+00:00")
    ]


def test_a_reviewed_session_keeps_its_corrected_sets(d1):
    d1.upsert_strength(_session(), [_set(A, reps=12), _set(B)])
    d1.conn.execute(
        "UPDATE strength_sets SET reps = 10, garmin_category = 'ROW' WHERE start_gmt = ?", [A]
    )
    _review(d1)

    d1.upsert_strength(_session(), [_set(A, reps=12), _set(B)])

    assert _rows(d1, "SELECT reps, garmin_category FROM strength_sets WHERE start_gmt = ?", A) == [
        (10, "ROW")
    ]


def test_a_reviewed_session_gains_and_loses_no_sets(d1):
    d1.upsert_strength(_session(), [_set(A), _set(B)])
    _review(d1)

    d1.upsert_strength(_session(), [_set(A), _set(C)])

    assert _rows(d1, "SELECT start_gmt FROM strength_sets ORDER BY start_gmt") == [(A,), (B,)]


def test_a_review_holds_only_its_own_session(d1):
    d1.upsert_strength(_session(activity_id=1), [_set(A, reps=12)])
    d1.upsert_strength(_session(activity_id=2), [_set(A, reps=12), _set(B)])
    _review(d1, activity_id=1)

    d1.upsert_strength(_session(activity_id=1), [_set(A, reps=5)])
    d1.upsert_strength(_session(activity_id=2), [_set(A, reps=5)])

    assert _rows(d1, "SELECT activity_id, start_gmt, reps FROM strength_sets ORDER BY 1, 2") == [
        (1, A, 12),
        (2, A, 5),
    ]


def test_reopening_a_session_hands_its_sets_back_to_garmin(d1):
    d1.upsert_strength(_session(), [_set(A, reps=12)])
    d1.conn.execute("UPDATE strength_sets SET reps = 10")
    _review(d1)
    d1.conn.execute("UPDATE strength_sessions SET reviewed_at = NULL")

    d1.upsert_strength(_session(), [_set(A, reps=12)])

    assert _rows(d1, "SELECT reps FROM strength_sets") == [(12,)]


def test_a_resync_never_deletes_and_reinserts_a_session(d1):
    """A replaced session row would cascade away every set, and its review with it."""
    d1.upsert_strength(_session(), [_set(A)])
    _review(d1)

    d1.upsert_strength(_session(duration_s=1.0), [_set(A)])

    assert _rows(d1, "SELECT note FROM strength_sessions") == [("felt strong",)]
    assert _rows(d1, "SELECT COUNT(*) FROM strength_sets") == [(1,)]
    assert not any("REPLACE" in s.upper() for s in d1.statements)
    assert not any(s.startswith("DELETE FROM strength_sessions") for s in d1.statements)


def test_the_set_upsert_takes_three_parameters_whatever_the_set_count(d1):
    """D1 allows 100 bound parameters per statement; a long session must not approach it."""
    many = [_set(f"2026-09-30T15:{i:02d}:00+00:00") for i in range(60)]
    d1.upsert_strength(_session(), many)

    assert build_sets_upsert_sql().count("?") == 3
    assert build_session_upsert_sql().count("?") < 100
    assert _rows(d1, "SELECT COUNT(*) FROM strength_sets") == [(60,)]
