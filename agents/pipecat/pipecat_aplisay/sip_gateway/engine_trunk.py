"""The outbound SIP credentials, held by the engine as an ``ip_ip`` trunk.

With ``VOICEBLENDER_ENGINE_TRUNK`` on, a leg to ``PIPECAT_SIP_OUTBOUND``
names the trunk (``trunk_id``) and carries no ``auth``. The engine answers
the far end's digest challenge itself.

Trunks live in the engine's memory and the engine picks their ids. So the
worker finds its trunk again by a marker in the peer URI: the owner and a
fingerprint of the settings. Several engine users (call control, this worker)
each keep their own. The trunk has no ``app_id`` and no ``aor``: either would
change how the engine reads calls in or what a call out shows.

A leg that cannot have the trunk carries ``auth`` as before.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Optional

from loguru import logger

MARKER_PARAM = "x-aplisay-held"
# How long one leg waits to find or make the trunk before it goes with
# ``auth``.
ENSURE_TIMEOUT_SECS = 1.5

ApiCall = Callable[..., Awaitable[Optional[dict]]]


def sip_socket(uri: str) -> Optional[tuple[str, int, str]]:
    """Host, port and transport of a ``sip:``/``sips:`` URI, defaults filled
    in as the engine fills them. ``None`` for anything else."""
    scheme, sep, rest = (uri or "").strip().partition(":")
    scheme = scheme.lower()
    if not sep or scheme not in ("sip", "sips"):
        return None
    if "@" in rest:
        rest = rest.split("@", 1)[1]
    rest = rest.split("?", 1)[0]
    hostport, _, params = rest.partition(";")
    if not hostport:
        return None
    transport = ""
    for p in params.split(";"):
        k, _, v = p.partition("=")
        if k.lower() == "transport" and v:
            transport = v.lower()
    if not transport:
        transport = "tls" if scheme == "sips" else "udp"
    if hostport.startswith("["):
        end = hostport.find("]")
        if end < 0:
            return None
        host, port_s = hostport[: end + 1], hostport[end + 1 :].lstrip(":")
    else:
        host, _, port_s = hostport.partition(":")
    if not host:
        return None
    try:
        port = int(port_s) if port_s else (5061 if transport == "tls" else 5060)
    except ValueError:
        return None
    return host.lower(), port, transport


@dataclass(frozen=True)
class HeldTrunkSpec:
    owner: str
    peer: str  # sip:host[:port][;transport=x]
    username: str
    password: str

    def marker(self) -> str:
        # Keyed by the password, so that a change of any setting, the
        # password too, makes a new trunk.
        msg = f"held-trunk/1\n{self.owner}\n{self.username}\n{self.peer}\n".encode()
        fp = hmac.new(self.password.encode(), msg, hashlib.sha256).hexdigest()[:16]
        return f"{self.owner}.{fp}"

    def peer_uri(self) -> str:
        return f"{self.peer};{MARKER_PARAM}={self.marker()}"

    def covers(self, to: str) -> bool:
        """Whether the trunk can carry a leg to ``to``. The engine adds a
        Route to the peer for any other target, so only the peer itself."""
        a, b = sip_socket(to), sip_socket(self.peer)
        return a is not None and a == b


def _has_marker(peer_uri: str, marker: str) -> bool:
    want = f"{MARKER_PARAM}={marker}".lower()
    return any(p.strip().lower() == want for p in (peer_uri or "").split(";")[1:])


def is_trunk_not_found(error: BaseException) -> bool:
    """The engine's answer to a leg naming a trunk it does not have. No leg
    was made."""
    text = str(error)
    return "-> 404" in text and "trunk not found" in text


class HeldTrunk:
    """The worker's trunk on its one engine."""

    def __init__(self, spec: HeldTrunkSpec, call_api: ApiCall) -> None:
        self.spec = spec
        self._call_api = call_api
        self._id: Optional[str] = None
        self._lock = asyncio.Lock()

    def forget(self, old: Optional[str]) -> None:
        if self._id == old:
            self._id = None

    async def trunk_id(self) -> str:
        if self._id:
            return self._id
        async with self._lock:
            if self._id:
                return self._id
            self._id = await self._find_or_make()
            return self._id

    async def _find_or_make(self) -> str:
        listed = await self._call_api("GET", "/v1/sip/trunks", None) or {}
        marker = self.spec.marker()
        ours = [
            t
            for t in listed.get("trunks") or []
            if t.get("type") == "ip_ip"
            and not t.get("app_id")
            and _has_marker((t.get("ip_ip") or {}).get("peer_uri", ""), marker)
        ]
        if ours:
            # The oldest, so that every user with these settings settles on one.
            ours.sort(key=lambda t: (t.get("created_at") or "", t.get("id") or ""))
            return ours[0]["id"]
        made = await self._call_api(
            "POST",
            "/v1/sip/trunks",
            {
                "type": "ip_ip",
                "ip_ip": {
                    "peer_uri": self.spec.peer_uri(),
                    "username": self.spec.username,
                    "password": self.spec.password,
                },
            },
        )
        trunk_id = (made or {}).get("id")
        if not trunk_id:
            raise RuntimeError("voiceblender POST /v1/sip/trunks: no id in the answer")
        logger.bind(trunk_id=trunk_id).info(
            "voiceblender: made the engine trunk that holds the outbound SIP credentials"
        )
        return trunk_id

    async def warm(self) -> None:
        """Find or make the trunk now. A failure is only logged."""
        self._id = None
        try:
            await asyncio.wait_for(self.trunk_id(), timeout=10.0)
        except Exception as e:  # noqa: BLE001
            logger.warning(
                f"voiceblender: no engine trunk for the outbound SIP credentials ({e}): "
                "legs will carry them"
            )

    async def post_leg(
        self,
        body: dict[str, Any],
        auth: Optional[dict[str, str]],
        post: Callable[[dict[str, Any]], Awaitable[Any]],
    ) -> Any:
        """Place the leg through the trunk. Make the trunk again once if the
        engine no longer has it. Fall back to ``auth`` when it cannot be had:
        a call out must not fail for want of the trunk."""
        for _ in range(2):
            try:
                trunk_id = await asyncio.wait_for(self.trunk_id(), timeout=ENSURE_TIMEOUT_SECS)
            except Exception as e:  # noqa: BLE001
                logger.warning(
                    f"voiceblender: the engine trunk is not to be had ({e}): this leg carries the credentials"
                )
                break
            body.pop("auth", None)
            body["trunk_id"] = trunk_id
            try:
                return await post(body)
            except RuntimeError as e:
                if not is_trunk_not_found(e):
                    raise
                logger.bind(trunk_id=trunk_id).warning(
                    "voiceblender: the engine no longer has its trunk: making it again"
                )
                self.forget(trunk_id)
        body.pop("trunk_id", None)
        if auth:
            body["auth"] = auth
        return await post(body)
