"""Supabase Private Storage REST client for receipt/bill attachments (UpgradePhase 4, D-179).

Uses stdlib urllib (zero extra runtime dependencies), server-side secret API key (`sb_secret_...`),
and strict owner-prefixed paths inside the private `receipts` bucket. Gracefully no-ops in local
dev / unit tests when SUPABASE_URL or SUPABASE_SECRET_KEY is unset.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request

from app.config import settings

BUCKET = "receipts"
TIMEOUT = 15


class StorageError(Exception):
    """code: not_configured, refused (4xx), unavailable (5xx or network)."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def is_configured() -> bool:
    return bool(settings.supabase_url and settings.supabase_secret_key)


def _headers(content_type: str | None = None) -> dict[str, str]:
    h = {
        "apikey": settings.supabase_secret_key,
        "Authorization": f"Bearer {settings.supabase_secret_key}",
        "Accept": "application/json",
    }
    if content_type:
        h["Content-Type"] = content_type
    return h


def upload_object(path: str, content: bytes, mime_type: str) -> None:
    """Upload compressed image/PDF bytes to private Supabase Storage bucket `receipts`."""
    if not is_configured():
        raise StorageError("not_configured")
    quoted = urllib.parse.quote(path, safe="/")
    url = f"{settings.supabase_url.rstrip('/')}/storage/v1/object/{BUCKET}/{quoted}"
    req = urllib.request.Request(url, data=content, method="POST")  # noqa: S310
    for k, v in _headers(mime_type).items():
        req.add_header(k, v)
    req.add_header("x-upsert", "true")
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:  # noqa: S310
            if resp.status >= 400:
                raise StorageError("refused" if resp.status < 500 else "unavailable")
    except urllib.error.HTTPError as e:
        raise StorageError("unavailable" if e.code >= 500 else "refused") from None
    except OSError:
        raise StorageError("unavailable") from None


def create_signed_url(path: str, expires_in: int = 300) -> str:
    """Return a short-lived signed download URL (default 5 minutes) for a private object."""
    if not is_configured():
        raise StorageError("not_configured")
    quoted = urllib.parse.quote(path, safe="/")
    url = f"{settings.supabase_url.rstrip('/')}/storage/v1/object/sign/{BUCKET}/{quoted}"
    body = json.dumps({"expiresIn": expires_in}).encode()
    req = urllib.request.Request(url, data=body, method="POST")  # noqa: S310
    for k, v in _headers("application/json").items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:  # noqa: S310
            data = json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        raise StorageError("unavailable" if e.code >= 500 else "refused") from None
    except (OSError, ValueError):
        raise StorageError("unavailable") from None
    signed = data.get("signedURL") or data.get("signedUrl")
    if not isinstance(signed, str) or not signed:
        raise StorageError("unavailable")
    if signed.startswith("http://") or signed.startswith("https://"):
        return signed
    base = settings.supabase_url.rstrip("/")
    return f"{base}/storage/v1{signed}" if signed.startswith("/") else f"{base}/storage/v1/{signed}"


def delete_objects(paths: list[str]) -> None:
    """Best-effort delete of storage objects; never raises on network/unconfigured errors."""
    clean = [p for p in paths if p]
    if not clean or not is_configured():
        return
    url = f"{settings.supabase_url.rstrip('/')}/storage/v1/object/{BUCKET}"
    body = json.dumps({"prefixes": clean}).encode()
    req = urllib.request.Request(url, data=body, method="DELETE")  # noqa: S310
    for k, v in _headers("application/json").items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT):  # noqa: S310
            pass
    except (urllib.error.HTTPError, OSError):
        pass
