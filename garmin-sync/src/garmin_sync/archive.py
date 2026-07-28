"""Archive the full raw sleep JSON, gzipped, keyed by logical date.

The intraday Tier-2 arrays (HR/HRV/stress/SpO2/movement curves) are only re-obtainable from
Garmin's fragile live API, and only for a limited history window. Keeping a local raw copy
makes the "store just the ~20 summary columns" decision reversible — any future field/curve
stays re-extractable from our own archive.

Stage 2 archives locally (garmin-sync/raw/); Stage 3 lifts this to R2 once the job runs
unattended and local disk is ephemeral.
"""

from __future__ import annotations

import gzip
import json
from pathlib import Path

from .config import PROJECT_ROOT

RAW_DIR = PROJECT_ROOT / "raw"


def archive_raw(raw: dict, logical_date: str, *, raw_dir: Path = RAW_DIR) -> Path:
    """Write the raw response to raw/<logical_date>.json.gz and return the path."""
    raw_dir.mkdir(parents=True, exist_ok=True)
    out_path = raw_dir / f"{logical_date}.json.gz"
    payload = json.dumps(raw, ensure_ascii=False, indent=2).encode("utf-8")
    with gzip.open(out_path, "wb") as f:
        f.write(payload)
    return out_path
