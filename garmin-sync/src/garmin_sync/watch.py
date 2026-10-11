"""The watch step: work out targets, then make the two workouts on Garmin match the program.

Reads the program and every session from D1, replays them into targets, builds one workout per
program workout, and updates Garmin where the result differs from what was last sent. What it
publishes is recorded back in D1 for the Worker to show.

The only things this step may write to Garmin are the workouts named by
`program_workouts.garmin_workout_id`, plus creating one where that is still NULL, and sending
those same workouts to the watch.
"""

from __future__ import annotations

import hashlib
import json
import sys
from datetime import UTC, datetime

from .d1 import D1Client
from .garmin import create_workout, send_to_watch, update_workout
from .targets import (
    GRAMS_PER_LB,
    Exercise,
    Override,
    Session,
    SetRec,
    Step,
    Target,
    Version,
    replay,
    shown_weight,
    to_lb,
)
from .watch_workout import Slot, build

WORKOUT_NAME_PREFIX = "Life Hub "

_SESSIONS_SQL = (
    "SELECT s.activity_id, s.start_gmt, s.garmin_workout_id, s.reviewed_at, "
    "st.start_gmt AS set_start, st.reps, st.weight_g, st.garmin_category, st.garmin_exercise, "
    "st.wkt_step_index FROM strength_sessions s "
    "JOIN strength_sets st ON st.activity_id = s.activity_id "
    "ORDER BY s.start_gmt, st.start_gmt"
)


def _instant(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def load_exercises(d1: D1Client) -> dict[str, Exercise]:
    return {
        r["id"]: Exercise(
            r["id"],
            r["name"],
            r["garmin_category"],
            r["garmin_exercise"],
            r["weight_kind"],
            float(r["weight_step_lb"]),
        )
        for r in d1.rows("SELECT * FROM exercises")
    }


def load_sessions(d1: D1Client) -> list[Session]:
    sessions: dict[int, dict] = {}
    for r in d1.rows(_SESSIONS_SQL):
        session = sessions.setdefault(
            r["activity_id"],
            {
                "activity_id": int(r["activity_id"]),
                "start": _instant(r["start_gmt"]),
                "garmin_workout_id": r["garmin_workout_id"],
                "reviewed": r["reviewed_at"] is not None,
                "sets": [],
            },
        )
        session["sets"].append(
            SetRec(
                start=r["set_start"],
                reps=r["reps"],
                weight_g=r["weight_g"],
                garmin_category=r["garmin_category"],
                garmin_exercise=r["garmin_exercise"],
                wkt_step_index=r["wkt_step_index"],
            )
        )
    return [Session(**{**s, "sets": tuple(s["sets"])}) for s in sessions.values()]


def load_versions(d1: D1Client) -> list[Version]:
    return [
        Version(
            int(r["garmin_workout_id"]),
            _instant(r["published_at"]),
            tuple(Step(**step) for step in json.loads(r["steps"])),
        )
        for r in d1.rows(
            "SELECT garmin_workout_id, published_at, steps FROM watch_workout_versions"
        )
    ]


def load_overrides(d1: D1Client) -> list[Override]:
    return [
        Override(r["exercise_id"], to_lb(r["weight_g"]), _instant(r["set_at"]))
        for r in d1.rows("SELECT exercise_id, weight_g, set_at FROM exercise_target_overrides")
    ]


def load_program(d1: D1Client, exercises: dict[str, Exercise]) -> list[dict]:
    """Program workouts in rotation order, each with its slots and publish state."""
    slots = d1.rows("SELECT * FROM program_slots ORDER BY workout_id, position")
    return [
        {
            **w,
            "slots": [
                Slot(
                    position=int(s["position"]),
                    exercise=exercises[s["exercise_id"]],
                    sets=int(s["sets"]),
                    reps_min=int(s["reps_min"]),
                    reps_max=int(s["reps_max"]),
                    rest_kind=s["rest_kind"],
                    rest_s=int(s["rest_s"]),
                    warmup=bool(s["warmup"]),
                    open_last_set=bool(s["open_last_set"]),
                )
                for s in slots
                if s["workout_id"] == w["id"]
            ],
        }
        for w in d1.rows("SELECT * FROM program_workouts ORDER BY position")
    ]


def updates_enabled(d1: D1Client) -> bool:
    rows = d1.rows("SELECT value FROM settings WHERE key = 'watch_updates'")
    return bool(rows) and rows[0]["value"] == "on"


def compute_targets(
    d1: D1Client, exercises: dict[str, Exercise], now: datetime
) -> dict[str, Target]:
    targets = replay(exercises, load_sessions(d1), load_versions(d1), load_overrides(d1))
    for exercise_id, target in targets.items():
        target.shown_lb = shown_weight(target, exercises[exercise_id], now)
    return targets


def _grams(weight_lb: float | None) -> float | None:
    return None if weight_lb is None else round(weight_lb * GRAMS_PER_LB, 1)


def target_rows(targets: dict[str, Target], now: datetime) -> list[dict]:
    return [
        {
            "exercise_id": t.exercise_id,
            "base_weight_g": _grams(t.base_lb),
            "weight_g": _grams(t.shown_lb),
            "reason": t.reason,
            "flagged": int(t.flagged),
            "activity_id": t.activity_id,
            "last_reps": t.last_reps,
            "last_weight_g": _grams(t.last_weight_lb),
            "last_done": None if t.last_done is None else t.last_done.isoformat(),
            "computed_at": now.isoformat(),
        }
        for t in targets.values()
    ]


def payload_hash(payload: dict) -> str:
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()


def _publish(
    client, d1: D1Client, workout: dict, payload: dict, layout: list[Step], now: datetime
) -> bool:
    """Bring one Garmin workout up to date. False if Garmin refused."""
    digest = payload_hash(payload)
    if workout["garmin_workout_id"] is not None and workout["published_hash"] == digest:
        print(f"[{workout['id']}] unchanged; nothing sent.")
        return True

    at = now.isoformat()
    try:
        garmin_id = workout["garmin_workout_id"]
        if garmin_id is None:
            garmin_id = create_workout(client, payload)
            verb = "created"
        else:
            update_workout(client, int(garmin_id), payload)
            verb = "updated"
        send_to_watch(client, int(garmin_id))
    except Exception as exc:  # noqa: BLE001 — the watch keeps its last good workout
        d1.record_publish_failure(workout["id"], at, f"{type(exc).__name__}: {exc}"[:500])
        print(f"ERROR: [{workout['id']}] Garmin update failed: {exc}", file=sys.stderr)
        return False

    steps = json.dumps([step.__dict__ for step in layout], sort_keys=True)
    d1.record_publish(workout["id"], int(garmin_id), at, digest, steps)
    print(f"[{workout['id']}] {verb} Garmin workout {garmin_id} ({len(layout)} exercise steps).")
    return True


def run_watch(client, d1: D1Client | None, *, dry_run: bool, now: datetime | None = None) -> bool:
    """Compute targets and update the watch workouts. False if a Garmin update failed."""
    if d1 is None:
        print("\nWatch: no D1 credentials, so there is no program to read; skipping.")
        return True
    now = now or datetime.now(UTC)
    exercises = load_exercises(d1)
    program = load_program(d1, exercises)
    targets = compute_targets(d1, exercises, now)
    built = [
        (w, *build(f"{WORKOUT_NAME_PREFIX}{w['name']}", w["slots"], targets)) for w in program
    ]

    in_use = sorted({s.exercise.id for w in program for s in w["slots"]})
    flagged = [e for e in in_use if targets[e].flagged]

    if dry_run:
        print("\nWatch: DRY-RUN")
        for exercise_id in in_use:
            t = targets[exercise_id]
            print(
                f"  {exercise_id}: base={t.base_lb} shown={t.shown_lb} reason={t.reason} "
                f"flagged={t.flagged} last={t.last_reps}"
            )
        for _workout, payload, _layout in built:
            print(json.dumps(payload, indent=1))
        return True

    d1.write_watch_targets(target_rows(targets, now))
    if not updates_enabled(d1):
        print(f"\nWatch: targets stored for {len(in_use)} exercise(s); watch updates are off.")
        return True
    if client is None:
        print("\nWatch: no Garmin session in this mode; targets stored, nothing sent.")
        return True

    ok = True
    for workout, payload, layout in built:
        ok &= _publish(client, d1, workout, payload, layout, now)
    note = f" Flagged: {', '.join(flagged)}." if flagged else ""
    print(f"\nWatch: targets stored for {len(in_use)} exercise(s).{note}")
    return ok

