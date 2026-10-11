"""The watch step end to end, against SQLite with the real migrations and a stand-in Garmin."""

import json
import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from garmin_sync.config import D1Config
from garmin_sync.d1 import D1Client
from garmin_sync.watch import run_watch

MIGRATIONS = Path(__file__).resolve().parents[2] / "migrations"
APPLIED = (
    "0008_strength.sql",
    "0009_strength_review.sql",
    "0010_strength_program.sql",
    "0012_watch_targets.sql",
)
NOW = datetime(2026, 11, 2, 14, 0, tzinfo=UTC)
LB = 453.59237


class SqliteD1(D1Client):
    """D1Client with the REST call swapped for a local SQLite connection."""

    def __init__(self, conn: sqlite3.Connection):
        super().__init__(D1Config("account", "database", "token"))
        self.conn = conn
        self.conn.row_factory = sqlite3.Row

    def _query(self, sql: str, params: list[object]) -> dict:
        rows = [dict(r) for r in self.conn.execute(sql, params).fetchall()]
        return {"success": True, "result": [{"results": rows}]}


class Garmin:
    """Records the three calls the step is allowed to make."""

    def __init__(self, fail: bool = False, fail_send: bool = False):
        self.created: list[dict] = []
        self.updated: list[tuple[int, dict]] = []
        self.sent: list[int] = []
        self.fail = fail
        self.fail_send = fail_send

    def push_workout_to_device(self, workout_id):
        if self.fail_send:
            raise RuntimeError("device unreachable")
        self.sent.append(workout_id)
        return [{}]

    def upload_workout(self, payload):
        if self.fail:
            raise RuntimeError("garmin said no")
        self.created.append(payload)
        return {"workoutId": 9000 + len(self.created)}

    def update_workout(self, workout_id, payload):
        if self.fail:
            raise RuntimeError("garmin said no")
        self.updated.append((workout_id, payload))
        return {}


@pytest.fixture
def d1() -> SqliteD1:
    conn = sqlite3.connect(":memory:")
    conn.execute("PRAGMA foreign_keys = ON")
    for name in APPLIED:
        conn.executescript((MIGRATIONS / name).read_text())
    conn.execute("UPDATE settings SET value = 'on' WHERE key = 'watch_updates'")
    return SqliteD1(conn)


def add_session(d1, activity_id, when, sets, *, workout=None, reviewed=True):
    """`sets` is (category, exercise, reps, lb, step index)."""
    d1.conn.execute(
        "INSERT INTO strength_sessions (activity_id, logical_date, start_gmt, garmin_workout_id, "
        "logged_at, reviewed_at) VALUES (?, ?, ?, ?, 'x', ?)",
        [
            activity_id,
            when.date().isoformat(),
            when.isoformat(),
            workout,
            "r" if reviewed else None,
        ],
    )
    for i, (category, exercise, reps, lb, step) in enumerate(sets):
        d1.conn.execute(
            "INSERT INTO strength_sets (activity_id, start_gmt, reps, weight_g, garmin_category, "
            "garmin_exercise, wkt_step_index) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [
                activity_id,
                (when + timedelta(minutes=i)).isoformat(),
                reps,
                None if lb is None else lb * LB,
                category,
                exercise,
                step,
            ],
        )


def one(d1, sql, *params):
    row = d1.conn.execute(sql, params).fetchone()
    return None if row is None else dict(row)


def notes(payload):
    out = []
    for step in payload["workoutSegments"][0]["workoutSteps"]:
        for leaf in step.get("workoutSteps", [step]):
            if "description" in leaf:
                out.append(leaf["description"])
    return out


BENCH = ("BENCH_PRESS", "BARBELL_BENCH_PRESS")


def bench_history(d1, days_ago=40, lb=90):
    add_session(
        d1, 1, NOW - timedelta(days=days_ago), [(*BENCH, 10, lb, None), (*BENCH, 9, lb, None)]
    )


def test_the_first_run_creates_both_workouts_and_records_them(d1):
    garmin = Garmin()

    assert run_watch(garmin, d1, dry_run=False, now=NOW) is True

    assert [p["workoutName"] for p in garmin.created] == ["Life Hub Upper", "Life Hub Lower"]
    assert garmin.updated == []
    assert garmin.sent == [9001, 9002]
    upper = one(d1, "SELECT * FROM program_workouts WHERE id = 'upper'")
    assert (upper["garmin_workout_id"], upper["published_at"]) == (9001, NOW.isoformat())
    assert upper["publish_error"] is None
    assert one(d1, "SELECT COUNT(*) AS n FROM watch_workout_versions") == {"n": 2}
    assert one(d1, "SELECT COUNT(*) AS n FROM watch_targets") == {"n": 36}


def test_history_sets_the_starting_weight_lighter_after_time_away(d1):
    bench_history(d1)
    garmin = Garmin()

    run_watch(garmin, d1, dry_run=False, now=NOW)

    target = one(d1, "SELECT * FROM watch_targets WHERE exercise_id = 'barbell_bench_press'")
    assert round(target["base_weight_g"] / LB) == 90
    assert round(target["weight_g"] / LB) == 70
    assert (target["reason"], target["last_reps"]) == ("history", "10/9")
    assert notes(garmin.created[0])[:2] == [
        "WARM-UP: 45 lb x 8.",
        "70 lb, 6-10 reps. Last: 10/9 at 90 lb.",
    ]


def test_an_exercise_with_no_history_asks_for_a_weight(d1):
    garmin = Garmin()
    run_watch(garmin, d1, dry_run=False, now=NOW)

    assert "Pick a weight where 12 is hard. 8-12 reps." in notes(garmin.created[1])


def test_a_second_run_with_nothing_new_sends_nothing(d1):
    bench_history(d1)
    garmin = Garmin()
    run_watch(garmin, d1, dry_run=False, now=NOW)
    run_watch(garmin, d1, dry_run=False, now=NOW + timedelta(hours=1))

    assert (len(garmin.created), garmin.updated) == (2, [])
    assert garmin.sent == [9001, 9002]
    assert one(d1, "SELECT COUNT(*) AS n FROM watch_workout_versions") == {"n": 2}


def test_a_session_from_the_workout_moves_the_target_and_updates_in_place(d1):
    bench_history(d1, days_ago=3)
    garmin = Garmin()
    run_watch(garmin, d1, dry_run=False, now=NOW)
    layout = json.loads(
        one(d1, "SELECT steps FROM watch_workout_versions WHERE workout_id = 'upper'")["steps"]
    )
    work = next(
        s for s in layout if s["exercise_id"] == "barbell_bench_press" and s["role"] == "work"
    )

    done = NOW + timedelta(hours=5)
    add_session(
        d1, 2, done, [(*BENCH, 10, 90, work["index"])] * 3, workout=9001, reviewed=False
    )
    run_watch(garmin, d1, dry_run=False, now=NOW + timedelta(days=1))

    assert len(garmin.created) == 2
    assert [workout_id for workout_id, _ in garmin.updated] == [9001]
    assert garmin.sent == [9001, 9002, 9001]
    assert garmin.updated[0][1]["workoutId"] == 9001
    assert "95 lb, 6-10 reps. Last: 10/10/10 at 90 lb." in notes(garmin.updated[0][1])
    target = one(d1, "SELECT * FROM watch_targets WHERE exercise_id = 'barbell_bench_press'")
    assert (round(target["base_weight_g"] / LB), target["reason"]) == (95, "top_of_range")
    assert target["activity_id"] == 2


def test_a_layout_is_kept_only_when_it_changes(d1):
    """A new weight changes the notes, not the steps."""
    bench_history(d1, days_ago=3)
    garmin = Garmin()
    run_watch(garmin, d1, dry_run=False, now=NOW)
    d1.conn.execute(
        "INSERT INTO exercise_target_overrides (exercise_id, weight_g, set_at) VALUES (?, ?, ?)",
        ["seated_cable_row", 80 * LB, NOW.isoformat()],
    )
    run_watch(garmin, d1, dry_run=False, now=NOW + timedelta(hours=1))

    assert len(garmin.updated) == 1
    assert one(d1, "SELECT COUNT(*) AS n FROM watch_workout_versions") == {"n": 2}


def test_a_program_change_reaches_the_watch_and_adds_a_layout(d1):
    garmin = Garmin()
    run_watch(garmin, d1, dry_run=False, now=NOW)
    d1.conn.execute(
        "UPDATE program_slots SET exercise_id = 'dumbbell_row' "
        "WHERE workout_id = 'upper' AND position = 2"
    )
    run_watch(garmin, d1, dry_run=False, now=NOW + timedelta(hours=1))

    (_, payload) = garmin.updated[0]
    names = [
        leaf.get("exerciseName")
        for step in payload["workoutSegments"][0]["workoutSteps"]
        for leaf in step.get("workoutSteps", [step])
    ]
    assert "DUMBBELL_ROW" in names
    assert one(
        d1, "SELECT COUNT(*) AS n FROM watch_workout_versions WHERE workout_id = 'upper'"
    ) == {"n": 2}


def test_a_garmin_failure_is_recorded_and_fails_the_step_but_keeps_the_targets(d1):
    bench_history(d1)

    assert run_watch(Garmin(fail=True), d1, dry_run=False, now=NOW) is False

    upper = one(d1, "SELECT * FROM program_workouts WHERE id = 'upper'")
    assert upper["garmin_workout_id"] is None
    assert upper["publish_error"] == "RuntimeError: garmin said no"
    assert upper["publish_failed_at"] == NOW.isoformat()
    assert one(d1, "SELECT COUNT(*) AS n FROM watch_targets") == {"n": 36}


def test_a_failure_after_a_success_keeps_the_last_good_record_and_clears_on_recovery(d1):
    garmin = Garmin()
    run_watch(garmin, d1, dry_run=False, now=NOW)
    d1.conn.execute(
        "INSERT INTO exercise_target_overrides (exercise_id, weight_g, set_at) VALUES (?, ?, ?)",
        ["barbell_curl", 30 * LB, NOW.isoformat()],
    )

    garmin.fail = True
    assert run_watch(garmin, d1, dry_run=False, now=NOW + timedelta(days=1)) is False
    failed = one(d1, "SELECT * FROM program_workouts WHERE id = 'upper'")
    assert (failed["published_at"], failed["garmin_workout_id"]) == (NOW.isoformat(), 9001)
    assert failed["publish_error"] is not None

    garmin.fail = False
    assert run_watch(garmin, d1, dry_run=False, now=NOW + timedelta(days=2)) is True
    assert one(d1, "SELECT publish_error FROM program_workouts WHERE id = 'upper'") == {
        "publish_error": None
    }


def test_a_failed_send_is_a_failed_update_and_is_retried_in_full(d1):
    """The workout is not recorded as published until it is on its way to the watch."""
    d1.conn.execute("UPDATE program_workouts SET garmin_workout_id = 9001 WHERE id = 'upper'")
    garmin = Garmin(fail_send=True)

    assert run_watch(garmin, d1, dry_run=False, now=NOW) is False
    upper = one(d1, "SELECT * FROM program_workouts WHERE id = 'upper'")
    assert (upper["published_at"], upper["publish_error"]) == (
        None,
        "RuntimeError: device unreachable",
    )
    assert one(d1, "SELECT COUNT(*) AS n FROM watch_workout_versions") == {"n": 0}

    garmin.fail_send = False
    assert run_watch(garmin, d1, dry_run=False, now=NOW + timedelta(days=1)) is True
    assert 9001 in garmin.sent
    assert one(d1, "SELECT publish_error FROM program_workouts WHERE id = 'upper'") == {
        "publish_error": None
    }


def test_with_updates_off_targets_are_stored_and_garmin_is_not_touched(d1):
    d1.conn.execute("UPDATE settings SET value = 'off' WHERE key = 'watch_updates'")
    garmin = Garmin()

    assert run_watch(garmin, d1, dry_run=False, now=NOW) is True

    assert (garmin.created, garmin.updated, garmin.sent) == ([], [], [])
    assert one(d1, "SELECT COUNT(*) AS n FROM watch_targets") == {"n": 36}


def test_the_migration_leaves_updates_off(d1):
    conn = sqlite3.connect(":memory:")
    for name in APPLIED:
        conn.executescript((MIGRATIONS / name).read_text())
    assert conn.execute("SELECT value FROM settings WHERE key = 'watch_updates'").fetchone() == (
        "off",
    )


def test_a_dry_run_writes_nothing_anywhere(d1, capsys):
    bench_history(d1)
    garmin = Garmin()

    assert run_watch(garmin, d1, dry_run=True, now=NOW) is True

    assert (garmin.created, garmin.updated) == ([], [])
    assert one(d1, "SELECT COUNT(*) AS n FROM watch_targets") == {"n": 0}
    out = capsys.readouterr().out
    assert "barbell_bench_press: base=90.0 shown=70" in out
    assert '"workoutName": "Life Hub Upper"' in out


def test_without_d1_the_step_is_skipped(capsys):
    assert run_watch(Garmin(), None, dry_run=True, now=NOW) is True
    assert "skipping" in capsys.readouterr().out


def test_only_owned_workouts_are_ever_named(d1):
    """Every update is addressed to an id the step itself stored."""
    garmin = Garmin()
    run_watch(garmin, d1, dry_run=False, now=NOW)
    d1.conn.execute("UPDATE program_slots SET sets = sets + 1")
    run_watch(garmin, d1, dry_run=False, now=NOW + timedelta(hours=1))

    owned = {
        r["garmin_workout_id"] for r in d1.rows("SELECT garmin_workout_id FROM program_workouts")
    }
    assert {workout_id for workout_id, _ in garmin.updated} == owned == {9001, 9002}
