"""D1 REST client: parameterized UPSERT of a sleep row, keyed on logical_date."""

from __future__ import annotations

import httpx

from .config import D1Config
from .extract import SleepRow

_COLUMNS = (
    "logical_date",
    "garmin_calendar_date",
    "sleep_start_gmt",
    "sleep_end_gmt",
    "sleep_start_local",
    "sleep_end_local",
    "total_sleep_s",
    "deep_s",
    "light_s",
    "rem_s",
    "awake_s",
    "sleep_score",
    "score_feedback",
    "resting_hr",
    "avg_hr",
    "avg_overnight_hrv",
    "avg_respiration",
    "avg_sleep_stress",
    "avg_spo2",
    "lowest_spo2",
    "restless_moments",
    "awake_count",
    "body_battery_change",
    "sleep_window_confirmed",
    "sleep_window_confirmation_type",
    "unmeasurable_sleep_s",
    "sleep_need_baseline",
    "sleep_need_actual",
    "sleep_need_feedback",
    "deep_pct",
    "rem_pct",
    "light_pct",
    "bedtime_offset_min",
    "hrv_baseline",
    "hrv_weekly_avg",
    "hrv_status",
    "melatonin_mg",
    "logged_at",
    "source",
)

# On conflict, refresh Garmin columns; COALESCE preserves a hand-entered melatonin_mg.
_UPDATE_COLUMNS = tuple(c for c in _COLUMNS if c not in ("logical_date", "melatonin_mg"))


def build_upsert_sql() -> str:
    placeholders = ", ".join("?" for _ in _COLUMNS)
    set_clause = ", ".join(f"{c} = excluded.{c}" for c in _UPDATE_COLUMNS)
    return (
        f"INSERT INTO sleep ({', '.join(_COLUMNS)}) VALUES ({placeholders}) "
        f"ON CONFLICT(logical_date) DO UPDATE SET {set_clause}, "
        "melatonin_mg = COALESCE(excluded.melatonin_mg, sleep.melatonin_mg)"
    )


def _row_params(row: SleepRow) -> list[object]:
    d = row.as_dict()
    return [d[c] for c in _COLUMNS]


class D1Client:
    def __init__(self, cfg: D1Config, *, timeout: float = 30.0):
        self._cfg = cfg
        self._timeout = timeout

    def upsert_sleep(self, row: SleepRow) -> dict:
        """Upsert one sleep row. Raises on HTTP error or a D1 `success: false` response."""
        body = {"sql": build_upsert_sql(), "params": _row_params(row)}
        headers = {
            "Authorization": f"Bearer {self._cfg.api_token}",
            "Content-Type": "application/json",
        }
        resp = httpx.post(
            self._cfg.query_url, json=body, headers=headers, timeout=self._timeout
        )
        resp.raise_for_status()
        data = resp.json()
        if not data.get("success", False):
            raise RuntimeError(f"D1 query failed: {data.get('errors')}")
        return data
