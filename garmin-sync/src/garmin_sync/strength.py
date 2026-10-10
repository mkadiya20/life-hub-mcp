"""Extract a strength session and its working sets from Garmin's activity payloads.

Three payloads describe one session: its record in the activity list, its exercise sets, and
its detail (the only place the end-of-workout Self Evaluation answers appear).

Absent value -> None (NULL), never 0. Garmin spells "no load" as null, 0 or -1.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import UTC, datetime

from .logical_date import day_logical_date, parse_garmin_gmt

STRENGTH_TYPE_KEY = "strength_training"


@dataclass(frozen=True)
class SessionRow:
    activity_id: int
    logical_date: str
    start_gmt: str
    start_local: str | None
    time_zone: str | None
    name: str | None
    duration_s: float | None
    avg_hr: float | None
    max_hr: float | None
    calories: float | None
    garmin_workout_id: int | None
    feel: int | None
    effort: int | None
    logged_at: str
    source: str

    def as_dict(self) -> dict[str, object]:
        return asdict(self)


@dataclass(frozen=True)
class SetRow:
    start_gmt: str
    duration_s: float | None
    rest_after_s: float | None
    reps: int | None
    weight_g: float | None
    garmin_category: str | None
    garmin_exercise: str | None
    garmin_probability: float | None
    wkt_step_index: int | None

    def as_dict(self) -> dict[str, object]:
        return asdict(self)


def is_strength(activity: dict) -> bool:
    return (activity.get("activityType") or {}).get("typeKey") == STRENGTH_TYPE_KEY


def _as_float(v: object) -> float | None:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _as_int(v: object) -> int | None:
    return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _positive(v: float | None) -> float | None:
    return v if v is not None and v > 0 else None


def _set_row(raw: dict, rest_after_s: float | None) -> SetRow:
    top = (raw.get("exercises") or [{}])[0]
    reps = _as_int(raw.get("repetitionCount"))
    return SetRow(
        start_gmt=parse_garmin_gmt(raw["startTime"]).isoformat(),
        duration_s=_as_float(raw.get("duration")),
        rest_after_s=rest_after_s,
        reps=reps if reps else None,
        weight_g=_positive(_as_float(raw.get("weight"))),
        garmin_category=top.get("category"),
        garmin_exercise=top.get("name"),
        garmin_probability=_as_float(top.get("probability")),
        wkt_step_index=_as_int(raw.get("wktStepIndex")),
    )


def _set_rows(activity_id: int, exercise_sets: list[dict]) -> list[SetRow]:
    """Working sets in Garmin's order, each carrying the rest that followed it."""
    working: list[dict] = []
    rest_after: list[float | None] = []
    for raw in exercise_sets:
        kind = raw.get("setType")
        if kind == "REST" and working:
            rest_after[-1] = (rest_after[-1] or 0.0) + (_as_float(raw.get("duration")) or 0.0)
        elif kind == "ACTIVE":
            if not raw.get("startTime"):
                raise ValueError(f"activity {activity_id}: a working set has no startTime")
            working.append(raw)
            rest_after.append(None)

    # Rest after the final set is only the time before the activity was stopped.
    if rest_after:
        rest_after[-1] = None

    rows = [_set_row(raw, rest) for raw, rest in zip(working, rest_after, strict=True)]
    if len({r.start_gmt for r in rows}) != len(rows):
        raise ValueError(f"activity {activity_id}: two working sets share a startTime")
    return rows


def extract_session(
    activity: dict, exercise_sets: dict, detail: dict
) -> tuple[SessionRow, list[SetRow]]:
    """Build the session row and its set rows. Raises if a set cannot be keyed."""
    activity_id = int(activity["activityId"])
    start = parse_garmin_gmt(activity["startTimeGMT"])
    summary = detail.get("summaryDTO") or {}
    local = activity.get("startTimeLocal")

    session = SessionRow(
        activity_id=activity_id,
        logical_date=day_logical_date(start),
        start_gmt=start.isoformat(),
        start_local=local.replace(" ", "T") if isinstance(local, str) else None,
        time_zone=(detail.get("timeZoneUnitDTO") or {}).get("timeZone"),
        name=activity.get("activityName"),
        duration_s=_as_float(activity.get("duration")),
        avg_hr=_as_float(activity.get("averageHR")),
        max_hr=_as_float(activity.get("maxHR")),
        calories=_as_float(activity.get("calories")),
        garmin_workout_id=_as_int(activity.get("workoutId")),
        feel=_as_int(summary.get("directWorkoutFeel")),
        effort=_as_int(summary.get("directWorkoutRpe")),
        logged_at=datetime.now(UTC).isoformat(),
        source="garmin",
    )
    return session, _set_rows(activity_id, exercise_sets.get("exerciseSets") or [])
