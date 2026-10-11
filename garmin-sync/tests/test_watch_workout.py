"""The workout sent to the watch, and the layout recorded beside it."""

from garmin_sync.targets import Exercise, Target
from garmin_sync.watch_workout import Slot, build, warmup_weights, work_note

BENCH = Exercise("bench", "Barbell bench press", "BENCH_PRESS", "BARBELL_BENCH_PRESS", "added", 5)
ROW = Exercise("row", "Seated cable row", "ROW", "SEATED_CABLE_ROW", "added", 5)
CURL = Exercise("curl", "Barbell curl", "CURL", "BARBELL_BICEPS_CURL", "added", 5)
PULL_UP = Exercise("pull_up", "Pull-up", "PULL_UP", "PULL_UP", "bodyweight", 5)


def slot(exercise, position=0, *, sets=3, reps=(6, 10), rest="timed", warmup=False, open_last=False):  # noqa: E501
    return Slot(position, exercise, sets, reps[0], reps[1], rest, 120, warmup, open_last)


def target(exercise, shown=None, last_reps=None, last_weight=None):
    return Target(
        exercise.id,
        base_lb=shown,
        shown_lb=shown,
        last_reps=last_reps,
        last_weight_lb=shown if last_weight is None else last_weight,
    )


def flat(payload):
    """Leaf steps in Garmin's order, with the group's repeat count on each child."""
    out = []
    for step in payload["workoutSegments"][0]["workoutSteps"]:
        if step["type"] == "RepeatGroupDTO":
            out += [(c, step["numberOfIterations"]) for c in step["workoutSteps"]]
        else:
            out.append((step, 1))
    return out


class TestWarmups:
    def test_two_warm_ups_when_there_is_room(self):
        assert warmup_weights(110) == [(55, 8), (80, 4)]

    def test_never_under_the_empty_bar_and_the_crowded_one_is_dropped(self):
        assert warmup_weights(70) == [(45, 8)]

    def test_none_when_the_target_is_close_to_the_bar(self):
        assert warmup_weights(50) == []

    def test_a_heavy_target_keeps_both(self):
        assert warmup_weights(200) == [(100, 8), (150, 4)]


class TestNotes:
    def test_weight_range_and_last_time(self):
        s = slot(BENCH)
        assert work_note(s, target(BENCH, 70, "9/8/7")) == "70 lb, 6-10 reps. Last: 9/8/7."

    def test_last_time_names_its_weight_when_it_was_a_different_one(self):
        note = work_note(slot(BENCH), target(BENCH, 70, "10/9/8", last_weight=90))
        assert note == "70 lb, 6-10 reps. Last: 10/9/8 at 90 lb."

    def test_the_open_last_set_with_no_weight_yet(self):
        assert work_note(slot(ROW), target(ROW), last_set=True) == (
            "LAST SET: as many as you can."
        )

    def test_a_half_pound_weight_is_shown_as_it_is(self):
        assert work_note(slot(BENCH), target(BENCH, 12.5)).startswith("12.5 lb,")

    def test_no_target_yet_asks_for_a_weight(self):
        assert work_note(slot(ROW, reps=(8, 12)), target(ROW)) == (
            "Pick a weight where 12 is hard. 8-12 reps."
        )

    def test_the_open_last_set(self):
        assert work_note(slot(CURL), target(CURL, 25, "12/11"), last_set=True) == (
            "LAST SET, 25 lb: as many as you can."
        )

    def test_a_bodyweight_exercise_has_no_weight(self):
        assert work_note(slot(PULL_UP, reps=(5, 8)), target(PULL_UP)) == "5-8 reps."


class TestBuild:
    def test_a_plain_slot_is_one_repeat_group_at_the_top_of_the_range(self):
        slots = [slot(ROW, reps=(8, 12))]
        payload, layout = build("Life Hub Upper", slots, {"row": target(ROW, 70)})

        assert payload["workoutName"] == "Life Hub Upper"
        (group,) = payload["workoutSegments"][0]["workoutSteps"]
        work, rest = group["workoutSteps"]
        assert group["numberOfIterations"] == 3
        assert (work["category"], work["exerciseName"]) == ("ROW", "SEATED_CABLE_ROW")
        assert (work["endCondition"]["conditionTypeKey"], work["endConditionValue"]) == ("reps", 12)
        assert work["description"] == "70 lb, 8-12 reps."
        assert rest["endCondition"]["conditionTypeKey"] == "time"
        assert rest["endConditionValue"] == 120
        assert [(s.index, s.role, s.sets, s.reps_max) for s in layout] == [(0, "work", 3, 12)]

    def test_step_orders_are_unique_and_run_in_sequence(self):
        payload, _ = build(
            "x",
            [slot(BENCH, 0, warmup=True, rest="press"), slot(CURL, 1, sets=2, open_last=True)],
            {"bench": target(BENCH, 110), "curl": target(CURL, 25)},
        )
        orders = []
        for step in payload["workoutSegments"][0]["workoutSteps"]:
            orders.append(step["stepOrder"])
            orders += [c["stepOrder"] for c in step.get("workoutSteps", [])]
        assert orders == list(range(1, len(orders) + 1))

    def test_a_press_slot_waits_on_the_button_between_every_set(self):
        payload, _ = build("x", [slot(BENCH, rest="press")], {"bench": target(BENCH, 70)})
        rests = [s for s, _n in flat(payload) if s["stepType"]["stepTypeKey"] == "rest"]

        assert [r["endCondition"]["conditionTypeKey"] for r in rests] == ["lap.button"]
        assert "endConditionValue" not in rests[0]

    def test_warm_ups_come_first_and_the_layout_marks_them(self):
        payload, layout = build(
            "x", [slot(BENCH, warmup=True, rest="press")], {"bench": target(BENCH, 110)}
        )
        notes = [s["description"] for s, _n in flat(payload) if "description" in s]

        assert notes == ["WARM-UP: 55 lb x 8.", "WARM-UP: 80 lb x 4.", "110 lb, 6-10 reps."]
        assert [(s.index, s.role, s.sets) for s in layout] == [
            (0, "warmup", 1),
            (2, "warmup", 1),
            (4, "work", 3),
        ]

    def test_no_warm_ups_without_a_weight_to_base_them_on(self):
        _, layout = build("x", [slot(BENCH, warmup=True)], {"bench": target(BENCH)})
        assert [s.role for s in layout] == ["work"]

    def test_an_open_last_set_ends_on_the_button_and_counts_as_work(self):
        payload, layout = build(
            "x", [slot(CURL, sets=3, reps=(10, 15), open_last=True)], {"curl": target(CURL, 25)}
        )
        leaves = flat(payload)
        last_work = [s for s, _n in leaves if s["stepType"]["stepTypeKey"] == "interval"][-1]

        assert [n for _s, n in leaves] == [2, 2, 1, 1]
        assert last_work["endCondition"]["conditionTypeKey"] == "lap.button"
        assert last_work["description"] == "LAST SET, 25 lb: as many as you can."
        assert [(s.index, s.sets, s.reps_max) for s in layout] == [(0, 2, 15), (3, 1, 15)]
        assert sum(s.sets for s in layout) == 3

    def test_two_sets_with_an_open_last_one_need_no_group(self):
        payload, layout = build(
            "x", [slot(CURL, sets=2, open_last=True)], {"curl": target(CURL, 25)}
        )
        top_level = payload["workoutSegments"][0]["workoutSteps"]
        assert all(s["type"] != "RepeatGroupDTO" for s in top_level)
        assert [s.index for s in layout] == [0, 2]

    def test_indices_follow_the_watch_a_repeat_step_comes_after_its_children(self):
        """Checked against the 2026-09-30 session: groups of work+rest sit at 0, 3, 6, 9."""
        slots = [slot(BENCH, 0), slot(ROW, 1), slot(CURL, 2), slot(PULL_UP, 3)]
        targets = {e.id: target(e, 50) for e in (BENCH, ROW, CURL, PULL_UP)}
        _, layout = build("x", slots, targets)

        assert [(s.index, s.slot) for s in layout] == [(0, 0), (3, 1), (6, 2), (9, 3)]

    def test_no_weight_is_put_on_a_step(self):
        payload, _ = build("x", [slot(BENCH)], {"bench": target(BENCH, 70)})
        assert all("weightValue" not in s for s, _n in flat(payload))
