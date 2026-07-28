"""Extract the nightly summary from a get_sleep_data response into a typed SleepRow.

No main block -> None (missing night, no row). Absent field -> None (NULL), never 0.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import datetime, timezone

from .logical_date import (
    bedtime_offset_min,
    epoch_ms_to_iso_local,
    epoch_ms_to_iso_utc,
    wake_logical_date,
)


@dataclass(frozen=True)
class SleepRow:
    logical_date: str
    garmin_calendar_date: str
    sleep_start_gmt: str | None
    sleep_end_gmt: str | None
    sleep_start_local: str | None
    sleep_end_local: str | None
    total_sleep_s: int | None
    deep_s: int | None
    light_s: int | None
    rem_s: int | None
    awake_s: int | None
    sleep_score: int | None
    score_feedback: str | None
    resting_hr: int | None
    avg_hr: float | None
    avg_overnight_hrv: float | None
    avg_respiration: float | None
    avg_sleep_stress: float | None
    avg_spo2: float | None
    lowest_spo2: int | None
    restless_moments: int | None
    awake_count: int | None
    body_battery_change: int | None
    sleep_window_confirmed: int | None
    sleep_window_confirmation_type: str | None
    unmeasurable_sleep_s: int | None
    sleep_need_baseline: int | None
    sleep_need_actual: int | None
    sleep_need_feedback: str | None
    deep_pct: float | None
    rem_pct: float | None
    light_pct: float | None
    bedtime_offset_min: float | None
    hrv_baseline: float | None
    hrv_weekly_avg: float | None
    hrv_status: str | None
    melatonin_mg: float | None
    logged_at: str
    source: str

    def as_dict(self) -> dict[str, object]:
        return asdict(self)


def _has_main_block(dto: dict) -> bool:
    end = dto.get("sleepEndTimestampGMT")
    total = dto.get("sleepTimeSeconds")
    return isinstance(end, int) and isinstance(total, (int, float)) and total > 0


def _as_int(v: object) -> int | None:
    return int(v) if isinstance(v, (int, float)) else None


def _as_float(v: object) -> float | None:
    return float(v) if isinstance(v, (int, float)) else None


def _as_bool_int(v: object) -> int | None:
    return int(v) if isinstance(v, bool) else None


def _pct(scores: dict, key: str) -> float | None:
    return _as_float((scores.get(key) or {}).get("value"))


def _hrv_summary(hrv: dict | None) -> dict:
    return (hrv or {}).get("hrvSummary") or {}


def extract_sleep_row(raw: dict | None, hrv: dict | None = None) -> SleepRow | None:
    """Build a SleepRow, or None for a missing night. `hrv` is the optional get_hrv_data JSON."""
    if not raw:
        return None
    dto = raw.get("dailySleepDTO") or {}
    if not _has_main_block(dto):
        return None

    end_gmt_ms = dto["sleepEndTimestampGMT"]
    start_gmt_ms = dto.get("sleepStartTimestampGMT")
    logical_date = wake_logical_date(end_gmt_ms)

    scores = dto.get("sleepScores") or {}
    overall = scores.get("overall") or {}
    need = dto.get("sleepNeed") or {}
    hrv_summary = _hrv_summary(hrv)

    return SleepRow(
        logical_date=logical_date,
        garmin_calendar_date=dto.get("calendarDate"),
        sleep_start_gmt=epoch_ms_to_iso_utc(dto.get("sleepStartTimestampGMT")),
        sleep_end_gmt=epoch_ms_to_iso_utc(end_gmt_ms),
        sleep_start_local=epoch_ms_to_iso_local(dto.get("sleepStartTimestampGMT")),
        sleep_end_local=epoch_ms_to_iso_local(end_gmt_ms),
        total_sleep_s=_as_int(dto.get("sleepTimeSeconds")),
        deep_s=_as_int(dto.get("deepSleepSeconds")),
        light_s=_as_int(dto.get("lightSleepSeconds")),
        rem_s=_as_int(dto.get("remSleepSeconds")),
        awake_s=_as_int(dto.get("awakeSleepSeconds")),
        sleep_score=_as_int(overall.get("value")),
        score_feedback=dto.get("sleepScoreFeedback"),
        resting_hr=_as_int(raw.get("restingHeartRate")),  # root, not DTO
        avg_hr=_as_float(dto.get("avgHeartRate")),
        avg_overnight_hrv=_as_float(raw.get("avgOvernightHrv")),
        avg_respiration=_as_float(dto.get("averageRespirationValue")),
        avg_sleep_stress=_as_float(dto.get("avgSleepStress")),
        avg_spo2=_as_float(dto.get("averageSpO2Value")),
        lowest_spo2=_as_int(dto.get("lowestSpO2Value")),
        restless_moments=_as_int(raw.get("restlessMomentsCount")),
        awake_count=_as_int(dto.get("awakeCount")),
        body_battery_change=_as_int(raw.get("bodyBatteryChange")),
        sleep_window_confirmed=_as_bool_int(dto.get("sleepWindowConfirmed")),
        sleep_window_confirmation_type=dto.get("sleepWindowConfirmationType"),
        unmeasurable_sleep_s=_as_int(dto.get("unmeasurableSleepSeconds")),
        sleep_need_baseline=_as_int(need.get("baseline")),
        sleep_need_actual=_as_int(need.get("actual")),
        sleep_need_feedback=need.get("feedback"),
        deep_pct=_pct(scores, "deepPercentage"),
        rem_pct=_pct(scores, "remPercentage"),
        light_pct=_pct(scores, "lightPercentage"),
        bedtime_offset_min=bedtime_offset_min(start_gmt_ms, logical_date),
        hrv_baseline=_as_float(hrv_summary.get("baseline")),
        hrv_weekly_avg=_as_float(hrv_summary.get("weeklyAvg")),
        hrv_status=hrv_summary.get("status"),
        melatonin_mg=None,
        logged_at=datetime.now(timezone.utc).isoformat(),
        source="garmin",
    )
