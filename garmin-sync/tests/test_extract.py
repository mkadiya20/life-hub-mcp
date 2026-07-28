"""Extraction + missing-night handling.

The "full night" fixture is a real captured payload (samples/sleep-2026-07-25.json) when
present; otherwise a trimmed inline stand-in with the same shape, so the suite runs even
though samples/ is gitignored.
"""

import json
from pathlib import Path

import pytest

from garmin_sync.extract import extract_sleep_row

SAMPLE = Path(__file__).resolve().parents[1] / "samples" / "sleep-2026-07-25.json"

INLINE_NIGHT = {
    "restingHeartRate": 48,
    "avgOvernightHrv": 61.0,
    "restlessMomentsCount": 32,
    "bodyBatteryChange": 68,
    "dailySleepDTO": {
        "calendarDate": "2026-07-25",
        "sleepStartTimestampGMT": 1784960889000,
        "sleepEndTimestampGMT": 1784988069000,
        "sleepTimeSeconds": 26700,
        "deepSleepSeconds": 7140,
        "lightSleepSeconds": 13800,
        "remSleepSeconds": 5760,
        "awakeSleepSeconds": 480,
        "unmeasurableSleepSeconds": 0,
        "averageRespirationValue": 14.0,
        "avgSleepStress": 15.0,
        "averageSpO2Value": 98.0,
        "lowestSpO2Value": 86,
        "awakeCount": 0,
        "avgHeartRate": 56.0,
        "sleepWindowConfirmed": True,
        "sleepWindowConfirmationType": "enhanced_confirmed_final",
        "sleepScoreFeedback": "POSITIVE_OPTIMAL_STRUCTURE",
        "sleepNeed": {"baseline": 480, "actual": 540, "feedback": "HIGHLY_INCREASED"},
        "sleepScores": {
            "overall": {"value": 92, "qualifierKey": "EXCELLENT"},
            "deepPercentage": {"value": 27},
            "remPercentage": {"value": 22},
            "lightPercentage": {"value": 52},
        },
    },
}

# get_hrv_data response shape — baseline null / status ONBOARDING during the ~3-week onboarding.
INLINE_HRV = {
    "hrvSummary": {
        "calendarDate": "2026-07-25",
        "weeklyAvg": 65,
        "lastNightAvg": 61,
        "baseline": None,
        "status": "NONE",
    },
}


def _full_night() -> dict:
    if SAMPLE.exists():
        return json.loads(SAMPLE.read_text())
    return INLINE_NIGHT


def test_full_night_extracts_expected_summary():
    row = extract_sleep_row(_full_night())
    assert row is not None
    assert row.logical_date == "2026-07-25"
    assert row.garmin_calendar_date == "2026-07-25"
    assert row.total_sleep_s == 26700
    assert row.deep_s == 7140
    assert row.sleep_score == 92
    assert row.resting_hr == 48          # from the ROOT, not the DTO
    assert row.avg_hr == 56.0            # from the DTO
    assert row.avg_overnight_hrv == 61.0
    assert row.score_feedback == "POSITIVE_OPTIMAL_STRUCTURE"
    assert row.source == "garmin"


def test_melatonin_is_always_none_from_garmin():
    row = extract_sleep_row(_full_night())
    assert row is not None
    assert row.melatonin_mg is None


def test_seconds_are_integers():
    row = extract_sleep_row(_full_night())
    assert isinstance(row.total_sleep_s, int)
    assert isinstance(row.deep_s, int)


@pytest.mark.parametrize("payload", [None, {}, {"dailySleepDTO": {}}])
def test_missing_night_returns_none(payload):
    assert extract_sleep_row(payload) is None


def test_all_nighter_no_main_block_returns_none():
    # A DTO present but with zero sleep time / no end timestamp is a missing night.
    payload = {"dailySleepDTO": {"calendarDate": "2026-07-25", "sleepTimeSeconds": 0}}
    assert extract_sleep_row(payload) is None


def test_absent_field_is_none_not_zero():
    # Valid main block, but SpO2 / HRV genuinely absent for the night -> None, never 0.
    night = json.loads(json.dumps(INLINE_NIGHT))
    del night["avgOvernightHrv"]
    del night["dailySleepDTO"]["averageSpO2Value"]
    row = extract_sleep_row(night)
    assert row is not None
    assert row.avg_overnight_hrv is None
    assert row.avg_spo2 is None
    # a present field is still populated
    assert row.total_sleep_s == 26700


def test_expanded_summary_fields():
    row = extract_sleep_row(_full_night())
    assert row is not None
    # data-quality / finality
    assert row.sleep_window_confirmed == 1  # stored as 0/1, not the JSON bool
    assert row.sleep_window_confirmation_type == "enhanced_confirmed_final"
    assert row.unmeasurable_sleep_s == 0
    # sleepNeed recovery model
    assert row.sleep_need_baseline == 480
    assert row.sleep_need_actual == 540
    assert row.sleep_need_feedback == "HIGHLY_INCREASED"
    # stage percentages
    assert row.deep_pct == 27
    assert row.rem_pct == 22
    assert row.light_pct == 52
    # derived bedtime offset (2:28am onset -> 508 min after prior 6pm)
    assert round(row.bedtime_offset_min) == 508


def test_confirmed_flag_absent_is_none_not_zero():
    # A genuinely-absent bool must be None, never coerced to 0.
    night = json.loads(json.dumps(INLINE_NIGHT))
    del night["dailySleepDTO"]["sleepWindowConfirmed"]
    row = extract_sleep_row(night)
    assert row is not None
    assert row.sleep_window_confirmed is None


def test_hrv_payload_populates_hrv_columns():
    row = extract_sleep_row(INLINE_NIGHT, hrv=INLINE_HRV)
    assert row is not None
    assert row.hrv_weekly_avg == 65
    assert row.hrv_baseline is None       # null pre-onboarding -> NULL, not 0
    assert row.hrv_status == "NONE"


def test_no_hrv_payload_leaves_hrv_columns_none():
    row = extract_sleep_row(INLINE_NIGHT, hrv=None)
    assert row is not None
    assert row.hrv_baseline is None
    assert row.hrv_weekly_avg is None
    assert row.hrv_status is None
