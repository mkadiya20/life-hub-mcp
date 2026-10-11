"""Build one Garmin strength workout from a program workout and its targets.

The watch shows a step's note and nothing else about its target: a weight set on the step is
neither displayed nor pre-filled. So the note carries the whole instruction, and the rep count
is the top of the range because Garmin takes one number.

Returned beside the payload is the layout: which step index is which slot. A recorded set names
its step by that index, and the index is only meaningful against the layout that was on the
watch.
"""

from __future__ import annotations

from dataclasses import dataclass

from .targets import BODYWEIGHT, Exercise, Step, Target

EMPTY_BAR_LB = 45
# A warm-up closer than this to the set after it is not worth doing.
WARMUP_MIN_GAP_LB = 10
# (fraction of the target, reps)
WARMUPS = ((0.5, 8), (0.75, 4))
WARMUP_STEP_LB = 5

# Garmin's workout-service vocabulary, as the payloads it accepted on 2026-10-11 spell it.
_STRENGTH = {"sportTypeId": 5, "sportTypeKey": "strength_training"}
_NO_TARGET = {"workoutTargetTypeId": 1, "workoutTargetTypeKey": "no.target", "displayOrder": 1}
_INTERVAL = {"stepTypeId": 3, "stepTypeKey": "interval", "displayOrder": 3}
_REST = {"stepTypeId": 5, "stepTypeKey": "rest", "displayOrder": 5}
_REPEAT = {"stepTypeId": 6, "stepTypeKey": "repeat", "displayOrder": 6}
_BUTTON = {"conditionTypeId": 1, "conditionTypeKey": "lap.button", "displayOrder": 1}
_TIME = {"conditionTypeId": 2, "conditionTypeKey": "time", "displayOrder": 2}
_REPS = {"conditionTypeId": 10, "conditionTypeKey": "reps", "displayOrder": 10}
_ITERATIONS = {"conditionTypeId": 7, "conditionTypeKey": "iterations", "displayOrder": 7}


def _step(order: int, step_type: dict, condition: dict, value: float | None, **extra) -> dict:
    """An executable step. `value` None leaves the end condition open, as the button needs."""
    step = {
        "type": "ExecutableStepDTO",
        "stepOrder": order,
        "stepType": dict(step_type),
        "endCondition": {**condition, "displayable": True},
        "targetType": dict(_NO_TARGET),
        **extra,
    }
    if value is not None:
        step["endConditionValue"] = float(value)
    return step


@dataclass(frozen=True)
class Slot:
    position: int
    exercise: Exercise
    sets: int
    reps_min: int
    reps_max: int
    rest_kind: str  # "press" | "timed"
    rest_s: int
    warmup: bool
    open_last_set: bool


def fmt_lb(weight: float) -> str:
    return f"{weight:g} lb"


def warmup_weights(target_lb: float) -> list[tuple[float, int]]:
    """Lighter sets before the working ones, as (weight, reps). Never under the empty bar."""
    first, second = (
        (max(EMPTY_BAR_LB, round(target_lb * f / WARMUP_STEP_LB) * WARMUP_STEP_LB), reps)
        for f, reps in WARMUPS
    )
    chosen = [first]
    if target_lb - second[0] >= WARMUP_MIN_GAP_LB and second[0] - first[0] >= WARMUP_MIN_GAP_LB:
        chosen.append(second)
    if target_lb - first[0] < WARMUP_MIN_GAP_LB:
        chosen = chosen[1:]
    return chosen


def work_note(slot: Slot, target: Target, *, last_set: bool = False) -> str:
    reps = f"{slot.reps_min}-{slot.reps_max} reps"
    weight = None if target.shown_lb is None else fmt_lb(target.shown_lb)
    if last_set:
        return f"LAST SET{'' if weight is None else ', ' + weight}: as many as you can."

    if slot.exercise.weight_kind == BODYWEIGHT:
        note = f"{reps}."
    elif weight is None:
        note = f"Pick a weight where {slot.reps_max} is hard. {reps}."
    else:
        note = f"{weight}, {reps}."
    if target.last_reps:
        # Name the weight only when it differs from the one being asked for.
        other = target.last_weight_lb not in (None, target.shown_lb)
        at = f" at {fmt_lb(target.last_weight_lb)}" if other else ""
        note += f" Last: {target.last_reps}{at}."
    return note


class _Builder:
    """Hands out Garmin step orders and the watch's own step indices.

    The watch numbers steps as its FIT file lists them: a repeat step comes after the steps it
    repeats, so the children of a group take their indices first and the group takes the next.
    """

    def __init__(self) -> None:
        self.order = 0
        self.index = 0
        self.steps: list[dict] = []
        self.layout: list[Step] = []

    def _next_order(self) -> int:
        self.order += 1
        return self.order

    def _rest(self, slot: Slot) -> dict:
        if slot.rest_kind == "press":
            return _step(self._next_order(), _REST, _BUTTON, None)
        return _step(self._next_order(), _REST, _TIME, slot.rest_s)

    def _work(self, slot: Slot, reps: int | None, note: str) -> dict:
        """A working step. `reps` None ends on the button."""
        return _step(
            self._next_order(),
            _INTERVAL,
            _BUTTON if reps is None else _REPS,
            reps,
            category=slot.exercise.garmin_category,
            exerciseName=slot.exercise.garmin_exercise,
            description=note,
        )

    def _record(self, slot: Slot, role: str, sets: int, reps_max: int) -> None:
        self.layout.append(
            Step(
                index=self.index,
                slot=slot.position,
                exercise_id=slot.exercise.id,
                role=role,
                sets=sets,
                reps_max=reps_max,
            )
        )

    def single(self, slot: Slot, role: str, reps: int | None, note: str) -> None:
        """One set and its rest, as two flat steps."""
        self._record(slot, role, 1, slot.reps_max if reps is None else reps)
        self.steps += [self._work(slot, reps, note), self._rest(slot)]
        self.index += 2

    def group(self, slot: Slot, sets: int, note: str) -> None:
        """`sets` identical sets as one repeat group, so one skip passes over all of them."""
        group_order = self._next_order()
        children = [self._work(slot, slot.reps_max, note), self._rest(slot)]
        self._record(slot, "work", sets, slot.reps_max)
        self.steps.append(
            {
                "type": "RepeatGroupDTO",
                "stepOrder": group_order,
                "stepType": dict(_REPEAT),
                "numberOfIterations": sets,
                "endCondition": {**_ITERATIONS, "displayable": False},
                "endConditionValue": float(sets),
                "smartRepeat": False,
                "workoutSteps": children,
            }
        )
        self.index += 3  # the two children, then the repeat step itself


def build(name: str, slots: list[Slot], targets: dict[str, Target]) -> tuple[dict, list[Step]]:
    """The workout payload for Garmin and its layout."""
    builder = _Builder()
    for slot in slots:
        target = targets[slot.exercise.id]
        if slot.warmup and target.shown_lb is not None:
            for weight, reps in warmup_weights(target.shown_lb):
                builder.single(slot, "warmup", reps, f"WARM-UP: {fmt_lb(weight)} x {reps}.")

        grouped = slot.sets - 1 if slot.open_last_set else slot.sets
        if grouped == 1:
            builder.single(slot, "work", slot.reps_max, work_note(slot, target))
        elif grouped > 1:
            builder.group(slot, grouped, work_note(slot, target))
        if slot.open_last_set:
            builder.single(slot, "work", None, work_note(slot, target, last_set=True))

    payload = {
        "workoutName": name,
        "sportType": dict(_STRENGTH),
        "estimatedDurationInSecs": 0,
        "workoutSegments": [
            {"segmentOrder": 1, "sportType": dict(_STRENGTH), "workoutSteps": builder.steps}
        ],
    }
    return payload, builder.layout
