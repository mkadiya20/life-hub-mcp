#!/usr/bin/env python3
"""Garmin Live API — authentication + field-discovery probe.

Throwaway-grade. Two jobs only:
  1. Prove we can authenticate to Garmin from this machine (SSO + MFA, then silent
     token reuse on later runs).
  2. Capture one night of real sleep / resting-HR / HRV JSON to samples/ so we can
     design the D1 schema against actual fields.

Read-only: this script never writes/uploads/deletes anything on the Garmin side.
"""

import json
import os
import sys
from datetime import date, timedelta
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

from dotenv import load_dotenv
from garminconnect import Garmin

SCRIPT_DIR = Path(__file__).resolve().parent
SAMPLES_DIR = SCRIPT_DIR / "samples"
TOKEN_DIR = "~/.garminconnect"


def load_credentials() -> tuple[str, str]:
    """Read Garmin creds from .env; fail fast with a clear message if missing."""
    load_dotenv(SCRIPT_DIR / ".env")
    email = os.getenv("GARMIN_EMAIL")
    password = os.getenv("GARMIN_PASSWORD")
    if not email or not password:
        sys.exit(
            "ERROR: GARMIN_EMAIL and GARMIN_PASSWORD must be set in garmin-sync/.env "
            "(copy .env.example to .env and fill them in)."
        )
    return email, password


def print_version() -> None:
    try:
        print(f"garminconnect version: {version('garminconnect')}")
    except PackageNotFoundError:
        print("garminconnect version: <unknown — package metadata not found>")


def authenticate(email: str, password: str) -> Garmin:
    """Log in. First run: interactive (MFA prompt). Later runs: silent token reuse.

    No retry loop — if login fails we print the error and stop so we can read what
    actually went wrong instead of hammering the endpoint.
    """
    client = Garmin(email, password, prompt_mfa=lambda: input("MFA code: "))
    try:
        client.login(TOKEN_DIR)
    except Exception as exc:  # noqa: BLE001 — probe: surface the real error, then stop
        sys.exit(f"ERROR: Garmin login failed: {exc}")
    print("Login OK.")
    return client


def capture(client: Garmin, metric: str, cdate: str) -> bool:
    """Pull one metric, pretty-print it, and write it to samples/. Isolated so one
    failing endpoint doesn't abort the rest of the run. Returns success."""
    methods = {
        "sleep": client.get_sleep_data,
        "rhr": client.get_rhr_day,
        "hrv": client.get_hrv_data,
    }
    try:
        data = methods[metric](cdate)
    except Exception as exc:  # noqa: BLE001 — probe: keep going on a single failure
        print(f"[{metric}] FAILED: {exc}")
        return False

    pretty = json.dumps(data, indent=2, default=str)
    print(f"\n===== {metric} ({cdate}) =====")
    print(pretty)

    out_path = SAMPLES_DIR / f"{metric}-{cdate}.json"
    out_path.write_text(pretty)
    print(f"[{metric}] wrote {out_path}")
    return True


def main() -> None:
    print_version()
    email, password = load_credentials()
    client = authenticate(email, password)

    # Yesterday, local time — ensures a completed sleep record exists.
    cdate = (date.today() - timedelta(days=1)).isoformat()
    print(f"Target date: {cdate}")

    SAMPLES_DIR.mkdir(exist_ok=True)

    results = {metric: capture(client, metric, cdate) for metric in ("sleep", "rhr", "hrv")}

    summary = ", ".join(f"{m}={'ok' if ok else 'FAIL'}" for m, ok in results.items())
    print(f"\nSummary: {summary}")


if __name__ == "__main__":
    main()
