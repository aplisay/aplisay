"""The Cloudflare Realtime SFU API, as far as the spike needs it.

An HTTP client, the webhook signature, the adapter's packet format and the
file the spike keeps its SIP configuration in. Nothing here needs aiortc.

Field names and paths are those of Cloudflare's schema
(https://developers.cloudflare.com/realtime/static/realtime-api-2024-05-21.yaml)
as read on 22 December 2026.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import re
import time
from pathlib import Path
from typing import Any, NamedTuple

import aiohttp

log = logging.getLogger("spike")

CLOUDFLARE_API = "https://rtc.live.cloudflare.com/v1/apps"
DEFAULT_STATE = "~/.config/aplisay/cloudflare-sip-spike.json"


class Reply(NamedTuple):
    status: int
    data: Any
    ms: int


class SfuError(Exception):
    def __init__(self, method: str, path: str, reply: Reply) -> None:
        self.reply = reply
        data = reply.data if isinstance(reply.data, dict) else {}
        detail = data.get("errorDescription") or data.get("errorCode") or reply.data
        super().__init__(f"{method} {path} answered {reply.status}: {detail}")


class Sfu:
    """Calls to one SFU app. The app secret is sent and never logged."""

    def __init__(self, app_id: str, app_secret: str, api_base: str = CLOUDFLARE_API) -> None:
        self.app_id = app_id
        self._base = f"{api_base.rstrip('/')}/{app_id}"
        self._headers = {"Authorization": f"Bearer {app_secret}"}
        self._http: aiohttp.ClientSession | None = None

    async def close(self) -> None:
        if self._http is not None:
            await self._http.close()

    async def call(
        self, method: str, path: str, body: Any = None, *, allow_error: bool = False
    ) -> Reply:
        """One request. `body=None` sends no body, which some paths require."""
        if self._http is None:
            self._http = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=15))
        started = time.monotonic()
        kwargs = {} if body is None else {"json": body}
        async with self._http.request(
            method, self._base + path, headers=self._headers, **kwargs
        ) as response:
            text = await response.text()
        ms = round((time.monotonic() - started) * 1000)
        try:
            data = json.loads(text) if text else None
        except ValueError:
            data = text
        reply = Reply(response.status, data, ms)
        log.info("api: %s %s -> %s in %s ms", method, path, reply.status, ms)
        if reply.status >= 400 and not allow_error:
            raise SfuError(method, path, reply)
        return reply


def track_errors(data: Any) -> list[str]:
    """The failures in a reply that answers per track. A 200 can hold some."""
    found = []
    if isinstance(data, dict):
        if data.get("errorCode"):
            found.append(f"{data['errorCode']}: {data.get('errorDescription', '')}")
        for item in data.get("tracks") or []:
            if item.get("errorCode"):
                found.append(f"{item['errorCode']}: {item.get('errorDescription', '')}")
    return found


# --- Webhook signature -------------------------------------------------------
#
# HMAC-SHA256 over "<Webhook-Id>.<Webhook-Timestamp>." and the body as sent.
# The key is the UTF-8 text of the 64 hexadecimal characters, not their bytes.

_SECRET = re.compile(r"^[0-9a-f]{64}$")
_SIGNATURE = re.compile(r"^v1=[0-9a-f]{64}$")


def sign_webhook(event_id: str, timestamp: int, raw: bytes, secret: str) -> str:
    message = f"{event_id}.{timestamp}.".encode() + raw
    return "v1=" + hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()


def verify_webhook(headers: Any, raw: bytes, secret: str, *, tolerance: int = 300) -> bool:
    event_id = headers.get("Webhook-Id")
    timestamp = headers.get("Webhook-Timestamp") or ""
    signature = headers.get("Webhook-Signature") or ""
    if not event_id or not timestamp.isdigit() or not _SIGNATURE.match(signature):
        return False
    if not _SECRET.match(secret) or abs(time.time() - int(timestamp)) > tolerance:
        return False
    expected = sign_webhook(event_id, int(timestamp), raw, secret)
    return hmac.compare_digest(expected, signature)


# --- WebSocket adapter packets -----------------------------------------------
#
# message Packet { uint32 sequenceNumber = 1; uint32 timestamp = 2; bytes payload = 5; }
# The payload is 48 kHz stereo PCM, signed 16-bit little-endian, interleaved.


def _varint(value: int) -> bytes:
    out = bytearray()
    while value > 0x7F:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    out.append(value)
    return bytes(out)


def _read_varint(buf: bytes, at: int) -> tuple[int, int]:
    value = shift = 0
    while at < len(buf):
        byte = buf[at]
        at += 1
        value |= (byte & 0x7F) << shift
        if not byte & 0x80:
            break
        shift += 7
    return value, at


def encode_packet(payload: bytes) -> bytes:
    """A packet for audio sent into the SFU. Only the payload is read there."""
    return b"\x2a" + _varint(len(payload)) + payload


def decode_packet(buf: bytes) -> bytes | None:
    """The payload of a packet, or None when it has none."""
    at = 0
    while at < len(buf):
        tag, at = _read_varint(buf, at)
        field, wire = tag >> 3, tag & 7
        if wire == 0:
            _, at = _read_varint(buf, at)
        elif wire == 2:
            length, at = _read_varint(buf, at)
            if field == 5:
                return buf[at : at + length]
            at += length
        else:
            return None
    return None


# --- The spike's own state ---------------------------------------------------


def state_path(explicit: str | None = None) -> Path:
    return Path(explicit or os.environ.get("CF_SIP_SPIKE_STATE") or DEFAULT_STATE).expanduser()


def load_state(path: Path) -> dict:
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {}


def save_state(path: Path, state: dict) -> None:
    """Written for the owner only: it holds the SIP password and signing secret."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as handle:
        json.dump(state, handle, indent=2)
    os.chmod(path, 0o600)


def as_ms(value: Any) -> int | None:
    """Call state holds its times as strings. Webhooks hold them as numbers."""
    try:
        return int(value)
    except (TypeError, ValueError):
        return None
