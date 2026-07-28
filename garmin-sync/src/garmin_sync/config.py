"""Load and validate configuration from the local .env.

Three credential groups: Garmin login, Cloudflare D1, and Cloudflare R2. Fails fast with a
clear message listing every missing key rather than erroring deep in a network call.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

# garmin-sync/ project root (…/src/garmin_sync/config.py -> up 3).
PROJECT_ROOT = Path(__file__).resolve().parents[2]
ENV_PATH = PROJECT_ROOT / ".env"

# Garmin token dir; first login writes here, later runs reuse silently.
GARMIN_TOKEN_DIR = "~/.garminconnect"


@dataclass(frozen=True)
class GarminConfig:
    email: str
    password: str


@dataclass(frozen=True)
class D1Config:
    account_id: str
    database_id: str
    api_token: str

    @property
    def query_url(self) -> str:
        return (
            "https://api.cloudflare.com/client/v4/accounts/"
            f"{self.account_id}/d1/database/{self.database_id}/query"
        )


@dataclass(frozen=True)
class R2Config:
    account_id: str
    bucket: str
    api_token: str

    @property
    def objects_url(self) -> str:
        return (
            "https://api.cloudflare.com/client/v4/accounts/"
            f"{self.account_id}/r2/buckets/{self.bucket}/objects"
        )


@dataclass(frozen=True)
class Config:
    garmin: GarminConfig
    d1: D1Config
    r2: R2Config


def _require(env: dict[str, str | None], *keys: str) -> list[str]:
    """Return the names of any keys that are missing or blank."""
    return [k for k in keys if not env.get(k)]


def load_config(*, require_d1: bool = True) -> Config:
    """Read .env and build a validated Config.

    `require_d1=False` lets Garmin-only flows (e.g. a dry field probe) run without the
    Cloudflare D1 credentials present. R2 is always required. R2's account id reuses
    `LIFEHUB_D1_ACCOUNT_ID` (same Cloudflare account, no reason to duplicate it in .env).
    """
    load_dotenv(ENV_PATH)
    env = {
        k: os.getenv(k)
        for k in (
            "GARMIN_EMAIL",
            "GARMIN_PASSWORD",
            "LIFEHUB_D1_ACCOUNT_ID",
            "LIFEHUB_D1_DATABASE_ID",
            "LIFEHUB_D1_API_TOKEN",
            "LIFEHUB_R2_BUCKET",
            "LIFEHUB_R2_API_TOKEN",
        )
    }

    missing = _require(env, "GARMIN_EMAIL", "GARMIN_PASSWORD")
    if require_d1:
        missing += _require(
            env, "LIFEHUB_D1_ACCOUNT_ID", "LIFEHUB_D1_DATABASE_ID", "LIFEHUB_D1_API_TOKEN"
        )
    missing += _require(env, "LIFEHUB_D1_ACCOUNT_ID", "LIFEHUB_R2_BUCKET", "LIFEHUB_R2_API_TOKEN")

    if missing:
        raise SystemExit(
            "ERROR: missing required values in garmin-sync/.env: "
            + ", ".join(dict.fromkeys(missing))
            + "\n(copy .env.example to .env and fill them in.)"
        )

    return Config(
        garmin=GarminConfig(email=env["GARMIN_EMAIL"], password=env["GARMIN_PASSWORD"]),
        d1=D1Config(
            account_id=env["LIFEHUB_D1_ACCOUNT_ID"] or "",
            database_id=env["LIFEHUB_D1_DATABASE_ID"] or "",
            api_token=env["LIFEHUB_D1_API_TOKEN"] or "",
        ),
        r2=R2Config(
            account_id=env["LIFEHUB_D1_ACCOUNT_ID"] or "",
            bucket=env["LIFEHUB_R2_BUCKET"] or "",
            api_token=env["LIFEHUB_R2_API_TOKEN"] or "",
        ),
    )
