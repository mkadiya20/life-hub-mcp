"""Archive the full raw sleep JSON, gzipped, keyed by logical date, in R2.

The intraday Tier-2 arrays (HR/HRV/stress/SpO2/movement curves) are only re-obtainable from
Garmin's fragile live API, and only for a limited history window. Keeping a raw copy makes the
"store just the ~20 summary columns" decision reversible — any future field/curve stays
re-extractable from our own archive.

Lives in R2 (`garmin-sync/raw/<logical_date>.json.gz`), not local disk — local disk is
ephemeral once the job runs unattended in GitHub Actions.
"""

from __future__ import annotations

import gzip
import json

from .r2 import R2Client

_KEY_PREFIX = "garmin-sync/raw"


def raw_key(logical_date: str) -> str:
    return f"{_KEY_PREFIX}/{logical_date}.json.gz"


def archive_raw(r2: R2Client, raw: dict, logical_date: str) -> str:
    """Gzip-compress and upload the raw response to R2. Returns the object key."""
    payload = json.dumps(raw, ensure_ascii=False, indent=2).encode("utf-8")
    key = raw_key(logical_date)
    r2.put(key, gzip.compress(payload), content_type="application/gzip")
    return key


def load_archived(r2: R2Client, logical_date: str) -> dict | None:
    """Fetch and decompress a previously archived night from R2, or None if never archived."""
    blob = r2.get(raw_key(logical_date))
    if blob is None:
        return None
    return json.loads(gzip.decompress(blob).decode("utf-8"))
