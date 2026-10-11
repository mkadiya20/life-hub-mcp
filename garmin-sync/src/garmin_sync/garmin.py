"""python-garminconnect wrapper: login, the sleep, HRV and activity pulls, and the two workout
writes. Everything is read-only except `create_workout`, `update_workout` and `send_to_watch`.

The session token is round-tripped through R2 so a CI runner (which starts with an empty
~/.garminconnect every run) can log in silently instead of hitting Garmin's MFA challenge.
"""

from __future__ import annotations

import sys
from pathlib import Path

from garminconnect import Garmin

from .config import GARMIN_TOKEN_DIR, GarminConfig, R2Config
from .r2 import R2Client

# Namespaced: life-hub is a shared bucket, not exclusive to this pipeline.
_R2_TOKEN_KEY = "garmin-sync/session/garmin_tokens.json"
_TOKEN_FILENAME = "garmin_tokens.json"  # the file python-garminconnect itself writes


class GarminMFARequired(RuntimeError):
    """Garmin demanded an MFA code with no human available to answer it.

    Raised instead of prompting when stdin isn't a TTY (i.e. CI). Without this the failure is
    a bare `EOFError: EOF when reading a line` from `input()` — technically a non-zero exit,
    but it names neither the cause nor the fix.
    """


_MFA_UNATTENDED_MESSAGE = (
    "Garmin requested an MFA code, but this run is unattended (stdin is not a TTY) so there "
    "is no one to enter it.\n"
    "\n"
    "This means the stored session in R2 is no longer sufficient — the refresh token has "
    "likely expired or been invalidated, so Garmin fell back to a full login.\n"
    "\n"
    "To fix: run `garmin-sync --dry-run` locally in a terminal, complete the MFA prompt there, "
    "and the refreshed session is persisted back to R2 automatically. The next scheduled run "
    "will pick it up with no further action."
)


def _token_path() -> Path:
    return Path(GARMIN_TOKEN_DIR).expanduser() / _TOKEN_FILENAME


def _prompt_mfa() -> str:
    """Ask for an MFA code interactively, or fail with a clear message if nobody's there."""
    if not sys.stdin.isatty():
        raise GarminMFARequired(_MFA_UNATTENDED_MESSAGE)
    return input("MFA code: ")


def _rehydrate_token(r2: R2Client) -> None:
    """Pull the last-known session token from R2 into the local token dir, if one exists."""
    blob = r2.get(_R2_TOKEN_KEY)
    if blob is None:
        return
    path = _token_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(blob)


def _persist_token(r2: R2Client) -> None:
    """Push the local session token (possibly just refreshed by login()) back to R2."""
    path = _token_path()
    if not path.exists():
        return
    r2.put(_R2_TOKEN_KEY, path.read_bytes(), content_type="application/json")


def make_client(cfg: GarminConfig, r2_cfg: R2Config) -> Garmin:
    """Log in (first run interactive/MFA, later runs silent) and return the client.

    Rehydrates the session token from R2 before login, and persists it back after — login()
    silently refreshes an expiring-but-valid token, and that refreshed version has to make it
    back to R2 or the next run starts from a stale one.
    """
    r2 = R2Client(r2_cfg)
    _rehydrate_token(r2)
    client = Garmin(cfg.email, cfg.password, prompt_mfa=_prompt_mfa)
    client.login(GARMIN_TOKEN_DIR)
    _persist_token(r2)
    return client


def fetch_sleep(client: Garmin, cdate: str) -> dict | None:
    return client.get_sleep_data(cdate)


def fetch_hrv(client: Garmin, cdate: str) -> dict | None:
    """Optional second call; None on failure so HRV columns just stay NULL."""
    try:
        return client.get_hrv_data(cdate)
    except Exception as exc:  # noqa: BLE001 — HRV is optional
        print(f"[{cdate}] HRV fetch failed ({exc}); HRV columns will be NULL.")
        return None


def fetch_activities(client: Garmin, start: str, end: str) -> list[dict]:
    """Every activity that started in [start, end], all types."""
    return client.get_activities_by_date(start, end)


def fetch_exercise_sets(client: Garmin, activity_id: int) -> dict:
    return client.get_activity_exercise_sets(activity_id)


def fetch_activity(client: Garmin, activity_id: int) -> dict:
    """The activity's full record: the only place its Self Evaluation answers appear."""
    return client.get_activity(str(activity_id))


def create_workout(client: Garmin, payload: dict) -> int:
    """Add a workout to the Garmin library and return its id."""
    return int(client.upload_workout(payload)["workoutId"])


def update_workout(client: Garmin, workout_id: int, payload: dict) -> None:
    """Replace a workout's content in place, keeping its id."""
    client.update_workout(workout_id, {**payload, "workoutId": workout_id})


def send_to_watch(client: Garmin, workout_id: int) -> None:
    """Queue a workout for the wearer's last-used device; it lands on the watch's next sync.

    An upload alone was not seen to reach the watch. This is Garmin Connect's "send to device".
    """
    client.push_workout_to_device(workout_id)
