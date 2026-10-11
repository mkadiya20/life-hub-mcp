"""The target rule, one case at a time, then the replay over sessions."""

from datetime import UTC, datetime, timedelta

import pytest

from garmin_sync import targets as t
from garmin_sync.targets import (
    Exercise,
    Override,
    Session,
    SetRec,
    Step,
    Target,
    Version,
    apply_result,
    replay,
    shown_weight,
)

LB = t.GRAMS_PER_LB
T0 = datetime(2026, 11, 1, 15, 0, tzinfo=UTC)
UPPER = 111

BENCH = Exercise("bench", "Barbell bench press", "BENCH_PRESS", "BARBELL_BENCH_PRESS", "added", 5)
DB_BENCH = Exercise("db_bench", "Dumbbell bench", "BENCH_PRESS", "DUMBBELL_BENCH_PRESS", "added", 5)
PULL_UP = Exercise("pull_up", "Pull-up", "PULL_UP", "PULL_UP", "bodyweight", 5)
DIP = Exercise("dip", "Assisted dip", "TRICEPS_EXTENSION", "BODY_WEIGHT_DIP", "assisted", 5)
EXERCISES = {e.id: e for e in (BENCH, DB_BENCH, PULL_UP, DIP)}

# A layout with a warm-up at index 0 and three working bench sets as a repeat group at index 2.
LAYOUT = (
    Step(index=0, slot=0, exercise_id="bench", role="warmup", sets=1, reps_max=8),
    Step(index=2, slot=0, exercise_id="bench", role="work", sets=3, reps_max=10),
)
VERSION = Version(UPPER, T0 - timedelta(days=30), LAYOUT)


def a_set(reps, lb, *, ex=BENCH, step=2, n=0):
    return SetRec(
        start=f"{n:04d}",
        reps=reps,
        weight_g=None if lb is None else lb * LB,
        garmin_category=ex.garmin_category,
        garmin_exercise=ex.garmin_exercise,
        wkt_step_index=step,
    )


def sets_of(*pairs, ex=BENCH, step=2):
    return [a_set(r, w, ex=ex, step=step, n=i) for i, (r, w) in enumerate(pairs)]


def session(sets, *, day=0, workout=UPPER, reviewed=False, activity=None):
    return Session(
        activity_id=activity if activity is not None else 1000 + day,
        start=T0 + timedelta(days=day),
        garmin_workout_id=workout,
        reviewed=reviewed,
        sets=tuple(sets),
    )


def result(base, pairs, *, exercise=BENCH, planned=3, reps_max=10):
    target = Target(exercise_id=exercise.id, base_lb=base)
    apply_result(target, exercise, session([]), sets_of(*pairs, ex=exercise), planned, reps_max)
    return target


class TestTheRule:
    def test_every_set_at_the_top_of_the_range_adds_one_step(self):
        got = result(90, [(10, 90), (10, 90), (10, 90)])
        assert (got.base_lb, got.reason, got.flagged) == (95, t.TOP_OF_RANGE, False)

    def test_one_set_short_of_the_top_holds_the_weight(self):
        got = result(90, [(10, 90), (10, 90), (9, 90)])
        assert (got.base_lb, got.reason) == (90, t.BUILDING)
        assert got.last_reps == "10/10/9"

    def test_fewer_sets_than_planned_is_not_the_top_of_the_range(self):
        assert result(90, [(10, 90), (10, 90)]).base_lb == 90

    def test_a_different_weight_within_reason_becomes_the_base(self):
        got = result(90, [(8, 100), (7, 100), (6, 100)])
        assert (got.base_lb, got.reason) == (100, t.CHANGED_WEIGHT)

    def test_a_lighter_restart_ends_the_moment_its_reps_are_met(self):
        """70 against a base of 90, every rep done: back to 90, not up to 75."""
        assert result(90, [(10, 70), (10, 70), (10, 70)]).base_lb == 90

    def test_a_lighter_restart_that_falls_short_becomes_the_base(self):
        assert result(90, [(10, 70), (8, 70), (7, 70)]).base_lb == 70

    def test_a_heavier_weight_at_the_top_steps_up_from_there(self):
        assert result(90, [(10, 100), (10, 100), (10, 100)]).base_lb == 105

    def test_a_missing_weight_changes_nothing_and_is_flagged(self):
        got = result(90, [(10, None), (10, 90), (10, 90)])
        assert (got.base_lb, got.reason, got.flagged) == (90, t.MISSING_WEIGHT, True)

    def test_a_weight_far_from_the_base_changes_nothing_and_is_flagged(self):
        """Dumbbells recorded under the barbell step."""
        got = result(90, [(10, 40), (10, 40), (10, 40)])
        assert (got.base_lb, got.reason, got.flagged) == (90, t.FAR_FROM_TARGET, True)

    def test_the_band_is_thirty_percent_either_way(self):
        assert result(100, [(8, 70), (8, 70), (8, 70)]).base_lb == 70
        assert result(100, [(8, 65), (8, 65), (8, 65)]).flagged is True
        assert result(100, [(8, 130), (8, 130), (8, 130)]).base_lb == 130

    def test_a_skipped_exercise_changes_nothing_at_all(self):
        got = result(90, [(None, None), (None, None), (None, None)])
        assert (got.base_lb, got.reason, got.last_done) == (90, t.NO_DATA, None)

    def test_an_unfinished_exercise_holds_the_weight(self):
        got = result(90, [(10, 90), (10, 90), (None, None)])
        assert (got.base_lb, got.reason, got.flagged) == (90, t.NOT_FINISHED, False)
        assert got.last_done is not None

    def test_the_first_session_with_no_base_sets_it(self):
        assert result(None, [(12, 150), (10, 150), (9, 150)]).base_lb == 150
        assert result(None, [(10, 150), (10, 150), (10, 150)]).base_lb == 155

    def test_the_working_weight_is_the_one_most_sets_used(self):
        """A lighter first set does not drag the base down or count as the top."""
        got = result(90, [(10, 80), (10, 90), (10, 90)])
        assert (got.base_lb, got.reason) == (90, t.BUILDING)

    def test_the_watchs_gram_rounding_does_not_look_like_a_change(self):
        target = Target(exercise_id="bench", base_lb=20)
        sets = [
            SetRec(str(i), 8, 9062.0, "BENCH_PRESS", "BARBELL_BENCH_PRESS", 2) for i in range(3)
        ]
        apply_result(target, BENCH, session([]), sets, 3, 10)
        assert (target.base_lb, target.reason) == (20, t.BUILDING)

    def test_a_bodyweight_exercise_gets_no_weight_and_no_flag(self):
        got = result(None, [(8, None), (7, None), (6, None)], exercise=PULL_UP)
        assert (got.base_lb, got.flagged, got.last_reps) == (None, False, "8/7/6")

    def test_an_assisted_exercise_progresses_by_taking_help_away(self):
        assert result(30, [(10, 30), (10, 30), (10, 30)], exercise=DIP).base_lb == 25
        assert result(30, [(10, 30), (9, 30), (8, 30)], exercise=DIP).base_lb == 30


class TestShownWeight:
    def shown(self, base, days, exercise=BENCH):
        target = Target(exercise.id, base_lb=base, last_done=T0 - timedelta(days=days))
        return shown_weight(target, exercise, T0)

    @pytest.mark.parametrize(
        ("days", "expected"), [(0, 90), (9, 90), (10, 80), (27, 80), (28, 70), (90, 70)]
    )
    def test_time_away_lightens_the_weight_shown(self, days, expected):
        assert self.shown(90, days) == expected

    def test_the_agreed_starting_weights(self):
        """Last working weight, four weeks or more away, rounded to 5 lb."""
        starts = {90: 70, 140: 110, 50: 40, 88: 70, 60: 50, 30: 25, 100: 80, 70: 55, 10: 10}
        assert {base: self.shown(base, 40) for base in starts} == starts

    def test_no_base_shows_nothing(self):
        assert shown_weight(Target("bench"), BENCH, T0) is None

    def test_an_override_never_done_shows_as_set(self):
        assert shown_weight(Target("bench", base_lb=85), BENCH, T0) == 85

    def test_time_away_adds_help_on_an_assisted_exercise(self):
        assert self.shown(30, 40, DIP) == 35


class TestReplay:
    def run(self, sessions, overrides=(), versions=(VERSION,)):
        return replay(EXERCISES, list(sessions), list(versions), list(overrides))

    def test_history_gives_the_starting_base(self):
        """A reviewed session done with no workout behind it: its working weight is adopted."""
        past = session(
            sets_of((12, 80), (10, 90), (9, 90), (8, 90), step=None),
            day=-40,
            workout=None,
            reviewed=True,
        )
        bench = self.run([past])["bench"]
        assert (bench.base_lb, bench.reason) == (90, t.HISTORY)
        # The lighter first set is left out of what was done last.
        assert (bench.last_reps, bench.last_weight_lb) == ("10/9/8", 90)

    def test_an_unreviewed_guess_is_not_history(self):
        past = session(sets_of((10, 90), step=None), day=-40, workout=None)
        assert self.run([past])["bench"].base_lb is None

    def test_sessions_fold_in_order_of_time_whatever_order_they_arrive_in(self):
        first = session(sets_of((10, 90), (10, 90), (10, 90)), day=1)
        second = session(sets_of((8, 95), (7, 95), (6, 95)), day=3)
        assert self.run([second, first])["bench"].base_lb == 95
        assert self.run([second, first])["bench"].activity_id == second.activity_id

    def test_running_twice_gives_the_same_answer(self):
        sessions = [session(sets_of((10, 90), (10, 90), (10, 90)), day=1)]
        assert self.run(sessions) == self.run(sessions)

    def test_warm_up_sets_never_count(self):
        warm = sets_of((8, 45), step=0)
        work = sets_of((10, 90), (10, 90), (10, 90))
        bench = self.run([session(warm + work, day=1)])["bench"]
        assert (bench.base_lb, bench.last_reps) == (95, "10/10/10")

    def test_a_set_added_by_hand_to_a_workout_session_does_not_count(self):
        work = sets_of((10, 90), (10, 90), (9, 90))
        extra = [a_set(10, 90, step=None, n=9)]
        assert self.run([session(work + extra, day=1, reviewed=True)])["bench"].last_reps == (
            "10/10/9"
        )

    def test_a_flag_clears_when_a_review_fixes_the_session(self):
        """The same session, before and after its missing weight is filled in."""
        before = session(sets_of((10, None), (10, 90), (10, 90)), day=1)
        after = session(sets_of((10, 90), (10, 90), (10, 90)), day=1, reviewed=True)
        history = session(sets_of((9, 90), step=None), day=-5, workout=None, reviewed=True)

        assert self.run([history, before])["bench"].flagged is True
        fixed = self.run([history, after])["bench"]
        assert (fixed.flagged, fixed.base_lb) == (False, 95)

    def test_a_swap_corrected_by_review_counts_for_the_exercise_actually_done(self):
        history = session(sets_of((9, 90), step=None), day=-5, workout=None, reviewed=True)
        swapped = session(
            sets_of((10, 40), (10, 40), (10, 40), ex=DB_BENCH), day=1, reviewed=True
        )
        got = self.run([history, swapped])

        assert (got["bench"].base_lb, got["bench"].flagged) == (90, False)
        assert (got["db_bench"].base_lb, got["db_bench"].reason) == (45, t.TOP_OF_RANGE)

    def test_a_later_good_session_clears_an_earlier_flag(self):
        history = session(sets_of((9, 90), step=None), day=-5, workout=None, reviewed=True)
        bad = session(sets_of((10, 40), (10, 40), (10, 40)), day=1)
        good = session(sets_of((10, 90), (9, 90), (8, 90)), day=3)
        bench = self.run([history, bad, good])["bench"]
        assert (bench.flagged, bench.base_lb) == (False, 90)

    def test_an_override_is_an_event_in_time(self):
        early = session(sets_of((8, 90), (8, 90), (8, 90)), day=1)
        late = session(sets_of((10, 85), (10, 85), (10, 85)), day=5)
        override = Override("bench", 85, T0 + timedelta(days=2))

        assert self.run([early], [override])["bench"].reason == t.MANUAL
        assert self.run([early], [override])["bench"].base_lb == 85
        assert self.run([early, late], [override])["bench"].base_lb == 90

    def test_a_session_is_read_against_the_layout_published_before_it(self):
        """A later layout moved the working sets to another index and asks for four."""
        newer = Version(
            UPPER,
            T0 + timedelta(days=2),
            (Step(index=5, slot=0, exercise_id="bench", role="work", sets=4, reps_max=10),),
        )
        old_layout = session(sets_of((10, 90), (10, 90), (10, 90)), day=1)
        new_layout = session(sets_of((10, 95), (10, 95), (10, 95), step=5), day=3)

        bench = self.run([old_layout, new_layout], versions=(VERSION, newer))["bench"]
        assert (bench.base_lb, bench.reason) == (95, t.BUILDING)

    def test_a_watch_still_on_the_older_layout_is_matched_to_it(self):
        newer = Version(
            UPPER,
            T0,
            (Step(index=5, slot=0, exercise_id="bench", role="work", sets=4, reps_max=10),),
        )
        stale_watch = session(sets_of((10, 90), (10, 90), (10, 90)), day=1)
        assert self.run([stale_watch], versions=(VERSION, newer))["bench"].base_lb == 95

    def test_a_session_matching_no_layout_changes_nothing_and_is_flagged(self):
        history = session(sets_of((9, 90), step=None), day=-5, workout=None, reviewed=True)
        odd = session(sets_of((10, 90), (10, 90), (10, 90), step=7), day=1)
        bench = self.run([history, odd])["bench"]
        assert (bench.base_lb, bench.reason, bench.flagged) == (90, t.UNMATCHED, True)

    def test_an_unreviewed_set_whose_label_disagrees_with_its_step_fails_the_match(self):
        odd = session(sets_of((10, 40), (10, 40), (10, 40), ex=DB_BENCH), day=1)
        got = self.run([odd])
        assert got["db_bench"].flagged is True
        assert got["bench"].base_lb is None

    def test_every_exercise_has_a_target_even_with_no_data(self):
        got = self.run([])
        assert set(got) == set(EXERCISES)
        assert got["bench"].reason == t.NO_DATA
