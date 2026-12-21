"""Calls that call control keeps while this worker's agent talks on them.

Call control owns the caller's leg and the call's room for the whole call.
It asks this worker to prepare a session, attaches the session's socket to
the leg itself, and takes every call action from the worker as a request:
this module is the worker's side of those requests. The engine is never
commanded from here.
"""

from __future__ import annotations

import asyncio
import os
import secrets
import socket
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Optional
from urllib.parse import urlsplit, urlunsplit

from loguru import logger
from pipecat.transports.base_transport import BaseTransport

from .. import http_client
from .base import GatewaySession, TransferRequest

# How long an action is sent again after a 503 or no reply, with the same seq.
ACTION_RETRY_SECS = 10.0
ACTION_TIMEOUT_SECS = 2.0
_BACKOFF_FIRST_SECS = 0.1
_BACKOFF_MAX_SECS = 1.0


class CallctlActionError(RuntimeError):
    """Call control refused an action, or could not be reached in time."""

    def __init__(self, status: int, code: str, message: str = "") -> None:
        super().__init__(f"call control refused the action: {status} {code} {message}".strip())
        self.status = status
        self.code = code


@dataclass
class KeptCall:
    """What this worker holds for one session of a kept call."""

    call_id: str
    session_id: str
    action_key: str = field(default_factory=lambda: secrets.token_urlsafe(32))
    seq: int = 0
    # A session's actions go one at a time, each seq one more than the last.
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    # The ids of the events call control has sent, so a repeat is dropped.
    events_seen: set = field(default_factory=set)
    # When the call reaches its longest time (epoch seconds), from call
    # control's endsAt: the same for every session of the call.
    deadline: Optional[float] = None


def callctl_configured() -> bool:
    return bool(os.environ.get("PIPECAT_CALLCTL_URL") and os.environ.get("PIPECAT_CALLCTL_TOKEN"))


class CallctlActions:
    """Sends a session's actions to call control.

    ``PIPECAT_CALLCTL_URL`` names every copy of call control. A copy that does
    not lead answers 503 ``not_leading``, so each address of the name is tried
    in turn, and the whole is tried again with back-off for
    :data:`ACTION_RETRY_SECS`.
    """

    def __init__(self, base_url: Optional[str] = None, token: Optional[str] = None) -> None:
        self.base_url = (base_url or os.environ.get("PIPECAT_CALLCTL_URL") or "").rstrip("/")
        self.token = token or os.environ.get("PIPECAT_CALLCTL_TOKEN") or ""

    async def _addresses(self) -> list[str]:
        """The base URL once for each address its host has."""
        parts = urlsplit(self.base_url)
        host, port = parts.hostname or "", parts.port
        try:
            infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError:
            return [self.base_url]
        seen: list[str] = []
        for info in infos:
            address = info[4][0]
            netloc = f"[{address}]" if ":" in address else address
            url = urlunsplit((parts.scheme, f"{netloc}:{port}" if port else netloc, parts.path, "", ""))
            if url not in seen:
                seen.append(url)
        return seen or [self.base_url]

    async def act(self, kept: KeptCall, action: str, **fields: Any) -> dict:
        """Do one action for the session. Raises :class:`CallctlActionError`
        when call control refuses it or cannot be reached in time."""
        if not self.base_url or not self.token:
            raise CallctlActionError(0, "not_configured", "PIPECAT_CALLCTL_URL or PIPECAT_CALLCTL_TOKEN is not set")
        async with kept.lock:
            seq = kept.seq + 1
            body = {
                "id": f"{kept.session_id}-{seq}", "seq": seq, "sessionId": kept.session_id,
                "actionKey": kept.action_key, "callId": kept.call_id, "action": action,
                **{k: v for k, v in fields.items() if v is not None},
            }
            answer = await self._send(body)
            kept.seq = seq
            return answer

    async def _send(self, body: dict) -> dict:
        loop = asyncio.get_running_loop()
        give_up = loop.time() + ACTION_RETRY_SECS
        backoff = _BACKOFF_FIRST_SECS
        host = urlsplit(self.base_url).netloc
        client = await http_client.get_client("callctl")
        last: Optional[CallctlActionError] = None
        while True:
            for base in await self._addresses():
                try:
                    resp = await client.post(
                        f"{base}/agent/v1/actions", json=body, timeout=ACTION_TIMEOUT_SECS,
                        headers={"Authorization": f"Bearer {self.token}", "Host": host},
                    )
                except Exception as e:  # noqa: BLE001
                    last = CallctlActionError(0, "unreachable", str(e))
                    continue
                answer = _json(resp)
                if resp.status_code < 300:
                    return answer
                code = str(answer.get("code") or "")
                last = CallctlActionError(resp.status_code, code, str(answer.get("error") or ""))
                if resp.status_code != 503:
                    raise last
                # not_leading: another address may lead. unavailable: the
                # action is under way, and the same seq gets its answer.
            if loop.time() + backoff > give_up:
                raise last or CallctlActionError(0, "unreachable")
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, _BACKOFF_MAX_SECS)


def _json(resp: Any) -> dict:
    try:
        value = resp.json()
    except Exception:  # noqa: BLE001
        return {}
    return value if isinstance(value, dict) else {}


@dataclass
class KeptConsult:
    """A consult by the agent of a kept call: call control's id for it, and
    whether it was completed, so the consult session's end is not a cancel."""

    parent: "KeptGatewaySession"
    consult_id: Optional[str] = None
    completed: bool = False


@dataclass
class KeptGatewaySession(GatewaySession):
    """The gateway session of a call that call control keeps."""

    transport: BaseTransport
    session_id: str
    leg_id: str
    kept: KeptCall
    actions: CallctlActions
    # Call control owns the call's records and recording.
    keeps_call: bool = True
    # The gateway, for a consult session to register. None in tests.
    gateway: Any = None
    # How a person brings an agent back after this session's transfer:
    # {"keys", "gapMs"}, set by the call session before it transfers.
    handback: Optional[dict] = None
    consult: Optional[KeptConsult] = None
    # Set once this session has left the call: its end then asks nothing.
    left: bool = False

    async def leave(self, reason: str) -> None:
        """Ends this agent's part while the call goes on: call control rings
        where the plan says when nobody answers, or ends the call."""
        logger.bind(session_id=self.session_id, reason=reason).info("kept call: leaving the call")
        try:
            await self.actions.act(self.kept, "leave", reason=reason)
            self.left = True
        except CallctlActionError as e:
            logger.bind(session_id=self.session_id, status=e.status, code=e.code).warning("kept call: leave not done")

    async def hangup(self, reason: str) -> None:
        logger.bind(session_id=self.session_id, reason=reason).info("kept call: asking call control to hang up")
        try:
            await self.actions.act(self.kept, "hangup", reason=reason)
        except CallctlActionError as e:
            # The call may already be over, or this session no longer on it.
            logger.bind(session_id=self.session_id, status=e.status, code=e.code).warning("kept call: hangup not done")

    async def send_dtmf(self, digits: str) -> None:
        await self.actions.act(self.kept, "dtmf", digits=digits)

    async def transfer(self, req: TransferRequest) -> None:
        if (req.operation or "blind") != "consultative":
            await self.actions.act(self.kept, "transfer", target=req.destination, handback=self.handback)
            return
        if self.gateway is None:
            raise RuntimeError("kept call: no gateway to make a consult session on")
        consult = KeptConsult(parent=self)
        consult_session_id, socket_url = self.gateway.prepare_kept_consult(self, req, consult)
        try:
            answer = await self.actions.act(
                self.kept, "consult", target=req.destination, socketUrl=socket_url, handback=self.handback
            )
        except Exception:
            self.gateway.forget_kept_consult(consult_session_id)
            raise
        consult.consult_id = answer.get("consultId")
        self.consult = consult
        # The caller hears only call control's hold sound until the consult ends.
        self.mute_output(True)

    def mute_output(self, muted: bool) -> None:
        params = getattr(self.transport, "_params", None)
        serializer = getattr(params, "serializer", None)
        if hasattr(serializer, "output_muted"):
            serializer.output_muted = muted

    async def _complete(self) -> None:
        consult = self.consult
        if consult is None or not consult.consult_id:
            raise RuntimeError("kept call: no consult to complete")
        await self.actions.act(self.kept, "complete", consultId=consult.consult_id)
        consult.completed = True

    async def bridge_with(self, other: GatewaySession, *, monitor_dtmf: bool = False, tap_audio: bool = False) -> None:
        # Call control joins the consulted person to the caller.
        await self._complete()

    async def attended_refer_with(self, other: GatewaySession) -> None:
        await self._complete()

    async def shutdown(self) -> None:
        # The end of this session ends the call, unless call control has
        # already ended it or taken this session off it: it then refuses.
        if self.left:
            return
        await self.hangup("session_end")


@dataclass
class KeptConsultGatewaySession(GatewaySession):
    """The consult agent's session on a kept call. Call control attached its
    socket to the person's leg; its only action is to end the consult, sent as
    the first session's cancel."""

    transport: BaseTransport
    session_id: str
    leg_id: str
    consult: KeptConsult
    keeps_call: bool = True

    async def hangup(self, reason: str) -> None:
        await self.shutdown()

    async def shutdown(self) -> None:
        consult = self.consult
        if consult.completed or not consult.consult_id:
            return
        parent = consult.parent
        try:
            await parent.actions.act(parent.kept, "cancel", consultId=consult.consult_id)
        except CallctlActionError as e:
            logger.bind(session_id=self.session_id, status=e.status, code=e.code).warning("kept consult: cancel not done")

    async def transfer(self, req: TransferRequest) -> None:
        raise RuntimeError("the consult agent of a kept call cannot transfer")


def deadline_from(ends_at: Any) -> Optional[float]:
    """Call control's ``endsAt`` (ISO 8601, UTC) as epoch seconds, or None."""
    if not isinstance(ends_at, str) or not ends_at:
        return None
    try:
        return datetime.fromisoformat(ends_at.replace("Z", "+00:00")).timestamp()
    except ValueError:
        logger.warning(f"endsAt {ends_at!r} is not a time: the worker's own limit applies")
        return None
