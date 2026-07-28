"""Read-only python-garminconnect wrapper: login + sleep/HRV pulls."""

from __future__ import annotations

from garminconnect import Garmin

from .config import GARMIN_TOKEN_DIR, GarminConfig


def make_client(cfg: GarminConfig) -> Garmin:
    """Log in (first run interactive/MFA, later runs silent) and return the client."""
    client = Garmin(cfg.email, cfg.password, prompt_mfa=lambda: input("MFA code: "))
    client.login(GARMIN_TOKEN_DIR)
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
