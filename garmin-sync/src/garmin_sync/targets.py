"""Next targets: a replay over sessions, from nothing, on every run.

A target is a pure function of the program, the sessions and any manual override. Nothing here
keeps state between runs, so running twice gives the same answer and a session corrected by a
review changes the next run's answer with no unwinding.

Weights are in pounds here: the rule steps and rounds in the unit the equipment is in.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime

GRAMS_PER_LB = 453.59237

# A working weight further than this from the base is not taken as a real result.
FAR_OFF = 0.30

# (days since the exercise was last done, fraction of the base to show), longest first.
GAP_REDUCTIONS = ((28, 0.8), (10, 0.9))

# Reasons a base is what it is.
NO_DATA = "no_data"
HISTORY = "history"
MANUAL = "manual"
TOP_OF_RANGE = "top_of_range"
BUILDING = "building"
CHANGED_WEIGHT = "changed_weight"
NOT_FINISHED = "not_finished"
MISSING_WEIGHT = "missing_weight"
FAR_FROM_TARGET = "far_from_target"
UNMATCHED = "unmatched_workout"

BODYWEIGHT = "bodyweight"
ASSISTED = "assisted"


@dataclass(frozen=True)
class Exercise:
    id: str
    name: str
    garmin_category: str
    garmin_exercise: str
    weight_kind: str
    weight_step_lb: float


@dataclass(frozen=True)
class SetRec:
    start: str
    reps: int | None
    weight_g: float | None
    garmin_category: str | None
    garmin_exercise: str | None
    wkt_step_index: int | None


@dataclass(frozen=True)
class Session:
    activity_id: int
    start: datetime
    garmin_workout_id: int | None
    reviewed: bool
    sets: tuple[SetRec, ...]


@dataclass(frozen=True)
class Step:
    """One work or warm-up step of a published workout, as its `steps` JSON records it."""

    index: int
    slot: int
    exercise_id: str
    role: str  # "warmup" | "work"
    sets: int
    reps_max: int


@dataclass(frozen=True)
class Version:
    garmin_workout_id: int
    published_at: datetime
    steps: tuple[Step, ...]


@dataclass(frozen=True)
class Override:
    exercise_id: str
    weight_lb: float
    set_at: datetime


@dataclass
class Target:
    exercise_id: str
    base_lb: float | None = None
    reason: str = NO_DATA
    flagged: bool = False
    activity_id: int | None = None
    # Reps of the last session's sets at its working weight, and that weight.
    last_reps: str | None = None
    last_weight_lb: float | None = None
    last_done: datetime | None = None
    # What the note shows: the base, lighter after time away. Filled by `shown_weight`.
    shown_lb: float | None = field(default=None)


def to_lb(grams: float) -> float:
    """Pounds to the nearest half, which absorbs the watch's gram rounding."""
    return round(grams / GRAMS_PER_LB * 2) / 2


def round_to_step(weight_lb: float, step_lb: float) -> float:
    return max(step_lb, round(weight_lb / step_lb) * step_lb)


def working_weight(weights: list[float]) -> float:
    """The weight most sets used; the heaviest on a tie."""
    counts = Counter(weights)
    most = max(counts.values())
    return max(w for w, n in counts.items() if n == most)


def _trusted(session: Session, s: SetRec) -> bool:
    return session.reviewed or s.wkt_step_index is not None


def _note_last(target: Target, done: list[SetRec]) -> None:
    """Record what was done last: the reps at the working weight, leaving out lighter sets."""
    weights = [to_lb(s.weight_g) for s in done if s.weight_g]
    used = working_weight(weights) if weights else None
    counted = [s for s in done if used is None or (s.weight_g and to_lb(s.weight_g) == used)]
    target.last_reps = "/".join(str(s.reps) for s in counted)
    target.last_weight_lb = used


def _adopt(target: Target, exercise: Exercise, session: Session, sets: list[SetRec]) -> None:
    """A session with no plan behind it: its working weight becomes the base."""
    done = [s for s in sets if s.reps]
    if not done:
        return
    target.last_done = session.start
    _note_last(target, done)
    if exercise.weight_kind == BODYWEIGHT:
        return
    weights = [to_lb(s.weight_g) for s in done if s.weight_g]
    if weights:
        target.base_lb = working_weight(weights)
        target.reason, target.flagged, target.activity_id = HISTORY, False, session.activity_id


def apply_result(
    target: Target,
    exercise: Exercise,
    session: Session,
    sets: list[SetRec],
    planned_sets: int,
    reps_max: int,
) -> None:
    """Fold one exercise's working sets, done from a workout, into its target."""
    done = [s for s in sets if s.reps]
    if not done:
        return  # skipped

    target.last_done = session.start
    _note_last(target, done)
    target.activity_id = session.activity_id
    if exercise.weight_kind == BODYWEIGHT:
        target.reason, target.flagged = BUILDING, False
        return
    if len(done) < len(sets):
        target.reason, target.flagged = NOT_FINISHED, False
        return
    if any(not s.weight_g for s in done):
        target.reason, target.flagged = MISSING_WEIGHT, True
        return

    weights = [to_lb(s.weight_g) for s in done if s.weight_g]
    used = working_weight(weights)
    base = target.base_lb
    if base is not None and abs(used - base) / base > FAR_OFF:
        target.reason, target.flagged = FAR_FROM_TARGET, True
        return

    assisted = exercise.weight_kind == ASSISTED
    at_least = (lambda w: w <= used) if assisted else (lambda w: w >= used)
    every_set_at_top = len(done) >= planned_sets and all(
        at_least(w) and (s.reps or 0) >= reps_max for w, s in zip(weights, done, strict=True)
    )

    target.flagged = False
    if every_set_at_top:
        step = exercise.weight_step_lb
        if assisted:
            stepped = max(0.0, used - step)
            target.base_lb = stepped if base is None else min(base, stepped)
        else:
            stepped = used + step
            target.base_lb = stepped if base is None else max(base, stepped)
        target.reason = TOP_OF_RANGE
    else:
        target.base_lb = used
        target.reason = BUILDING if base is None or used == base else CHANGED_WEIGHT


def match_version(
    session: Session, versions: list[Version], exercises: dict[str, Exercise]
) -> Version | None:
    """The layout the session was done from: the latest published before it that fits.

    The watch may still hold an older layout, so each candidate is checked. Every set must name
    a step the layout has, and in an unreviewed session carry that step's exercise.
    """
    stepped = [s for s in session.sets if s.wkt_step_index is not None]
    candidates = sorted(
        (
            v
            for v in versions
            if v.garmin_workout_id == session.garmin_workout_id and v.published_at <= session.start
        ),
        key=lambda v: v.published_at,
        reverse=True,
    )
    for version in candidates:
        steps = {st.index: st for st in version.steps}

        def fits(s: SetRec, steps: dict[int, Step] = steps) -> bool:
            step = steps.get(s.wkt_step_index)  # type: ignore[arg-type]
            if step is None:
                return False
            if session.reviewed:
                return True
            planned = exercises.get(step.exercise_id)
            return planned is not None and (
                (s.garmin_category, s.garmin_exercise)
                == (planned.garmin_category, planned.garmin_exercise)
            )

        if stepped and all(fits(s) for s in stepped):
            return version
    return None


def replay(
    exercises: dict[str, Exercise],
    sessions: list[Session],
    versions: list[Version],
    overrides: list[Override],
) -> dict[str, Target]:
    """Every exercise's target after all sessions and overrides, taken in order of time."""
    targets = {eid: Target(exercise_id=eid) for eid in exercises}
    by_label = {(e.garmin_category, e.garmin_exercise): e for e in exercises.values()}
    owned = {v.garmin_workout_id for v in versions}

    events: list[tuple[datetime, int, Session | Override]] = [
        (s.start, 0, s) for s in sessions
    ] + [(o.set_at, 1, o) for o in overrides]

    for _when, _order, event in sorted(events, key=lambda e: (e[0], e[1])):
        if isinstance(event, Override):
            target = targets.get(event.exercise_id)
            if target is not None:
                target.base_lb, target.reason = event.weight_lb, MANUAL
                target.flagged, target.activity_id = False, None
            continue

        session = event
        from_owned = session.garmin_workout_id in owned
        version = match_version(session, versions, exercises) if from_owned else None
        steps = {st.index: st for st in version.steps} if version else {}

        # exercise id -> (sets, planned sets, reps_max); the plan is absent off a workout.
        groups: dict[str, list[SetRec]] = {}
        plans: dict[str, tuple[int, int]] = {}
        for s in sorted(session.sets, key=lambda s: s.start):
            if not _trusted(session, s):
                continue
            exercise = by_label.get((s.garmin_category, s.garmin_exercise))
            if exercise is None:
                continue
            step = steps.get(s.wkt_step_index) if s.wkt_step_index is not None else None
            if version is not None and (step is None or step.role != "work"):
                continue  # a warm-up, or a set added by hand
            groups.setdefault(exercise.id, []).append(s)
            if step is not None:
                planned = sum(
                    st.sets for st in steps.values() if st.slot == step.slot and st.role == "work"
                )
                plans[exercise.id] = (planned, step.reps_max)

        for exercise_id, sets in groups.items():
            exercise, target = exercises[exercise_id], targets[exercise_id]
            if from_owned and version is None:
                if any(s.reps for s in sets):
                    target.reason, target.flagged = UNMATCHED, True
                    target.last_done, target.activity_id = session.start, session.activity_id
            elif exercise_id in plans:
                planned_sets, reps_max = plans[exercise_id]
                apply_result(target, exercise, session, sets, planned_sets, reps_max)
            else:
                _adopt(target, exercise, session, sets)

    return targets


def shown_weight(target: Target, exercise: Exercise, now: datetime) -> float | None:
    """The base, lighter after time away. Rounded to the exercise's step."""
    if target.base_lb is None or exercise.weight_kind == BODYWEIGHT:
        return None
    factor = 1.0
    if target.last_done is not None:
        days = (now - target.last_done).days
        factor = next((f for d, f in GAP_REDUCTIONS if days >= d), 1.0)
    if exercise.weight_kind == ASSISTED:
        factor = 2 - factor  # more help, not less
    return round_to_step(target.base_lb * factor, exercise.weight_step_lb)
