"""D1 REST client: parameterized upserts for the tables this sync writes.

Every statement names its columns, and every column named is Garmin's. Rows in these tables
can carry columns another writer owns, so nothing here replaces a row wholesale.

The sets of a strength session change owner: once the session has a `reviewed_at`, the Worker's
review tool has written over Garmin's values, and the set statements here skip that session.
"""

from __future__ import annotations

import json

import httpx

from .config import D1Config
from .extract import SleepRow
from .strength import SessionRow, SetRow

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


_SESSION_COLUMNS = (
    "activity_id",
    "logical_date",
    "start_gmt",
    "start_local",
    "time_zone",
    "name",
    "duration_s",
    "avg_hr",
    "max_hr",
    "calories",
    "garmin_workout_id",
    "feel",
    "effort",
    "logged_at",
    "source",
)

# `start_gmt` identifies a set within its session; the rest are refreshed on conflict.
_SET_COLUMNS = (
    "start_gmt",
    "duration_s",
    "rest_after_s",
    "reps",
    "weight_g",
    "garmin_category",
    "garmin_exercise",
    "garmin_probability",
    "wkt_step_index",
)


def build_session_upsert_sql() -> str:
    placeholders = ", ".join("?" for _ in _SESSION_COLUMNS)
    set_clause = ", ".join(f"{c} = excluded.{c}" for c in _SESSION_COLUMNS if c != "activity_id")
    return (
        f"INSERT INTO strength_sessions ({', '.join(_SESSION_COLUMNS)}) VALUES ({placeholders}) "
        f"ON CONFLICT(activity_id) DO UPDATE SET {set_clause}"
    )


# True for a session the review tool has taken over. `{activity}` is the activity id to test.
_REVIEWED = (
    "EXISTS (SELECT 1 FROM strength_sessions "
    "WHERE activity_id = {activity} AND reviewed_at IS NOT NULL)"
)


def build_sets_upsert_sql() -> str:
    """Upsert every set of one unreviewed session from a single JSON array parameter.

    One statement and three parameters whatever the set count, so D1's 100-bound-parameter limit
    never applies. The WHERE clause is also what lets SQLite parse ON CONFLICT after a SELECT.
    """
    values = ", ".join(f"json_extract(value, '$.{c}')" for c in _SET_COLUMNS)
    set_clause = ", ".join(f"{c} = excluded.{c}" for c in _SET_COLUMNS if c != "start_gmt")
    return (
        f"INSERT INTO strength_sets (activity_id, {', '.join(_SET_COLUMNS)}) "
        f"SELECT ?, {values} FROM json_each(?) WHERE NOT {_REVIEWED.format(activity='?')} "
        f"ON CONFLICT(activity_id, start_gmt) DO UPDATE SET {set_clause}"
    )


def build_sets_prune_sql() -> str:
    """Delete the stored sets of one unreviewed session that are absent from Garmin's list."""
    return (
        "DELETE FROM strength_sets WHERE activity_id = ? "
        "AND start_gmt NOT IN (SELECT value FROM json_each(?)) "
        f"AND NOT {_REVIEWED.format(activity='strength_sets.activity_id')}"
    )


class D1Client:
    def __init__(self, cfg: D1Config, *, timeout: float = 30.0):
        self._cfg = cfg
        self._timeout = timeout

    def upsert_sleep(self, row: SleepRow) -> dict:
        """Upsert one sleep row. Raises on HTTP error or a D1 `success: false` response."""
        return self._query(build_upsert_sql(), _row_params(row))

    def upsert_strength(self, session: SessionRow, sets: list[SetRow]) -> None:
        """Upsert a session, upsert its sets, then drop stored sets absent from Garmin's list.

        A session whose set list came back empty keeps whatever sets are stored: an empty list
        is more likely a bad response than a session with every set deleted. A reviewed session
        has its own row refreshed and its sets left as they are.
        """
        row = session.as_dict()
        self._query(build_session_upsert_sql(), [row[c] for c in _SESSION_COLUMNS])
        if not sets:
            return
        payload = json.dumps([s.as_dict() for s in sets])
        self._query(
            build_sets_upsert_sql(), [session.activity_id, payload, session.activity_id]
        )
        kept = json.dumps([s.start_gmt for s in sets])
        self._query(build_sets_prune_sql(), [session.activity_id, kept])

    def _query(self, sql: str, params: list[object]) -> dict:
        body = {"sql": sql, "params": params}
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
