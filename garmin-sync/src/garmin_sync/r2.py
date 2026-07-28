"""R2 REST client: get/put/delete objects via Cloudflare's API."""

from __future__ import annotations

import httpx

from .config import R2Config


class R2Client:
    def __init__(self, cfg: R2Config, *, timeout: float = 30.0):
        self._cfg = cfg
        self._timeout = timeout
        self._headers = {"Authorization": f"Bearer {cfg.api_token}"}

    def get(self, key: str) -> bytes | None:
        """Return the object's raw bytes, or None if it doesn't exist."""
        resp = httpx.get(
            f"{self._cfg.objects_url}/{key}", headers=self._headers, timeout=self._timeout
        )
        if resp.status_code == 404:
            return None
        resp.raise_for_status()
        return resp.content

    def put(self, key: str, data: bytes, *, content_type: str = "application/octet-stream") -> None:
        headers = {**self._headers, "Content-Type": content_type}
        resp = httpx.put(
            f"{self._cfg.objects_url}/{key}", headers=headers, content=data, timeout=self._timeout
        )
        resp.raise_for_status()

    def delete(self, key: str) -> None:
        resp = httpx.delete(
            f"{self._cfg.objects_url}/{key}", headers=self._headers, timeout=self._timeout
        )
        resp.raise_for_status()
