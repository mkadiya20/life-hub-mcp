"""Archive raw Garmin payloads, gzipped, in R2.

Summary columns are a choice about what to keep; the raw copy makes that choice reversible.
Sleep's intraday arrays (HR/HRV/stress/SpO2/movement curves) are only re-obtainable from
Garmin's fragile live API, and only for a limited history window, and any field not yet
extracted from an activity stays recoverable the same way.

Lives in R2 rather than local disk, which is ephemeral once the job runs unattended in GitHub
Actions:

    garmin-sync/raw/<logical_date>.json.gz              one night's sleep payload
    garmin-sync/raw-activities/<activity_id>.json.gz    one activity: list record, sets, detail
"""

from __future__ import annotations

import gzip
import json

from .r2 import R2Client

_KEY_PREFIX = "garmin-sync/raw"
_ACTIVITY_KEY_PREFIX = "garmin-sync/raw-activities"


def raw_key(logical_date: str) -> str:
    return f"{_KEY_PREFIX}/{logical_date}.json.gz"


def activity_key(activity_id: int) -> str:
    return f"{_ACTIVITY_KEY_PREFIX}/{activity_id}.json.gz"


def _put(r2: R2Client, key: str, raw: dict) -> str:
    payload = json.dumps(raw, ensure_ascii=False, indent=2).encode("utf-8")
    r2.put(key, gzip.compress(payload), content_type="application/gzip")
    return key


def _get(r2: R2Client, key: str) -> dict | None:
    blob = r2.get(key)
    if blob is None:
        return None
    return json.loads(gzip.decompress(blob).decode("utf-8"))


def archive_raw(r2: R2Client, raw: dict, logical_date: str) -> str:
    """Gzip-compress and upload a night's raw response to R2. Returns the object key."""
    return _put(r2, raw_key(logical_date), raw)


def load_archived(r2: R2Client, logical_date: str) -> dict | None:
    """Fetch and decompress an archived night from R2, or None if there is no archive for it."""
    return _get(r2, raw_key(logical_date))


def archive_activity(r2: R2Client, payload: dict, activity_id: int) -> str:
    """Upload one activity's payloads to R2. Returns the object key."""
    return _put(r2, activity_key(activity_id), payload)


def load_archived_activity(r2: R2Client, activity_id: int) -> dict | None:
    return _get(r2, activity_key(activity_id))
