"""Strength extraction. Payloads are trimmed inline stand-ins in the shape Garmin sends."""

import pytest

from garmin_sync.strength import extract_session, is_strength

ACTIVITY = {
    "activityId": 24555510933,
    "activityName": "Push",
    "activityType": {"typeKey": "strength_training"},
    "startTimeGMT": "2026-09-30 14:32:03",
    "startTimeLocal": "2026-09-30 20:02:03",
    "timeZoneId": 165,
    "duration": 2196.788,
    "averageHR": 117.0,
    "maxHR": 149.0,
    "calories": 246.0,
    "workoutId": 1709350172,
}

DETAIL = {
    "timeZoneUnitDTO": {"timeZone": "Asia/Kolkata"},
    "summaryDTO": {"directWorkoutFeel": 75, "directWorkoutRpe": 30},
}


def _active(start, reps, weight, *, category="BENCH_PRESS", name=None, step=None, index=0):
    return {
        "setType": "ACTIVE",
        "startTime": start,
        "duration": 60.0,
        "repetitionCount": reps,
        "weight": weight,
        "wktStepIndex": step,
        "messageIndex": index,
        "exercises": [
            {"category": category, "name": name, "probability": 99.6},
            {"category": "SHOULDER_PRESS", "name": None, "probability": 0.4},
        ],
    }


def _rest(duration, *, index=0):
    return {
        "setType": "REST",
        "startTime": "2026-09-30T14:33:03.0",
        "duration": duration,
        "repetitionCount": None,
        "weight": None,
        "wktStepIndex": None,
        "messageIndex": index,
        "exercises": [],
    }


def _sets(*rows):
    return {"activityId": ACTIVITY["activityId"], "exerciseSets": list(rows)}


def test_only_strength_training_counts_as_strength():
    assert is_strength(ACTIVITY)
    assert not is_strength({"activityType": {"typeKey": "pickleball"}})
    assert not is_strength({})


def test_session_row_carries_the_list_record_and_the_self_evaluation():
    session, _ = extract_session(ACTIVITY, _sets(), DETAIL)

    assert session.activity_id == 24555510933
    assert session.logical_date == "2026-09-30"
    assert session.start_gmt == "2026-09-30T14:32:03+00:00"
    assert session.start_local == "2026-09-30T20:02:03"
    assert session.time_zone == "Asia/Kolkata"
    assert session.garmin_workout_id == 1709350172
    assert (session.feel, session.effort) == (75, 30)
    assert session.source == "garmin"


def test_logical_date_comes_from_the_gmt_start_not_the_watch_clock():
    # 02:00 on 10-02 by the watch (IST) is still the evening of 10-01 in Toronto.
    activity = {
        **ACTIVITY,
        "startTimeGMT": "2026-10-01 20:30:00",
        "startTimeLocal": "2026-10-02 02:00:00",
    }
    session, _ = extract_session(activity, _sets(), DETAIL)

    assert session.logical_date == "2026-10-01"


def test_a_freestyle_session_has_no_workout_and_no_self_evaluation():
    session, _ = extract_session({**ACTIVITY, "workoutId": None}, _sets(), {"summaryDTO": {}})

    assert session.garmin_workout_id is None
    assert session.feel is None  # unanswered -> NULL, never 0
    assert session.effort is None
    assert session.time_zone is None


def test_a_set_takes_garmins_top_label_and_its_workout_step():
    _, sets = extract_session(
        ACTIVITY,
        _sets(_active("2026-09-30T14:32:03.0", 12, 22687.0, name="DUMBBELL_BENCH_PRESS", step=0)),
        DETAIL,
    )

    (one,) = sets
    assert one.start_gmt == "2026-09-30T14:32:03+00:00"
    assert (one.reps, one.weight_g) == (12, 22687.0)
    assert (one.garmin_category, one.garmin_exercise) == ("BENCH_PRESS", "DUMBBELL_BENCH_PRESS")
    assert one.garmin_probability == 99.6
    assert one.wkt_step_index == 0


def test_rest_rows_fold_into_the_set_before_them():
    _, sets = extract_session(
        ACTIVITY,
        _sets(
            _active("2026-09-30T14:32:03.0", 12, 9062.0),
            _rest(150.0),
            _active("2026-09-30T14:36:35.0", 10, 9062.0),
            _rest(120.0),
            _rest(10.5),
            _active("2026-09-30T14:40:15.0", 8, 9062.0),
            _rest(11.0),
        ),
        DETAIL,
    )

    assert [s.rest_after_s for s in sets] == [150.0, 130.5, None]


@pytest.mark.parametrize("weight", [None, 0, 0.0, -1.0])
def test_every_way_garmin_spells_no_load_is_stored_as_null(weight):
    _, sets = extract_session(ACTIVITY, _sets(_active("2026-09-30T14:32:03.0", 10, weight)), DETAIL)

    assert sets[0].weight_g is None


@pytest.mark.parametrize("reps", [None, 0])
def test_no_reps_is_null_not_zero(reps):
    row = _active("2026-09-30T14:32:03.0", reps, 100.0)
    _, sets = extract_session(ACTIVITY, _sets(row), DETAIL)

    assert sets[0].reps is None


def test_a_session_edited_in_garmin_connect_still_extracts():
    """An edit nulls messageIndex on every row; nothing here may depend on it."""
    _, sets = extract_session(
        ACTIVITY,
        _sets(
            _active("2026-09-30T14:32:03.0", 12, 9062.0, index=None),
            _rest(150.0, index=None),
            _active("2026-09-30T14:36:35.0", 10, 9062.0, index=None),
        ),
        DETAIL,
    )

    assert [s.reps for s in sets] == [12, 10]


def test_a_set_added_in_the_app_keys_on_its_wall_clock_start():
    added = {
        **_active("2026-10-10T17:50:57.554", None, None, category="WARM_UP", name="STRETCH_ABS"),
        "messageIndex": None,
    }
    _, sets = extract_session(
        ACTIVITY, _sets(_active("2026-09-30T14:32:03.0", 12, 9062.0), _rest(11.0), added), DETAIL
    )

    assert sets[1].start_gmt == "2026-10-10T17:50:57.554000+00:00"
    assert sets[1].reps is None
    assert sets[1].weight_g is None


def test_an_undetected_exercise_keeps_garmins_unknown_label():
    _, sets = extract_session(
        ACTIVITY, _sets(_active("2026-09-30T14:32:03.0", 12, 0.0, category="UNKNOWN")), DETAIL
    )

    assert sets[0].garmin_category == "UNKNOWN"
    assert sets[0].garmin_exercise is None


def test_a_set_with_no_candidates_has_no_label():
    row = {**_active("2026-09-30T14:32:03.0", 12, 100.0), "exercises": []}
    _, sets = extract_session(ACTIVITY, _sets(row), DETAIL)

    assert sets[0].garmin_category is None
    assert sets[0].garmin_probability is None


def test_a_working_set_without_a_start_time_cannot_be_keyed():
    with pytest.raises(ValueError, match="no startTime"):
        extract_session(ACTIVITY, _sets(_active(None, 12, 100.0)), DETAIL)


def test_two_working_sets_sharing_a_start_time_are_rejected():
    twice = _active("2026-09-30T14:32:03.0", 12, 100.0)
    with pytest.raises(ValueError, match="share a startTime"):
        extract_session(ACTIVITY, _sets(twice, _rest(60.0), twice), DETAIL)
