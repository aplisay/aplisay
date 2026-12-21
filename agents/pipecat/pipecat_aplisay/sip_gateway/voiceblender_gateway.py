"""Voiceblender SIP gateway implementation.

Architecture (see `docs/voiceblender-integration.md` for the long-form note):

- **Voiceblender** (https://github.com/voiceblender/voiceblender) is a Go-based
  programmable voice platform that terminates SIP, owns the RTP media plane,
  and exposes a REST + WebSocket (`VSI`) control surface. It treats Pipecat as
  a "pluggable AI agent" attached to a leg via REST.

- **Media path**: voiceblender opens an outbound WebSocket *from* the
  voiceblender process *to* the worker, carrying ``pipecat.Frame`` protobufs
  at 16 kHz mono. On the worker side we receive that WebSocket on
  :func:`pipecat_aplisay.worker.voiceblender_agent` and wrap it in a
  ``FastAPIWebsocketTransport`` configured with
  ``pipecat.serializers.protobuf.ProtobufFrameSerializer`` — no custom
  serializer to write.

- **Control path**: this gateway holds two long-lived connections:

  * **HTTP client** (:class:`httpx.AsyncClient`) to voiceblender's REST API
    for ``POST /v1/legs/{id}/answer``, ``POST /v1/legs/{id}/agent``,
    ``DELETE /v1/legs/{id}``, ``POST /v1/legs/{id}/transfer``, and outbound
    ``POST /v1/legs``.

  * **VSI WebSocket** (`GET /v1/vsi`) — voiceblender's event stream. The
    subscriber loop watches for ``leg.ringing`` (inbound dispatch trigger),
    ``leg.transfer_progress``/``_completed``/``_failed`` (transfer state
    machine), and ``leg.disconnected`` (session teardown).

- **Inbound dispatch**: when ``leg.ringing`` arrives the subscriber resolves
  the target agent (via the same lookup chain as the FreeSWITCH and Daily
  paths — registration, trunk+number, number), reserves a ``session_id``,
  POSTs ``/answer`` then ``/agent`` with our worker's per-session WebSocket
  URL, and registers a pending-attach entry. When voiceblender then dials
  the WS, the worker's WS handler resolves the pending entry to find the
  agent + leg id and brings up a :class:`CallSession`.

- **Inbound by dispatch** (``VOICEBLENDER_INBOUND=dispatch``): call control
  sits in front of the engine and owns every ringing call in. The subscriber
  then does nothing on an inbound ``leg.ringing``. Call control hands a leg
  over with ``POST /dispatch`` (``kind: "inbound"``), and from the answer on
  the flow is the one above. See ``docs/voiceblender-integration.md``.

- **Outbound originate**: ``POST /v1/legs`` is called with the agent
  WebSocket URL pre-set, then we wait for the resulting WS attach the same
  way the FreeSWITCH path waits for mod_audio_stream to call back.

Headers and the SIP wire contract from section 6 of the architecture doc are
preserved where voiceblender exposes them — ``X-Aplisay-Trunk``,
``X-Aplisay-PhoneRegistration``, ``X-Aplisay-Call-Id`` etc. arrive in the
``leg.ringing`` event's ``sip_headers`` field on inbound (voiceblender
``LegRingingData.SIPHeaders``) and are stamped on the outbound INVITE.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import uuid

# Pending-attach expiry (P6). Legs answer within seconds; 120 s is well
# past any real ring-to-WebSocket delay, and the sweep interval keeps the
# check cheap.
_PENDING_SWEEP_INTERVAL_SECS = 60.0
_PENDING_MAX_AGE_SECS = 120.0
_AGENT_REMOVAL_RETRY_SECS = 1.0

# VOICEBLENDER_INBOUND: who acts on a ringing call in.
INBOUND_EVENTS = "events"  # this gateway, on leg.ringing
INBOUND_DISPATCH = "dispatch"  # call control, which then hands the leg over
# How long the end of a leg that nothing waited for is kept.
_EARLY_END_SECS = 10.0
from dataclasses import dataclass, field, replace
from typing import Any, Awaitable, Callable, Optional

import httpx
import websockets
from loguru import logger
from pipecat.transports.base_transport import BaseTransport

from .. import call_max_length, http_client
from .base import (
    ConsultStateMixin,
    GatewaySession,
    GatewaySessionParams,
    InboundCallContext,
    OutboundCallParams,
    SipGateway,
    TransferRequest,
    collect_sip_headers,
    normalise_display_name,
)
from .engine_trunk import HeldTrunk, HeldTrunkSpec
from .kept_session import CallctlActions, KeptCall, KeptConsult, KeptConsultGatewaySession, KeptGatewaySession


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


@dataclass
class PendingAttach:
    """Bookkeeping for an inbound leg between VSI ``leg.ringing`` and the
    matching WebSocket arrival on ``/voiceblender/agent/{session_id}``.

    Populated by the VSI subscriber after agent resolution; consumed by
    :func:`pipecat_aplisay.worker.voiceblender_agent` when the WS opens.
    """

    session_id: str
    leg_id: str
    instance: dict
    agent: dict
    inbound_ctx: InboundCallContext
    created_at: float
    # Set for a call that call control keeps (kept_session.py).
    kept: Optional[KeptCall] = None


# Routing roles for the recording of a bridged part: each listener leg hears one party.
_PARTY_ROLES = ("bridge-caller", "bridge-target")
_LISTEN_ROLES = ("listen-bridge-caller", "listen-bridge-target")
LISTEN_SIDES = ("caller", "target")
# How long a listener leg's socket has to open before its channel is given up.
_LISTENER_OPEN_SECS = 5.0


@dataclass
class LegListeners:
    """Two listen-only legs in a bridge room, one for each party, and where
    their audio goes. Index 0 is the caller, 1 the target."""

    room_id: str
    joiner: Any
    legs: dict[int, str] = field(default_factory=dict)
    opened: tuple[asyncio.Event, asyncio.Event] = field(
        default_factory=lambda: (asyncio.Event(), asyncio.Event())
    )


@dataclass
class Handoff:
    """The answer given to one "take this leg" request from call control.

    Kept for a while so that a repeat of the same request gets the same
    answer and has no second effect.
    """

    result: "asyncio.Future[tuple[int, dict]]"
    created_at: float


# Type alias for the worker's resolver callback. The gateway has no
# api_client dependency itself — the worker injects a resolver that does the
# usual phone-registration / number lookup. This keeps the gateway pure and
# easy to test without spinning up an HTTP client to llm-agent.
# (instance, agent, origin). ``origin`` is the worker's ``_InboundOrigin``
# (registration/trunk transfer-mode context); typed ``Any`` here to avoid a
# gateway→worker import cycle — the gateway only reads its attributes.
AgentResolver = Callable[[dict], Awaitable[Optional[tuple[dict, dict, Any]]]]


@dataclass
class _VbGatewaySession(GatewaySession):
    transport: BaseTransport
    session_id: str
    leg_id: str
    _gateway: "VoiceblenderSipGateway"
    # Set once this leg is one half of an installed room bridge (native
    # dial_bridge or consultative finalise). From then on the bridged call
    # belongs to the two humans — the worker session's teardown must NOT
    # delete the leg (the room reaps itself when the legs BYE).
    bridged: bool = False
    # The bridge-room id and the peer (transfer-target) leg id, recorded
    # when this session installs a bridge — needed by the human-to-agent
    # takeover (``options.bridgedTransferToAgent``) to drop the target and
    # pull this leg back out of the room.
    bridge_room_id: Optional[str] = None
    bridge_peer_leg_id: Optional[str] = None
    _agent_removal: Optional[asyncio.Task] = None
    # The call's deadline (call_max_length.py). The gateway ends a bridge then.
    call_deadline: Optional[float] = None

    async def hangup(self, reason: str) -> None:
        if self.bridged:
            logger.bind(leg_id=self.leg_id, reason=reason).info(
                "voiceblender hangup skipped — leg is part of a live bridge"
            )
            return
        logger.bind(leg_id=self.leg_id, reason=reason).info("voiceblender hangup")
        await self._gateway._call_api(
            "DELETE",
            f"/v1/legs/{self.leg_id}",
            {"reason": _vb_reason_for(reason)},
            raise_on_error=False,
        )

    async def send_dtmf(self, digits: str) -> None:
        """Play ``digits`` as out-of-band RFC 4733 DTMF toward the caller.

        voiceblender owns the SIP+RTP media plane (it already decodes inbound
        DTMF from telephone-event and republishes it on VSI), so we ask it to
        emit the tones on this leg via its REST surface — mirroring the
        inbound ``dtmf.received`` path in the opposite direction. ``digits``
        is pre-validated to 0-9, * and # by the caller.
        """
        logger.bind(leg_id=self.leg_id, digits=digits).info("voiceblender send_dtmf")
        await self._gateway._call_api(
            "POST",
            f"/v1/legs/{self.leg_id}/dtmf",
            {"digits": digits},
        )

    async def transfer(self, req: TransferRequest) -> None:
        """Route the transfer through voiceblender's REST surface.

          - ``blind``: voiceblender ``mode: "blind"`` — in-dialog REFER.
          - ``consultative``: full LiveKit-parity warm-transfer flow.
            Dial a consult leg with our worker's WS attached, spawn a
            TransferAgent CallSession on the consult side; accept/
            reject tools on the TransferAgent finalise via
            ``bridge_with`` or ``shutdown``. Returns immediately —
            the bot polls ``transfer_status`` for the outcome. See
            ``docs/call-transfers.md``.

        Legacy ``operation="consult"`` is normalised to
        ``"consultative"`` upstream by ``CallSession._on_transfer``;
        ``"bridged"`` is normalised to ``blind`` + ``force_bridged=True``
        — neither name reaches this method directly any more.
        """
        op = req.operation or "blind"
        if op == "consultative":
            await self._do_consultative(req)
            return
        if op != "blind":
            raise RuntimeError(
                f"voiceblender: unknown transfer operation {op!r} "
                "(expected 'blind' or 'consultative')"
            )

        # force_bridged (typically a registration endpoint that can't
        # honour REFER) takes the native room-bridge path: dial the
        # target as a fresh agent-less leg, then drop both legs into a
        # voiceblender room so media stays inside the platform. Plain
        # blind otherwise issues an in-dialog REFER.
        if req.force_bridged:
            await self._do_dial_bridge(req)
            return

        # Voiceblender's ``POST /v1/legs/{id}/transfer`` body is just
        # ``{target: <SIP URI>, replaces_leg_id?}`` — blind vs attended is
        # implied by the absence/presence of ``replaces_leg_id`` (no ``mode``
        # field). ``target`` must be a routable SIP URI, so run a bare E.164
        # through the same trunk-route helper as originate.
        body: dict[str, Any] = {
            "target": self._gateway._target_uri(req.destination),
        }
        logger.bind(leg_id=self.leg_id, mode="blind", target=req.destination).info(
            "voiceblender transfer (blind REFER)"
        )
        await self._gateway._call_api(
            "POST", f"/v1/legs/{self.leg_id}/transfer", body
        )

    async def _do_dial_bridge(self, req: TransferRequest) -> None:
        """Native blind bridged transfer for voiceblender.

        Dials ``req.destination`` as a fresh outbound leg with NO agent
        attached (omit the ``agent`` field so no bot WS is opened), then
        room-bridges it with this leg via :meth:`_bridge_legs`. Media
        stays inside voiceblender — no carrier REFER — so it works on
        registrations/trunks that don't honour REFER.

        NOTE: depends on ``POST /v1/legs`` accepting an agent-less
        origination (returning a leg that simply rings the PSTN target).
        Flagged for live verification against the voiceblender external
        API — if the server requires an ``agent``, this needs the API to
        grow an explicit "bridge-only" origination mode.
        """
        body: dict[str, Any] = {
            "type": "sip",
            "to": self._gateway._transfer_target_uri(req),
            # With no caller id for the transfer, the caller's own number.
            "from": (req.caller_id_override or req.origin_caller_id or "").lstrip("+"),
            "headers": _transfer_headers_for(req),
            "app_id": self._gateway.app_id,
            "custom_data": {"bridge_of": self.leg_id},
        }
        # No SRTP offer of our own here: this leg's answer is not waited for,
        # so a far end that refuses SRTP could not be dialled again.
        if req.srtp is False:
            body["srtp"] = False
        logger.bind(
            original_leg_id=self.leg_id, target=req.destination, mode="dial_bridge"
        ).info("voiceblender transfer (native dial+bridge): dialing target")

        resp = await self._gateway._post_out_leg(body, b2bua=req.b2bua_gateway_ip)
        new_leg_id = (resp or {}).get("id") or (resp or {}).get("leg_id")
        if not new_leg_id:
            raise RuntimeError(
                f"voiceblender dial_bridge: POST /v1/legs did not return a leg id: {resp!r}"
            )
        try:
            # The engine answers 400 when a ringing leg is put in a room.
            await self._gateway._await_connected(new_leg_id, timeout=45.0)
            # The target joins first: if the caller's leg then cannot join,
            # the caller is still with the agent.
            room_id = await self._bridge_legs(new_leg_id, self.leg_id)
        except BaseException:
            # BaseException: the transfer is cancelled when the caller hangs up.
            await self._gateway._call_api(
                "DELETE", f"/v1/legs/{new_leg_id}", None, raise_on_error=False
            )
            raise
        self.bridged = True
        self.bridge_room_id = room_id
        self.bridge_peer_leg_id = new_leg_id
        logger.bind(
            original_leg=self.leg_id, target_leg=new_leg_id, room=room_id
        ).info("voiceblender dial_bridge: caller bridged to target leg")
        if not (req.monitor_dtmf or req.tap_audio):
            # The engine keeps a leg's agent when the leg joins a room, and the
            # agent then takes audio the room needs. A monitored bridge is left
            # alone: its session ends its own pipeline once the watch is armed.
            # Not awaited: the engine closes the agent's socket first, and that
            # ends the session that is still waiting for this transfer.
            self._agent_removal = asyncio.create_task(
                self._remove_agent(), name=f"vb-bridge-agent-off-{self.leg_id}"
            )

    async def _remove_agent(self) -> None:
        """Stop the agent on this leg, now that the leg is bridged."""
        for last in (False, True):
            try:
                await self._gateway._call_api(
                    "DELETE", f"/v1/legs/{self.leg_id}/agent", None
                )
                return
            except Exception as e:  # noqa: BLE001
                gone = "-> 404 " in str(e)
                if gone or self._gateway._bridge_rooms.get(self.leg_id) is None:
                    return  # No agent is attached, or the bridge has ended.
                if last:
                    logger.bind(leg_id=self.leg_id).error(
                        f"voiceblender dial_bridge: the agent is still on a bridged leg: {e}"
                    )
                    return
                await asyncio.sleep(_AGENT_REMOVAL_RETRY_SECS)

    async def _do_consultative(
        self,
        req: TransferRequest,
        *,
        retry_of: Optional[str] = None,
        refused: Optional[BaseException] = None,
    ) -> None:
        """Fire-and-forget consultative-transfer initiation.

        Mirrors the sipbridge contract (``LiveKit-parity, returns
        immediately, accept/reject tools on the consult bot drive the
        rest``). Voiceblender's ``POST /v1/legs`` originates an
        outbound leg with an attached agent; we tell it to dial our
        worker's per-session WS as soon as the third party answers.

        See ``docs/call-transfers.md`` for the canonical sequence.

        ``retry_of`` and ``refused`` are set on the one further dial with
        plain RTP: the consult leg that was refused, and what it ended with.
        """
        consult_session_id = f"vb-consult-{uuid.uuid4()}"
        self._gateway.register_consult_session(
            consult_session_id=consult_session_id,
            parent_session_id=self.session_id,
            transfer_prompt_template=req.transfer_prompt_template or "",
            parent_transcript=req.parent_transcript or "",
        )

        body: dict[str, Any] = {
            "type": "sip",
            "to": self._gateway._target_uri(req.destination),
            "from": (req.caller_id_override or "").lstrip("+"),
            "app_id": self._gateway.app_id,
            "custom_data": {"consult_of": self.leg_id},
        }
        route = _srtp_route(req.aplisay_id, req.registration_endpoint_id, body["to"])
        body["srtp"] = self._gateway._offers_srtp(req.srtp, route)
        logger.bind(
            original_leg_id=self.leg_id,
            consult_session_id=consult_session_id,
            target=req.destination,
        ).info("voiceblender consultative: dialing third party")

        try:
            resp = await self._gateway._post_out_leg(body, refused=refused)
        except Exception:
            self._gateway.clear_consult_session(consult_session_id)
            raise

        consult_leg_id = (resp or {}).get("id") or (resp or {}).get("leg_id")
        if not consult_leg_id:
            self._gateway.clear_consult_session(consult_session_id)
            raise RuntimeError(
                f"voiceblender consultative: POST /v1/legs did not return a leg id: {resp!r}"
            )
        if retry_of and self._gateway.get_consult_call_id(self.session_id) != retry_of:
            # The parent call ended while the engine placed this leg.
            self._gateway.clear_consult_session(consult_session_id)
            await self._gateway._call_api(
                "DELETE", f"/v1/legs/{consult_leg_id}", None, raise_on_error=False
            )
            raise RuntimeError("voiceblender consultative: the call ended, consult leg hung up")
        self._gateway.set_consult_call_id(self.session_id, consult_leg_id)
        # Kept for attended_refer_with: the Refer-To must name the URI we dialled.
        self._gateway._consult_targets[consult_leg_id] = body["to"]

        # Voiceblender's WS handler discriminates inbound vs outbound vs
        # consult by walking ``pending_attaches`` — we stash a
        # PendingAttach with empty agent/instance (matches the regular
        # outbound originate pattern) so the handler picks the right
        # branch. The consult-specific branch is keyed off
        # ``consult_payload(session_id)``, which is the mixin's
        # ``_consult_payloads`` map we already populated above.
        self._gateway.pending_attaches[consult_session_id] = PendingAttach(
            session_id=consult_session_id,
            leg_id=consult_leg_id,
            instance={},
            agent={},
            inbound_ctx=InboundCallContext(
                session_id=consult_session_id,
                called_id=req.destination,
                caller_id=req.caller_id_override,
                aplisay_id=None,
                raw={"leg_id": consult_leg_id, "consult_of": self.session_id},
            ),
            created_at=asyncio.get_running_loop().time(),
        )
        # Made here, not by the wait, so that the reason a leg ended with can
        # be read once the wait is over.
        answer = self._gateway._answer_gate(consult_leg_id)

        async def connect() -> None:
            await self._gateway._connect_then_attach(consult_leg_id, consult_session_id)
            refusal = answer.exception() if answer.done() and not answer.cancelled() else None
            if (
                body.get("srtp")
                and _srtp_refused(refusal)
                # The parent call is still there and this is still its consult.
                and self._gateway.get_consult_call_id(self.session_id) == consult_leg_id
            ):
                # What sipbridge does: dial once more with plain RTP.
                self._gateway._note_srtp_refused(route, body["to"], refusal)
                try:
                    await self._do_consultative(
                        replace(req, srtp=False), retry_of=consult_leg_id, refused=refusal
                    )
                except Exception as e:  # noqa: BLE001
                    logger.bind(target=req.destination).warning(
                        f"voiceblender consultative: plain RTP dial failed: {e}"
                    )

        # Fire-and-forget: wait for the third party to answer, then attach our
        # worker as the leg's Pipecat agent so VB dials the consult WS.
        asyncio.create_task(connect(), name=f"vb-consult-attach-{consult_session_id}")
        logger.bind(
            consult_leg_id=consult_leg_id,
            consult_session_id=consult_session_id,
        ).info("voiceblender consultative: consult leg requested; "
               "TransferAgent will spawn when WS arrives")

    async def bridge_with(
        self, other: GatewaySession, *, monitor_dtmf: bool = False, tap_audio: bool = False
    ) -> None:
        """Install a media bridge between this leg and ``other``'s leg.

        Voiceblender's native bridge primitive is room-based: create a
        temporary room, move both legs into it, the room's mixer joins
        the audio. The bots drop out as their WS attachments are
        removed when the legs leave the agent-attached state.

        ``POST /v1/rooms`` to create, then ``POST /v1/rooms/{room}/legs``
        with each leg id. The engine keeps the room: the gateway deletes
        it when either leg ends, which hangs up the other.

        ``monitor_dtmf`` records the bridge topology (room + peer leg) on
        this session so a human-to-agent takeover watcher can be armed —
        the DTMF events themselves arrive on the VSI stream regardless.
        """
        if not isinstance(other, _VbGatewaySession):
            raise NotImplementedError(
                f"voiceblender bridge_with: peer must be _VbGatewaySession, "
                f"got {type(other).__name__}"
            )
        room_id = await self._bridge_legs(self.leg_id, other.leg_id)
        self.bridged = True
        other.bridged = True
        self.bridge_room_id = room_id
        self.bridge_peer_leg_id = other.leg_id
        logger.bind(
            parent_leg=self.leg_id, consult_leg=other.leg_id, room=room_id,
            monitor_dtmf=monitor_dtmf,
        ).info("voiceblender bridge_with: legs joined in consult-bridge room")

    async def attended_refer_with(self, other: GatewaySession) -> None:
        """Finalise a consultative transfer by attended REFER with Replaces.

        ``POST /v1/legs/{id}/transfer`` on this (caller) leg with
        ``replaces_leg_id`` set to the consult leg. Voiceblender builds the
        ``Refer-To: <target>?Replaces=...`` from the consult leg's dialog,
        and hangs up both legs once the REFER succeeds. ``target`` is the
        URI we dialled for the consult leg. Raising ``NotImplementedError``
        makes the caller fall back to :meth:`bridge_with`.
        """
        if not isinstance(other, _VbGatewaySession):
            raise NotImplementedError(
                f"voiceblender attended_refer_with: peer must be _VbGatewaySession, "
                f"got {type(other).__name__}"
            )
        target = self._gateway._consult_targets.pop(other.leg_id, None)
        if not target:
            raise NotImplementedError(
                f"voiceblender attended_refer_with: no dialled URI for consult "
                f"leg {other.leg_id}"
            )
        logger.bind(
            leg_id=self.leg_id, consult_leg_id=other.leg_id, mode="attended"
        ).info("voiceblender transfer (attended REFER + Replaces)")
        await self._gateway._call_api(
            "POST",
            f"/v1/legs/{self.leg_id}/transfer",
            {"target": target, "replaces_leg_id": other.leg_id},
        )

    async def _bridge_legs(self, leg_a: str, leg_b: str) -> str:
        """Create a temporary voiceblender room and move both legs into
        it so the room mixer joins their audio. Returns the room id.

        Shared by :meth:`bridge_with` (consultative finalisation) and
        :meth:`_do_dial_bridge` (native blind bridged transfer). The
        engine keeps the room until it is deleted. ``leg_a``
        is joined first. Both legs must be answered: the engine refuses
        a ringing one.

        On return both legs are in the gateway's ``_bridge_rooms``, so the
        room goes when either leg ends. On a failure, or when a leg ends
        while the legs join, the room is removed and the error is raised.
        """
        gw = self._gateway
        legs = (leg_a, leg_b)
        room_id = f"bridge-{uuid.uuid4()}"
        # Create the temporary bridge room. Voiceblender's
        # ``POST /v1/rooms`` body is documented to accept ``id`` for
        # caller-chosen naming; if the server doesn't honour it, we
        # fall back to the server-assigned id from the response.
        try:
            # Marked like our legs, so another controller of the same engine
            # can tell the room is ours.
            resp = await self._gateway._call_api(
                "POST", "/v1/rooms", {"id": room_id, "app_id": self._gateway.app_id}
            )
            if resp and isinstance(resp.get("id"), str):
                room_id = resp["id"]
        except Exception as e:  # noqa: BLE001
            raise RuntimeError(
                f"voiceblender _bridge_legs: room create failed: {e}"
            ) from e

        for leg_id in legs:
            gw._bridging[leg_id] = False
        try:
            for leg_id in legs:
                await gw._call_api(
                    "POST",
                    f"/v1/rooms/{room_id}/legs",
                    {"leg_id": leg_id},
                )
            if any(gw._bridging.get(leg_id) for leg_id in legs):
                raise RuntimeError(
                    "voiceblender _bridge_legs: a leg ended while the bridge was set up"
                )
        except BaseException:
            # BaseException: a cancelled transfer must not leave the room either.
            # Deleting a room hangs up the legs in it, so they are taken out
            # first. If one cannot be, the room is left rather than end a call.
            safe = True
            for leg_id in legs:
                if gw._bridging.get(leg_id):
                    continue  # This leg has ended.
                try:
                    await gw._call_api(
                        "DELETE", f"/v1/rooms/{room_id}/legs/{leg_id}", None
                    )
                except Exception as e:  # noqa: BLE001
                    safe = False
                    logger.bind(leg_id=leg_id, room=room_id).warning(
                        f"voiceblender _bridge_legs: room kept, leg not taken out: {e}"
                    )
            if safe:
                await gw._call_api(
                    "DELETE", f"/v1/rooms/{room_id}", None, raise_on_error=False
                )
            raise
        finally:
            for leg_id in legs:
                gw._bridging.pop(leg_id, None)
        for leg_id in legs:
            gw._bridge_rooms[leg_id] = room_id
        gw._limit_bridge(room_id, self.call_deadline)
        return room_id

    async def takeover_to_agent(self, *, agent_ws_session_id: str) -> None:
        """Finalise a human-to-agent takeover on this (caller) leg: hang
        up the bridged transfer-target leg, pull this leg back out of the
        bridge room, and re-attach a Pipecat agent so voiceblender dials
        ``/voiceblender/agent/{agent_ws_session_id}``. The worker must
        have stashed a TakeoverPayload for that session id first. See
        ``bridged_transfer.py``."""
        peer = self.bridge_peer_leg_id
        room = self.bridge_room_id
        # Forget the bridge first: the target's leg ending must not end this one.
        self._gateway._bridge_rooms.pop(self.leg_id, None)
        if room:
            # The incoming agent's session keeps the call's deadline.
            self._gateway._cancel_bridge_limit(room)
        if peer:
            self._gateway._bridge_rooms.pop(peer, None)
            await self._gateway._call_api(
                "DELETE",
                f"/v1/legs/{peer}",
                {"reason": "normal"},
                raise_on_error=False,
            )
        if room:
            try:
                await self._gateway._call_api(
                    "DELETE", f"/v1/rooms/{room}/legs/{self.leg_id}", None
                )
            except Exception as e:  # noqa: BLE001
                # Deleting the room now would hang this leg up.
                logger.bind(leg_id=self.leg_id, room=room).warning(
                    f"voiceblender takeover: room kept, leg not taken out: {e}"
                )
            else:
                # The engine keeps an empty room.
                await self._gateway._call_api(
                    "DELETE", f"/v1/rooms/{room}", None, raise_on_error=False
                )
        self.bridged = False
        self.bridge_room_id = None
        self.bridge_peer_leg_id = None
        try:
            await self._gateway._attach_pipecat(self.leg_id, agent_ws_session_id)
        except RuntimeError as e:
            if "agent already attached" not in str(e):
                raise
            # The engine drops an agent whose socket has closed only when the
            # leg's next audio arrives. Stop that agent, then attach once more.
            # Safe only while no live agent can be on the leg here, and on an
            # engine from v1.0.0 on: an older one lets the stopped agent's
            # clean-up remove the new one.
            await self._gateway._call_api(
                "DELETE", f"/v1/legs/{self.leg_id}/agent", None, raise_on_error=False
            )
            await self._gateway._attach_pipecat(self.leg_id, agent_ws_session_id)

    async def shutdown(self) -> None:
        # Best-effort hangup. The VSI ``leg.disconnected`` listener will also
        # try to clean up; both paths are idempotent (``DELETE`` is a no-op
        # if the leg has already gone).
        await self.hangup("Session closed")
        # P6: ``set_consult_call_id`` had no matching clear on this
        # gateway either — one id per completed warm transfer, forever.
        self._gateway.clear_consult_call_id(self.session_id)
        self._gateway._handed_legs.pop(self.leg_id, None)


class VoiceblenderSipGateway(ConsultStateMixin, SipGateway):
    """Talks to a voiceblender instance over REST + VSI WebSocket.

    The gateway owns:

    - a single :class:`httpx.AsyncClient` for REST control,
    - a single VSI WebSocket subscriber task that fans out events to
      per-leg handlers,
    - a ``pending_attaches`` map (session_id → :class:`PendingAttach`) that
      bridges the inbound dispatch decision (made at ``leg.ringing``) to the
      WS handler that builds the Pipecat transport.

    All app-level state (live call sessions, agent lookup) is held outside
    the gateway. The worker registers itself via ``set_agent_resolver`` and
    ``set_session_lookup`` so the gateway can react to VSI events without
    pulling api_client / FastAPI into its own dependency graph.
    """

    name = "voiceblender"

    def __init__(self) -> None:
        base = os.environ.get("VOICEBLENDER_BASE_URL", "http://voiceblender:8080")
        self.base_url = base.rstrip("/")
        self.api_key = os.environ.get("VOICEBLENDER_API_KEY")
        self.app_id = os.environ.get("VOICEBLENDER_APP_ID", "aplisay-pipecat")
        # Worker's externally-reachable base URL that voiceblender will dial
        # for the audio WS — typically ``ws://pipecat-worker:8082`` inside the
        # compose network, or a public URL in cloud deploys.
        self.worker_ws_base = os.environ.get(
            "VOICEBLENDER_WORKER_WS_BASE", "ws://pipecat-worker:8082"
        ).rstrip("/")
        self.callctl_actions = CallctlActions()
        # The hand-back context of each kept session that transferred, by its
        # session id: what a hand-back's new agent is told (bridged_transfer.py).
        self.kept_handbacks: dict[str, Any] = {}
        # Optional shared secret for VSI subscription (sent as Bearer).
        self.vsi_token = (
            os.environ.get("VOICEBLENDER_VSI_TOKEN") or self.api_key or None
        )

        # Outbound next-hop, derived from the platform-wide ``PIPECAT_SIP_*``
        # triple (same source sipbridge uses — see
        # ``sipbridge_gateway._outbound_target_uri``). Voiceblender has no
        # trunk config of its own: ``POST /v1/legs`` dials whatever SIP URI we
        # hand it, so the worker is responsible for turning a bare E.164 into a
        # routable ``sip:<e164>@<sbc>`` URI plus digest ``auth``. ``SIP_DOMAIN``
        # on the container stamps the From host from ``PIPECAT_SIP_FROM_DOMAIN``.
        self.outbound_sbc = os.environ.get("PIPECAT_SIP_OUTBOUND")
        self.sip_username = os.environ.get("PIPECAT_SIP_USERNAME")
        self.sip_password = os.environ.get("PIPECAT_SIP_PASSWORD")
        self.sip_from_domain = os.environ.get("PIPECAT_SIP_FROM_DOMAIN")
        # VOICEBLENDER_ENGINE_TRUNK: the engine holds the credentials as a
        # trunk, and a leg to the SBC names it in place of sending them.
        self.held_trunk: Optional[HeldTrunk] = None
        self._warm_task: Optional[asyncio.Task] = None
        if (os.environ.get("VOICEBLENDER_ENGINE_TRUNK") or "").strip().lower() in ("1", "true", "yes", "on"):
            if not (self.outbound_sbc and self.sip_username and self.sip_password):
                raise RuntimeError(
                    "VOICEBLENDER_ENGINE_TRUNK needs PIPECAT_SIP_OUTBOUND, "
                    "PIPECAT_SIP_USERNAME and PIPECAT_SIP_PASSWORD"
                )
            self.held_trunk = HeldTrunk(
                HeldTrunkSpec(
                    owner="pipecat",
                    peer=f"sip:{_strip_sip_scheme(self.outbound_sbc)}",
                    username=self.sip_username,
                    password=self.sip_password,
                ),
                lambda *a, **k: self._call_api(*a, **k),
            )

        mode = (os.environ.get("VOICEBLENDER_INBOUND") or INBOUND_EVENTS).strip().lower()
        if mode not in (INBOUND_EVENTS, INBOUND_DISPATCH):
            raise RuntimeError(
                f"unsupported VOICEBLENDER_INBOUND={mode!r} "
                f"(expected {INBOUND_EVENTS!r} or {INBOUND_DISPATCH!r})"
            )
        self.inbound_mode = mode
        # Dispatch mode: answers given, by handoff id, and the legs taken
        # (leg id -> session id).
        self._handoffs: dict[str, Handoff] = {}
        self._handed_legs: dict[str, str] = {}

        self.pending_attaches: dict[str, PendingAttach] = {}
        self._sweeper_task: Optional[asyncio.Task] = None
        # Strong references to in-flight VSI event handlers, and the
        # per-leg tail of each serial handler chain (P6).
        self._event_tasks: set = set()
        self._leg_chains: dict[str, asyncio.Task] = {}
        # session_id → leg_id; the WS handler stores this when the WS opens
        # so the VSI subscriber can map leg-level events (transfer, hangup)
        # to the right call session.
        self._session_to_leg: dict[str, str] = {}
        self._leg_to_session: dict[str, str] = {}

        # Injected by the worker — see ``set_agent_resolver`` /
        # ``set_session_lookup``.
        self._resolve_agent: Optional[AgentResolver] = None
        self._session_lookup: Optional[Callable[[str], Optional[Any]]] = None

        self._vsi_task: Optional[asyncio.Task] = None
        self._stop = asyncio.Event()

        # Outbound originate: pending futures keyed by session_id. POST
        # ``/v1/legs`` returns synchronously with a leg_id, but the WS that
        # voiceblender opens to us is what unblocks the originate caller.
        self._pending_outbound: dict[str, asyncio.Future[_VbGatewaySession]] = {}

        # Outbound answer gate, keyed by leg_id. ``POST /v1/legs`` returns with
        # the leg in ``ringing``; the Pipecat agent can only be attached once
        # the remote answers (``leg.connected`` on VSI). originate()/consult
        # create this future before the POST and await it, then attach the
        # agent. The VSI subscriber resolves it on ``leg.connected`` or fails
        # it on ``leg.disconnected`` before connect (busy / no-answer / 401).
        self._pending_connected: dict[str, asyncio.Future[None]] = {}
        # Legs that ended with nothing waiting for their answer: the reason and
        # the time. The engine can end a leg before it has answered the request
        # that placed it.
        self._early_ends: dict[str, tuple[str, float]] = {}
        # Routes that refused SRTP, and when: see ``_offers_srtp``.
        self._srtp_refusals: dict[str, float] = {}

        # Per-session leg-disconnected signals — set by the VSI subscriber
        # when ``leg.disconnected`` fires. The /voiceblender/agent WS
        # handler awaits this for outbound calls, where the dispatch task
        # (not the WS handler) owns running the pipeline; the handler
        # itself just needs to stay alive long enough for the dispatch
        # task to drive the transport.
        self._leg_done_events: dict[str, asyncio.Event] = {}

        # Warm-transfer state (LiveKit-parity) — shared mixin.
        self._init_consult_state()
        # consult leg_id -> the SIP URI it was dialled at (attended REFER).
        self._consult_targets: dict[str, str] = {}
        # leg id -> room id, for both legs of a bridged transfer.
        self._bridge_rooms: dict[str, str] = {}
        # Legs whose bridge is being set up. True once such a leg has ended.
        self._bridging: dict[str, bool] = {}
        # room id -> the timer that ends the bridge at the call's deadline.
        self._bridge_limits: dict[str, Any] = {}
        self._bridge_limit_tasks: set[asyncio.Task] = set()

        # Human-to-agent transfer watchers (``options.bridgedTransferToAgent``):
        # async callbacks keyed by the TRANSFER-TARGET leg id. While a
        # monitored bridge is up, ``dtmf.received`` events for that leg are
        # routed here (the target leg has no CallSession of its own). A second
        # map keyed the same way carries teardown callbacks fired when either
        # bridged leg disconnects. See ``bridged_transfer.py``.
        self._bta_digit_watchers: dict[str, Callable[[str], Awaitable[None]]] = {}
        self._bta_gone_watchers: dict[str, Callable[[], None]] = {}
        # Bridged-segment transcription (``options.bridgedTransferTranscribe``):
        # final stt.text events for a bridged human leg, keyed by leg id.
        self._bta_stt_watchers: dict[str, Callable[[str], Awaitable[None]]] = {}
        # The listener legs of recorded bridges, by session id.
        self._leg_listeners: dict[str, LegListeners] = {}

    # ---- Human-to-agent transfer watchers --------------------------------

    def register_bta_watcher(
        self,
        target_leg_id: str,
        caller_leg_id: str,
        on_digit: Callable[[str], Awaitable[None]],
        on_gone: Callable[[], None],
    ) -> None:
        """Route ``dtmf.received`` for ``target_leg_id`` to ``on_digit`` and
        fire ``on_gone`` (idempotently) when either bridged leg disconnects."""
        self._bta_digit_watchers[target_leg_id] = on_digit
        self._bta_gone_watchers[target_leg_id] = on_gone
        # Caller-leg death also ends the watch; map it to the same teardown.
        self._bta_gone_watchers[caller_leg_id] = on_gone

    def register_stt_watcher(
        self, leg_id: str, on_text: Callable[[str], Awaitable[None]]
    ) -> None:
        """Route final ``stt.text`` VSI events for ``leg_id`` (a bridged
        human leg being transcribed via the container's native STT) to
        ``on_text``. See ``bridge_transcript.py``."""
        self._bta_stt_watchers[leg_id] = on_text

    def clear_bta_watcher(self, *leg_ids: str) -> None:
        for leg_id in leg_ids:
            self._bta_digit_watchers.pop(leg_id, None)
            self._bta_gone_watchers.pop(leg_id, None)
            self._bta_stt_watchers.pop(leg_id, None)

    async def start_leg_stt(
        self, leg_id: str, *, provider: str, language: Optional[str]
    ) -> None:
        """Start voiceblender's native real-time STT on a leg
        (``POST /v1/legs/{id}/stt``). Finals arrive as ``stt.text`` VSI
        events routed via :meth:`register_stt_watcher`."""
        body: dict[str, Any] = {"provider": provider, "partial": False}
        if language:
            body["language"] = language
        await self._call_api("POST", f"/v1/legs/{leg_id}/stt", body)

    async def stop_leg_stt(self, leg_id: str) -> None:
        await self._call_api(
            "DELETE", f"/v1/legs/{leg_id}/stt", None, raise_on_error=False
        )

    # ---- Leg listeners ----------------------------------------------------

    async def start_leg_listeners(
        self, room_id: str, caller_leg: str, target_leg: str, joiner: Any
    ) -> str:
        """Have the engine send each party of a bridge room to this worker on
        a socket of its own, for ``joiner.push``. Each is a muted websocket leg
        in the room that the room's routing matrix lets hear one party. They
        take no audio tap, so they run beside the legs' speech-to-text. A side
        whose leg cannot join is closed on the joiner, and its channel is
        silence. Returns the session id."""
        session_id = f"vb-listen-{uuid.uuid4()}"
        listeners = LegListeners(room_id=room_id, joiner=joiner)
        self._leg_listeners[session_id] = listeners
        try:
            await self._call_api(
                "PATCH",
                f"/v1/rooms/{room_id}/routing",
                {
                    "updates": [
                        {"listener_role": listen, "sources": [party]}
                        for listen, party in zip(_LISTEN_ROLES, _PARTY_ROLES)
                    ]
                },
            )
            for leg_id, role in zip((caller_leg, target_leg), _PARTY_ROLES):
                await self._call_api("PATCH", f"/v1/legs/{leg_id}/role", {"role": role})
            for side, name in enumerate(LISTEN_SIDES):
                leg = await self._call_api(
                    "POST",
                    "/v1/legs",
                    {
                        "type": "websocket",
                        "url": f"{self.worker_ws_base}/voiceblender/listen/{session_id}/{name}",
                        "sample_rate": 16000,
                        "app_id": self.app_id,
                    },
                )
                if not (leg or {}).get("id"):
                    raise RuntimeError(f"voiceblender gave no id for the {name} listener leg")
                listeners.legs[side] = leg["id"]
        except BaseException:
            await self.stop_leg_listeners(session_id)
            raise
        await asyncio.gather(*(self._join_listener(listeners, side) for side in (0, 1)))
        return session_id

    async def _join_listener(self, listeners: LegListeners, side: int) -> None:
        name = LISTEN_SIDES[side]
        leg_id = listeners.legs[side]
        error = f"its socket did not open in {_LISTENER_OPEN_SECS:.0f} s"
        try:
            await asyncio.wait_for(listeners.opened[side].wait(), _LISTENER_OPEN_SECS)
        except asyncio.TimeoutError:
            pass
        else:
            # The leg is connected once its socket is open, but the engine may
            # not have marked it so yet.
            for _ in range(10):
                try:
                    await self._call_api(
                        "POST",
                        f"/v1/rooms/{listeners.room_id}/legs",
                        {"leg_id": leg_id, "role": _LISTEN_ROLES[side], "mute": True},
                    )
                    return
                except Exception as e:  # noqa: BLE001
                    error = str(e)
                    await asyncio.sleep(0.1)
        logger.bind(room=listeners.room_id, leg_id=leg_id).warning(
            f"bridged transfer: the {name} channel of the recording is silence: {error}"
        )
        listeners.joiner.close(side)
        with contextlib.suppress(Exception):
            await self._call_api("DELETE", f"/v1/legs/{leg_id}", {"reason": "normal"})

    def leg_listeners(self, session_id: str) -> Optional[LegListeners]:
        return self._leg_listeners.get(session_id)

    def forget_leg_listeners(self, session_id: str) -> Optional[LegListeners]:
        """From here on a listener's socket that closes is expected."""
        return self._leg_listeners.pop(session_id, None)

    async def delete_leg_listeners(self, listeners: Optional[LegListeners]) -> None:
        """Hang up the listener legs. Deleting the bridge room hangs them up
        too, so a leg that has gone already is not an error."""
        if listeners is None:
            return
        for leg_id in listeners.legs.values():
            with contextlib.suppress(Exception):
                await self._call_api("DELETE", f"/v1/legs/{leg_id}", {"reason": "normal"})

    async def stop_leg_listeners(self, session_id: str) -> None:
        await self.delete_leg_listeners(self.forget_leg_listeners(session_id))

    # ---- Injection points used by the worker ----------------------------

    def set_agent_resolver(self, resolver: AgentResolver) -> None:
        """Inject the agent-lookup callback.

        Signature: ``resolver(event) -> (instance, agent) | None`` where
        ``event`` is the raw ``leg.ringing`` JSON. The worker plugs in a
        function that runs the same phone-registration / number / trunk
        lookup chain used by Daily and FreeSWITCH.
        """
        self._resolve_agent = resolver

    def set_session_lookup(self, lookup: Callable[[str], Optional[Any]]) -> None:
        """Inject a callback for finding the live ``CallSession`` by id.

        Used by VSI event handlers (transfer state, hangup) so the gateway
        can push events into the call's transfer state machine.
        """
        self._session_lookup = lookup

    # ---- Lifecycle ------------------------------------------------------

    async def start(self) -> None:
        """Verify reachability and spawn the VSI subscriber."""
        try:
            # Voiceblender exposes no dedicated health route; ``GET /v1/legs``
            # (200 + ``[]`` when idle) is the cheapest liveness probe.
            r = await self._call_api("GET", "/v1/legs", None, raise_on_error=True)
            logger.bind(legs=r).info("voiceblender reachable")
        except Exception as e:  # noqa: BLE001
            logger.warning(f"voiceblender health check failed at boot: {e}")
        self._vsi_task = asyncio.create_task(self._vsi_loop(), name="vsi-subscriber")
        self._sweeper_task = asyncio.create_task(
            self._sweep_loop(), name="vb-pending-sweeper"
        )

    async def stop(self) -> None:
        self._stop.set()
        for task in (self._vsi_task, self._sweeper_task):
            if task and not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
        for task in list(self._event_tasks):
            task.cancel()
        if self._event_tasks:
            await asyncio.gather(*self._event_tasks, return_exceptions=True)
        self._event_tasks.clear()
        self._leg_chains.clear()

    async def _sweep_loop(self) -> None:
        """Expire pending attaches and consults whose disconnect event or WebSocket may never arrive after a VSI reconnect.
        See PR #285."""
        while not self._stop.is_set():
            try:
                await asyncio.wait_for(
                    self._stop.wait(), timeout=_PENDING_SWEEP_INTERVAL_SECS
                )
                return  # stop() was set
            except asyncio.TimeoutError:
                pass
            try:
                self._sweep_pending_once()
            except Exception as e:  # noqa: BLE001
                logger.warning(f"voiceblender pending sweep failed: {e}")

    def _sweep_pending_once(self) -> None:
        """One sweep pass — separated out so it is testable directly."""
        # Same clock ``created_at`` was written with.
        cutoff = asyncio.get_running_loop().time() - _PENDING_MAX_AGE_SECS
        stale = [
            sid
            for sid, pending in self.pending_attaches.items()
            if pending.created_at < cutoff
        ]
        for sid in stale:
            pending = self.pending_attaches.pop(sid, None)
            if pending is not None and self._handed_legs.get(pending.leg_id) == sid:
                self._handed_legs.pop(pending.leg_id, None)
            # A stale pending attach is by definition a leg whose WS never
            # arrived, so any consult state keyed to it is stale too.
            self.clear_consult_session(sid)
            self.clear_consult_call_id(sid)
            logger.bind(session_id=sid).warning(
                "voiceblender: expired pending attach — the leg's WebSocket "
                f"never arrived within {_PENDING_MAX_AGE_SECS:g}s"
            )
        for handoff_id in [
            hid
            for hid, handoff in self._handoffs.items()
            if handoff.created_at < cutoff and handoff.result.done()
        ]:
            self._handoffs.pop(handoff_id, None)

    # ---- SipGateway protocol --------------------------------------------

    async def setup_inbound(
        self, ctx: InboundCallContext, params: GatewaySessionParams
    ) -> GatewaySession:
        """Build a session for an inbound leg whose WS just opened.

        The WS handler (``worker.voiceblender_agent``) pre-builds the
        Pipecat transport and passes it through ``ctx.raw``; the matching
        ``leg_id`` was placed in ``pending_attaches`` by the VSI subscriber
        when ``leg.ringing`` fired.
        """
        transport = ctx.raw.get("transport")
        leg_id = ctx.raw.get("leg_id")
        if transport is None or leg_id is None:
            raise RuntimeError(
                "VoiceblenderSipGateway.setup_inbound requires raw.transport and raw.leg_id "
                "(set by the /voiceblender/agent/{session_id} WebSocket handler)"
            )
        kept = ctx.raw.get("kept")
        if isinstance(kept, KeptCall):
            # Call control keeps this call: every action is a request to it.
            self._session_to_leg[params.session_id] = leg_id
            self._leg_to_session[leg_id] = params.session_id
            return KeptGatewaySession(
                transport=transport, session_id=params.session_id, leg_id=leg_id,
                kept=kept, actions=self.callctl_actions, gateway=self,
            )
        consult = ctx.raw.get("kept_consult")
        if isinstance(consult, KeptConsult):
            return KeptConsultGatewaySession(
                transport=transport, session_id=params.session_id, leg_id=leg_id or "", consult=consult,
            )
        session = _VbGatewaySession(
            transport=transport,
            session_id=params.session_id,
            leg_id=leg_id,
            _gateway=self,
        )
        self._session_to_leg[params.session_id] = leg_id
        self._leg_to_session[leg_id] = params.session_id

        # Resolve any pending outbound originate waiting on this session.
        pending = self._pending_outbound.get(params.session_id)
        if pending and not pending.done():
            pending.set_result(session)

        return session

    async def originate(
        self,
        params: OutboundCallParams,
        session_params: GatewaySessionParams,
        *,
        refused: Optional[BaseException] = None,
    ) -> GatewaySession:
        """Originate an outbound leg via ``POST /v1/legs``.

        Voiceblender (v0.7 to v0.16) does **not** accept an inline agent on
        ``POST /v1/legs`` and has no trunk of its own — it dials whatever SIP
        URI we hand it. So the sequence is:

          1. ``POST /v1/legs`` with ``{type:"sip", to:<routable URI>, from,
             auth, headers}`` — VB sends the INVITE and the leg is ``ringing``.
          2. await ``leg.connected`` on VSI (the remote answered).
          3. ``POST /v1/legs/{id}/agent/pipecat {websocket_url}`` — VB dials our
             worker's per-session WS.
          4. The WS handler registers the session via ``setup_inbound``, which
             resolves the future returned here.

        ``refused`` is set on the one further call with plain RTP: what the
        call that offered SRTP ended with.
        """
        session_id = session_params.session_id
        to_uri = self._outbound_target_uri(params)
        future: asyncio.Future[_VbGatewaySession] = (
            asyncio.get_running_loop().create_future()
        )
        self._pending_outbound[session_id] = future

        body: dict[str, Any] = {
            "type": "sip",
            "to": to_uri,
            "from": (params.caller_id or "").lstrip("+"),
            "headers": _custom_headers_for(params),
            "app_id": self.app_id,
            # Carry our call id through so it shows up downstream for correlation.
            "custom_data": {"aplisay_call_id": params.call_id},
        }
        # SRTP unless the trunk forbids it, as sipbridge offers it.
        route = _srtp_route(params.aplisay_id, params.registration_endpoint_id, to_uri)
        body["srtp"] = self._offers_srtp(params.srtp, route)

        leg_id: Optional[str] = None
        try:
            resp = await self._post_out_leg(
                body,
                refused=refused,
                b2bua=params.b2bua_gateway_ip if params.registration_endpoint_id else None,
            )
            leg_id = (resp or {}).get("id") or (resp or {}).get("leg_id")
            if not leg_id:
                raise RuntimeError(
                    f"voiceblender POST /v1/legs did not return a leg id: {resp!r}"
                )
            # Stash a pending-attach so the WS handler can build the session.
            self.pending_attaches[session_id] = PendingAttach(
                session_id=session_id,
                leg_id=leg_id,
                instance={},  # outbound: caller provides agent/instance via the
                agent={},     # worker-side dispatch path, not via VSI lookup.
                inbound_ctx=InboundCallContext(
                    session_id=session_id,
                    called_id=params.called_id,
                    caller_id=params.caller_id,
                    aplisay_id=params.aplisay_id,
                    raw={"leg_id": leg_id, "outbound": True},
                ),
                created_at=asyncio.get_running_loop().time(),
            )
            # Block until the remote answers, then attach the Pipecat agent so
            # VB opens the audio WS back to us.
            await self._await_connected(leg_id, timeout=45.0)
            await self._attach_pipecat(leg_id, session_id)
        except Exception as e:
            self._pending_outbound.pop(session_id, None)
            self.pending_attaches.pop(session_id, None)
            if leg_id is not None:
                self._pending_connected.pop(leg_id, None)
            if body.get("srtp") and _srtp_refused(e):
                # What sipbridge does: place the call once more with plain RTP.
                self._note_srtp_refused(route, to_uri, e)
                return await self.originate(
                    replace(params, srtp=False), session_params, refused=e
                )
            raise

        try:
            return await asyncio.wait_for(future, timeout=30.0)
        finally:
            self._pending_outbound.pop(session_id, None)

    # ---- Outbound helpers -----------------------------------------------

    def _outbound_target_uri(self, params: OutboundCallParams) -> str:
        """Turn an outbound :class:`OutboundCallParams` into a routable SIP URI.

        Voiceblender dials the URI verbatim (no outbound proxy of its own), so a
        bare ``+E164`` won't route. Mirrors the sipbridge contract
        (``sipbridge_gateway._outbound_target_uri``):

          - **Registration origin** (``registration_endpoint_id`` +
            ``b2bua_gateway_ip``): route to that registration's B2BUA on :5070.
          - **Trunk origin**: route to the global Aplisay outbound SBC
            (``PIPECAT_SIP_OUTBOUND``); the SBC fans out to the carrier using
            the ``X-Aplisay-Trunk`` header.

        A ``called_id`` that is already a ``sip:``/``sips:`` URI passes through.
        """
        dest = (params.called_id or "").strip()
        if dest.lower().startswith(("sip:", "sips:")):
            return dest
        if params.registration_endpoint_id and params.b2bua_gateway_ip:
            host = _strip_sip_scheme(params.b2bua_gateway_ip)
            authority = host if ":" in host.split(";", 1)[0] else f"{host}:5070"
            transport = params.b2bua_gateway_transport or "tcp"
            sep = "" if ";transport=" in authority else f";transport={transport}"
            return f"sip:{dest}@{authority}{sep}"
        return self._target_uri(dest)

    def _target_uri(self, dest: str) -> str:
        """Trunk-path SIP URI for a bare destination (``sip:`` passes through).

        Used by the consult path, which carries only a destination
        (no registration/B2BUA params), so it always routes via the SBC."""
        dest = (dest or "").strip()
        if dest.lower().startswith(("sip:", "sips:")):
            return dest
        if not self.outbound_sbc:
            raise RuntimeError(
                "voiceblender outbound originate has no route for a trunk-origin "
                "call: set PIPECAT_SIP_OUTBOUND (host[:port][;transport=...]) to "
                "the Aplisay outbound SBC, or originate with a registration "
                "endpoint as the caller-ID"
            )
        return f"sip:{dest}@{_strip_sip_scheme(self.outbound_sbc)}"

    def _transfer_target_uri(self, req: TransferRequest) -> str:
        """Route a leg dialled for a bridged transfer as a call out is routed."""
        return self._outbound_target_uri(
            OutboundCallParams(
                caller_id="",
                called_id=req.destination,
                call_id="",
                registration_endpoint_id=req.registration_endpoint_id,
                b2bua_gateway_ip=req.b2bua_gateway_ip,
                b2bua_gateway_transport=req.b2bua_gateway_transport,
            )
        )

    async def _connect_then_attach(self, leg_id: str, session_id: str) -> None:
        """Background helper for the fire-and-forget consult path: wait for the
        leg to answer, then attach the Pipecat agent. Logged-only on failure —
        the parent bot observes the outcome via ``transfer_status``."""
        try:
            await self._await_connected(leg_id, timeout=45.0)
            await self._attach_pipecat(leg_id, session_id)
        except Exception as e:  # noqa: BLE001
            logger.bind(leg_id=leg_id, session_id=session_id).warning(
                f"voiceblender consult: connect+attach failed: {e}"
            )
            # P6: the consult never came up, so nothing will ever consume
            # its pending attach or its ConsultPayload (which holds the
            # parent transcript). The sweeper would get there eventually;
            # this is the deterministic path.
            self.pending_attaches.pop(session_id, None)
            self.clear_consult_session(session_id)
            with contextlib.suppress(Exception):
                await self._call_api(
                    "DELETE", f"/v1/legs/{leg_id}", None, raise_on_error=False
                )

    def _offers_srtp(self, wanted: Optional[bool], route: str) -> bool:
        """Whether a leg on ``route`` offers SRTP: not when its trunk forbids
        it, and not for an hour after the route refused it, as on sipbridge."""
        if wanted is False:
            return False
        at = self._srtp_refusals.get(route)
        if at is None:
            return True
        if asyncio.get_running_loop().time() - at > _SRTP_REFUSED_SECS:
            del self._srtp_refusals[route]
            return True
        logger.bind(route=route).debug(
            "voiceblender: the route refused SRTP lately, offering plain RTP"
        )
        return False

    def _note_srtp_refused(self, route: str, target: str, refusal: Optional[BaseException]) -> None:
        """Remember that ``route`` refused SRTP, and warn. The call that
        follows works, so nothing else says that its SRTP flag should be off."""
        now = asyncio.get_running_loop().time()
        # Swept here: a route named by its destination may never be read again.
        self._srtp_refusals = {
            r: at for r, at in self._srtp_refusals.items() if now - at <= _SRTP_REFUSED_SECS
        }
        self._srtp_refusals[route] = now
        reason = str(refusal).rpartition("ended before answer: ")[2]
        logger.bind(route=route, target=target, reason=reason).warning(
            f"voiceblender: {route} did not take SRTP on a call to {target} ({reason}): "
            "calling again with plain RTP, and with plain RTP first for the next hour"
        )

    async def _post_leg(
        self, body: dict[str, Any], *, refused: Optional[BaseException] = None
    ) -> Any:
        """``POST /v1/legs``. The engine answers 400 to an ``srtp`` that its
        own SRTP setting rules out. The leg then goes with no ``srtp``, which
        follows that setting.

        Not when the leg is placed again because SRTP was ``refused``: the
        engine would offer SRTP once more. That refusal is raised instead."""
        try:
            return await self._call_api("POST", "/v1/legs", body)
        except RuntimeError as e:
            if "srtp" not in body or "-> 400" not in str(e) or "srtp" not in str(e):
                raise
            if refused is not None:
                raise refused from None
            del body["srtp"]
            return await self._call_api("POST", "/v1/legs", body)

    async def _post_out_leg(
        self,
        body: dict[str, Any],
        *,
        refused: Optional[BaseException] = None,
        b2bua: Optional[str] = None,
    ) -> Any:
        """``POST /v1/legs`` for a leg out, with the digest credentials: as
        ``auth``, or by the engine's trunk when that holds them and the leg
        goes to ``PIPECAT_SIP_OUTBOUND``."""
        auth = self._sip_auth(body.get("to", ""), b2bua)
        if self.held_trunk is not None and self.held_trunk.spec.covers(body.get("to", "")):
            return await self.held_trunk.post_leg(
                body, auth, lambda b: self._post_leg(b, refused=refused)
            )
        if auth:
            body["auth"] = auth
        return await self._post_leg(body, refused=refused)

    def _sip_auth(
        self, to: str, b2bua: Optional[str] = None
    ) -> Optional[dict[str, str]]:
        """Digest credentials for a leg to ``to``, from the ``PIPECAT_SIP_*``
        triple. Only for a leg to ``PIPECAT_SIP_OUTBOUND`` (the SBC), or to
        the registration's B2BUA at ``b2bua``, which challenges with the same
        credentials. The engine answers any challenge on the way with them,
        so a ``sip:`` destination given as it is gets none. ``None`` when
        unset."""
        if not self.sip_password:
            return None
        if not _credentials_allowed(to, self.outbound_sbc, b2bua):
            return None
        return {"username": self.sip_username or "", "password": self.sip_password}

    async def _await_connected(self, leg_id: str, *, timeout: float) -> None:
        """Block until VSI reports ``leg.connected`` for ``leg_id``.

        The future is resolved by :meth:`_on_leg_connected`, or failed by
        :meth:`_on_leg_disconnected` if the leg drops before answering
        (busy / no-answer / 401 unauthorized)."""
        fut = self._answer_gate(leg_id)
        try:
            await asyncio.wait_for(fut, timeout=timeout)
        except asyncio.TimeoutError as e:
            raise RuntimeError(
                f"voiceblender leg {leg_id} did not answer within {timeout:.0f}s"
            ) from e
        finally:
            self._pending_connected.pop(leg_id, None)

    def _answer_gate(self, leg_id: str) -> asyncio.Future[None]:
        """The future that the leg's answer settles, or its end before one."""
        fut = self._pending_connected.get(leg_id)
        if fut is None:
            fut = asyncio.get_running_loop().create_future()
            self._pending_connected[leg_id] = fut
            early = self._early_ends.pop(leg_id, None)
            if early is not None:
                fut.set_exception(_ended_before_answer(leg_id, early[0]))
        return fut

    async def _attach_pipecat(self, leg_id: str, session_id: str) -> None:
        """Attach our worker as the leg's Pipecat agent — VB then opens the
        audio WS to ``/voiceblender/agent/{session_id}``."""
        ws_url = f"{self.worker_ws_base}/voiceblender/agent/{session_id}"
        await self._call_api(
            "POST",
            f"/v1/legs/{leg_id}/agent/pipecat",
            {"websocket_url": ws_url},
        )

    async def _attach_after_answer(self, leg_id: str, ws_url: str) -> None:
        # /answer returns 202 before the leg is connected, and the attach
        # answers 409 "leg not connected" until it is. Retry for up to 2 s.
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 2.0
        while True:
            try:
                await self._call_api(
                    "POST",
                    f"/v1/legs/{leg_id}/agent/pipecat",
                    {"websocket_url": ws_url},
                )
                return
            except RuntimeError as e:
                if "leg not connected" not in str(e) or loop.time() >= deadline:
                    raise
                await asyncio.sleep(0.05)

    # ---- VSI subscriber -------------------------------------------------

    def _vsi_url(self) -> str:
        url = self.base_url.replace("http://", "ws://").replace("https://", "wss://")
        vsi_url = f"{url}/v1/vsi"
        # A leg that call control hands over does not carry our app id, and
        # the engine sets that id only when a leg is made. So in dispatch mode
        # the stream is not filtered: the handlers act only on leg ids we hold.
        if self.app_id and self.inbound_mode == INBOUND_EVENTS:
            vsi_url += f"?app_id={self.app_id}"
        return vsi_url

    async def _vsi_loop(self) -> None:
        """Long-lived loop that reconnects on disconnect.

        Voiceblender's ``/v1/vsi`` returns a continuous JSON-per-line event
        stream. We treat reconnect as a normal lifecycle event — back off
        modestly so we don't hammer a restart.
        """
        vsi_url = self._vsi_url()
        headers = {}
        if self.vsi_token:
            headers["Authorization"] = f"Bearer {self.vsi_token}"

        backoff = 1.0
        while not self._stop.is_set():
            try:
                logger.bind(url=vsi_url).info("voiceblender VSI subscriber connecting")
                async with websockets.connect(
                    vsi_url, additional_headers=headers, max_size=None, ping_interval=30
                ) as ws:
                    logger.info("voiceblender VSI subscriber connected")
                    if self.held_trunk is not None:
                        # The engine may be a new process, with no trunks.
                        self._warm_task = asyncio.create_task(
                            self.held_trunk.warm(), name="vb-engine-trunk"
                        )
                    backoff = 1.0
                    async for raw in ws:
                        try:
                            event = json.loads(raw)
                        except Exception as e:  # noqa: BLE001
                            logger.warning(f"VSI: bad JSON: {e}; raw={raw[:200]!r}")
                            continue
                        self._queue_vsi_event(event)
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                logger.warning(f"VSI subscriber dropped: {e}; reconnecting in {backoff}s")
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=backoff)
                return
            except asyncio.TimeoutError:
                pass
            backoff = min(backoff * 2, 30.0)

    def _queue_vsi_event(self, event: dict) -> None:
        """Serialise events per leg to preserve state transitions without blocking unrelated calls on REST lookups. See PR
        #285."""
        key = str(event.get("leg_id") or event.get("id") or "")
        previous = self._leg_chains.get(key)

        async def _chained() -> None:
            if previous is not None:
                # Order within a leg. Never propagate the predecessor's
                # failure — it has already logged for itself.
                with contextlib.suppress(Exception):
                    await previous
            try:
                await self._handle_vsi_event(event)
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                logger.bind(event_type=event.get("type"), leg_id=key).warning(
                    f"VSI event handler failed: {e}"
                )

        task = asyncio.create_task(_chained(), name=f"vsi-event-{key or 'global'}")
        self._leg_chains[key] = task
        self._event_tasks.add(task)

        def _done(finished: "asyncio.Task") -> None:
            self._event_tasks.discard(finished)
            # Only clear the chain if we are still its tail, so a
            # follow-up event already queued behind us keeps its ordering.
            if self._leg_chains.get(key) is finished:
                self._leg_chains.pop(key, None)

        task.add_done_callback(_done)


    async def _handle_vsi_event(self, event: dict) -> None:
        """Dispatch one VSI event.

        Event shape: ``{"type": "leg.ringing", "leg_id": "...", "from": "+44...",
        "to": "+44...", "sip_headers": {...}, ...}``. Voiceblender flattens
        per-type fields at the top level of the envelope (see
        ``internal/events/types.go`` MarshalJSON).
        """
        etype = event.get("type")
        if etype == "leg.ringing":
            await self._on_leg_ringing(event)
        elif etype == "leg.connected":
            await self._on_leg_connected(event)
        elif etype == "leg.disconnected":
            await self._on_leg_disconnected(event)
        elif etype == "dtmf.received":
            await self._on_leg_dtmf(event)
        elif etype == "stt.text":
            await self._on_stt_text(event)
        elif etype in {
            "leg.transfer_initiated",
            "leg.transfer_requested",
            "leg.transfer_progress",
            "leg.transfer_completed",
            "leg.transfer_failed",
        }:
            await self._on_leg_transfer(etype, event)
        else:
            # Other event types (playback, AMD, recording, etc.) are out of
            # scope — they're available on the wire if/when we want them. Log
            # at debug only.
            logger.bind(type=etype).debug("VSI event ignored")

    async def _on_leg_connected(self, event: dict) -> None:
        """``leg.connected`` — the remote answered. Release the originate /
        consult answer-gate so the agent can be attached."""
        leg_id = event.get("leg_id") or event.get("id")
        if not leg_id:
            return
        fut = self._pending_connected.get(leg_id)
        if fut is not None and not fut.done():
            fut.set_result(None)

    async def _on_stt_text(self, event: dict) -> None:
        """Handle an ``stt.text`` VSI event from the container's native STT
        (started per bridged leg by ``start_leg_stt``). Only FINAL
        transcripts are forwarded — partials are noise for a transcript.
        Envelope: ``{"type": "stt.text", "leg_id": "...", "text": "...",
        "is_final": true}``."""
        leg_id = event.get("leg_id") or event.get("id")
        text = event.get("text")
        if not leg_id or not text or not event.get("is_final", True):
            return
        watcher = self._bta_stt_watchers.get(leg_id)
        if watcher is None:
            return
        try:
            await watcher(str(text))
        except Exception as e:  # noqa: BLE001
            logger.bind(leg_id=leg_id).warning(
                f"VSI: bridged-transfer STT watcher failed: {e}"
            )

    async def _on_leg_dtmf(self, event: dict) -> None:
        """Handle a ``dtmf.received`` VSI event.

        Voiceblender decodes RFC 4733 telephone-event tones in its pion media
        layer and publishes them on the VSI stream rather than forwarding them
        over the audio WebSocket (unlike sipbridge). The envelope is::

            {"type": "dtmf.received", "leg_id": "...", "digit": "5", "seq": 1}

        We map the leg back to its live CallSession and inject the digit into
        the pipeline, where the DTMF aggregator buffers it into the
        conversation exactly like the FreeSWITCH/sipbridge paths.
        """
        leg_id = event.get("leg_id") or event.get("id")
        digit = event.get("digit")
        if not leg_id or not digit:
            logger.bind(type="dtmf.received").debug(
                f"dtmf.received without leg_id/digit: {event!r}"
            )
            return
        # Human-to-agent transfer watch: post-bridge, the transfer-target
        # leg has no CallSession — its digits go to the registered watcher
        # (see ``bridged_transfer.py``) instead of a pipeline.
        watcher = self._bta_digit_watchers.get(leg_id)
        if watcher is not None:
            try:
                await watcher(str(digit))
            except Exception as e:  # noqa: BLE001
                logger.bind(leg_id=leg_id, digit=digit).warning(
                    f"VSI: bridged-transfer DTMF watcher failed: {e}"
                )
            return
        session_id = self._leg_to_session.get(leg_id)
        if not session_id or self._session_lookup is None:
            return
        session = self._session_lookup(session_id)
        if session is None:
            return
        try:
            await session.inject_dtmf(str(digit))
        except Exception as e:  # noqa: BLE001
            logger.bind(leg_id=leg_id, digit=digit).warning(
                f"VSI: failed to inject DTMF: {e}"
            )

    async def _on_leg_ringing(self, event: dict) -> None:
        leg_id = event.get("leg_id") or event.get("id")
        if not leg_id:
            logger.warning(f"leg.ringing without leg_id: {event!r}")
            return

        # leg.ringing fires for BOTH inbound INVITEs and our own outbound
        # originate / consult / transfer legs (``leg_type`` "sip_outbound").
        # Only an inbound leg should trigger agent dispatch. Guard on leg_type:
        # the outbound leg's ringing frame can arrive on the VSI socket *before*
        # ``originate()`` has registered its pending-attach (the POST /v1/legs
        # response and the VSI frame race on the event loop), so the
        # pending_attaches check below isn't sufficient on its own — without
        # this guard we'd reject our own outbound leg as an unrouted inbound.
        leg_type = event.get("leg_type") or ""
        # ``websocket_out``: a recording's listener leg, which the engine dials.
        if "outbound" in leg_type or leg_type == "websocket_out":
            logger.bind(leg_id=leg_id, leg_type=leg_type).debug(
                "leg.ringing for outbound leg, ignoring (handled by originate)"
            )
            return

        # If this leg matches a pending OUTBOUND originate we already kicked
        # off, voiceblender is just echoing the outbound progress back. We
        # don't need to re-answer or re-attach.
        if any(p.leg_id == leg_id for p in self.pending_attaches.values()):
            logger.bind(leg_id=leg_id).debug("leg.ringing for outbound originate, ignoring")
            return

        if self.inbound_mode == INBOUND_DISPATCH:
            # Call control owns a ringing call in until it hands the leg to
            # us. No lookup, no answer, no reject.
            return

        if self._resolve_agent is None:
            logger.warning(
                "leg.ringing arrived but no agent resolver is registered — "
                "dropping. (worker startup didn't call set_agent_resolver)"
            )
            await self._reject_leg(leg_id, "server_error")
            return

        try:
            resolved = await self._resolve_agent(event)
        except Exception as e:  # noqa: BLE001
            logger.error(f"agent resolution failed for leg {leg_id}: {e}")
            await self._reject_leg(leg_id, "unavailable")
            return

        if resolved is None:
            logger.bind(leg_id=leg_id, to=event.get("to")).info(
                "no agent for inbound voiceblender call"
            )
            await self._reject_leg(leg_id, "not_found")
            return

        instance, agent, origin = resolved
        session_id = f"vb-{uuid.uuid4()}"
        # Stash the pending attach BEFORE we tell voiceblender to dial us,
        # to avoid a race where the WS arrives before we registered the
        # pending entry.
        self._stash_inbound(
            session_id=session_id,
            leg_id=leg_id,
            event=event,
            instance=instance,
            agent=agent,
            origin=origin,
        )
        await self._answer_and_attach(leg_id, session_id)

    def _stash_inbound(
        self,
        *,
        session_id: str,
        leg_id: str,
        event: dict,
        instance: dict,
        agent: dict,
        origin: Any,
        call_control_id: Optional[str] = None,
        kept: Optional[KeptCall] = None,
    ) -> None:
        """Register the pending attach of a call in, built from its
        ``leg.ringing`` event."""
        # The INVITE X- headers ride in the ``leg.ringing`` event's ``sip_headers``
        # field (voiceblender ``LegRingingData.SIPHeaders`` — its SIP ingress
        # extracts every ``X-*`` INVITE header; original header case preserved).
        # ``raw_sip_headers`` keeps that case for the routing lookups below;
        # ``sip_headers`` is the lowercased x-header-name map surfaced to the
        # agent as metadata.aplisay.sipHeaders.
        raw_sip_headers = event.get("sip_headers") or {}
        sip_headers = collect_sip_headers(raw_sip_headers.items())

        self.pending_attaches[session_id] = PendingAttach(
            session_id=session_id,
            leg_id=leg_id,
            instance=instance,
            agent=agent,
            inbound_ctx=InboundCallContext(
                session_id=session_id,
                called_id=event.get("to"),
                caller_id=event.get("from"),
                sip_headers=sip_headers,
                # The From header's display-name, if voiceblender's SIP ingress
                # surfaces it on the ringing event as ``from_display_name``
                # (``from`` is the bare user part). Absent on voiceblender
                # builds that don't emit it -> None -> no callerIdName.
                caller_id_name=normalise_display_name(event.get("from_display_name")),
                aplisay_id=raw_sip_headers.get("X-Aplisay-Trunk"),
                phone_registration=raw_sip_headers.get("X-Aplisay-PhoneRegistration"),
                b2bua_gateway_ip=raw_sip_headers.get("X-Lk-RealIp"),
                b2bua_gateway_transport=raw_sip_headers.get("X-Lk-Transport"),
                call_id=raw_sip_headers.get("X-Aplisay-Call-Id"),
                call_control_id=call_control_id,
                # Transfer-mode context resolved during agent lookup (mirrors the
                # sipbridge resolver): registration → REFER default, trunk →
                # bridged; force_* / username carry endpoint overrides.
                registration_originated=origin.registration_originated,
                force_refer_transfer=origin.force_refer_transfer,
                force_bridged_transfer=origin.force_bridged_transfer,
                registration_username=origin.registration_username,
                raw={"leg_id": leg_id, "vsi_event": event, **({"kept": kept} if kept else {})},
            ),
            created_at=asyncio.get_running_loop().time(),
            kept=kept,
        )

    async def _answer_and_attach(self, leg_id: str, session_id: str) -> None:
        """Answer a call in and attach our agent. On failure the call is ended."""
        ws_url = f"{self.worker_ws_base}/voiceblender/agent/{session_id}"
        try:
            await self._call_api("POST", f"/v1/legs/{leg_id}/answer", {})
            await self._attach_after_answer(leg_id, ws_url)
        except Exception as e:  # noqa: BLE001
            logger.error(f"failed to answer+attach leg {leg_id}: {e}")
            self.pending_attaches.pop(session_id, None)
            self._handed_legs.pop(leg_id, None)
            await self._reject_leg(leg_id, "unavailable")

    # ---- Legs handed over by call control (dispatch mode) ---------------

    async def handoff_once(
        self,
        handoff_id: str,
        decide: Callable[[], Awaitable[tuple[int, dict, Optional[Callable[[], Awaitable[None]]]]]],
    ) -> tuple[int, dict, Optional[Callable[[], Awaitable[None]]]]:
        """Answer one "take this leg" request.

        ``decide`` works out ``(status, body, then)``. ``then`` is what to do
        once the reply is sent. A repeat of the same ``handoff_id`` gets the
        same status and body and no ``then``, so it has no second effect.
        """
        known = self._handoffs.get(handoff_id)
        if known is not None:
            status, body = await asyncio.shield(known.result)
            return status, body, None
        loop = asyncio.get_running_loop()
        handoff = Handoff(result=loop.create_future(), created_at=loop.time())
        self._handoffs[handoff_id] = handoff
        try:
            status, body, then = await decide()
        except BaseException:
            # The first caller sees the failure. A repeat is told "not accepted".
            handoff.result.set_result((500, {"accepted": False, "reason": "handoff_failed"}))
            raise
        handoff.result.set_result((status, body))
        return status, body, then

    def holds_leg(self, leg_id: str) -> bool:
        """True when this worker already has, or is taking, the leg."""
        return (
            leg_id in self._handed_legs
            or leg_id in self._leg_to_session
            or any(p.leg_id == leg_id for p in self.pending_attaches.values())
        )

    async def read_leg(self, leg_id: str) -> Optional[dict]:
        """The engine's view of a leg, or ``None`` when it has no such leg.
        A read only: it changes nothing on the leg."""
        client = await http_client.get_client("voiceblender")
        resp = await client.request(
            "GET", f"{self.base_url}/v1/legs/{leg_id}", timeout=5.0
        )
        if resp.status_code == 404:
            return None
        if resp.status_code >= 400:
            raise RuntimeError(
                f"voiceblender GET /v1/legs/{leg_id} -> {resp.status_code} {resp.text}"
            )
        return resp.json()

    def accept_leg(
        self,
        *,
        leg_id: str,
        event: dict,
        instance: dict,
        agent: dict,
        origin: Any,
        call_control_id: Optional[str],
    ) -> str:
        """Record that this worker takes ``leg_id``. Returns the session id.

        Nothing is sent to the engine: the leg is touched only by
        :meth:`take_leg`, after call control has its answer.
        """
        session_id = f"vb-{uuid.uuid4()}"
        self._stash_inbound(
            session_id=session_id,
            leg_id=leg_id,
            event=event,
            instance=instance,
            agent=agent,
            origin=origin,
            call_control_id=call_control_id,
        )
        self._handed_legs[leg_id] = session_id
        return session_id

    def prepare_kept(
        self,
        *,
        leg_id: str,
        event: dict,
        instance: dict,
        agent: dict,
        origin: Any,
        call_control_id: str,
        deadline: Optional[float] = None,
    ) -> tuple[str, str, str]:
        """Make a session ready for a call that call control keeps. Nothing
        is sent to the engine: call control attaches the socket itself.
        Returns the session id, its socket URL and its action key."""
        session_id = f"vb-{uuid.uuid4()}"
        kept = KeptCall(call_id=call_control_id, session_id=session_id, deadline=deadline)
        self._stash_inbound(
            session_id=session_id, leg_id=leg_id, event=event, instance=instance, agent=agent,
            origin=origin, call_control_id=call_control_id, kept=kept,
        )
        return session_id, f"{self.worker_ws_base}/voiceblender/agent/{session_id}", kept.action_key

    def prepare_kept_consult(self, parent: KeptGatewaySession, req: TransferRequest, consult: KeptConsult) -> tuple[str, str]:
        """Make a consult session ready for the agent of a kept call. Call
        control rings the person and attaches the socket to the leg that
        answers. Returns the consult session id and its socket URL."""
        consult_session_id = f"vb-consult-{uuid.uuid4()}"
        self.register_consult_session(
            consult_session_id=consult_session_id,
            parent_session_id=parent.session_id,
            transfer_prompt_template=req.transfer_prompt_template or "",
            parent_transcript=req.parent_transcript or "",
        )
        self.pending_attaches[consult_session_id] = PendingAttach(
            session_id=consult_session_id,
            leg_id="",
            instance={},
            agent={},
            inbound_ctx=InboundCallContext(
                session_id=consult_session_id,
                called_id=req.destination,
                # The call's caller, as call control's row for this leg has it: its
                # consult action takes no caller number. The API refuses a null.
                caller_id=req.origin_caller_id or "unknown",
                aplisay_id=None,
                raw={"leg_id": "", "consult_of": parent.session_id, "kept_consult": consult},
            ),
            created_at=asyncio.get_running_loop().time(),
        )
        return consult_session_id, f"{self.worker_ws_base}/voiceblender/agent/{consult_session_id}"

    def forget_kept_consult(self, consult_session_id: str) -> None:
        self.pending_attaches.pop(consult_session_id, None)
        self.clear_consult_session(consult_session_id)

    async def take_leg(self, leg_id: str, session_id: str, *, answer_by: float) -> None:
        """Answer an accepted leg and attach our agent.

        ``answer_by`` is a loop time. Past it call control has stopped
        waiting and may have moved the call on, so the leg is left alone:
        not answered and not rejected.
        """
        if asyncio.get_running_loop().time() > answer_by:
            self.pending_attaches.pop(session_id, None)
            self._handed_legs.pop(leg_id, None)
            logger.bind(leg_id=leg_id, session_id=session_id).error(
                "voiceblender: accepted leg not answered, the time limit had passed"
            )
            return
        await self._answer_and_attach(leg_id, session_id)

    def _limit_bridge(self, room_id: str, deadline: Optional[float]) -> None:
        """End the bridge in ``room_id`` at the call's deadline. Held in this
        process: a worker restart loses it."""
        left = call_max_length.remaining(deadline)
        if left is None:
            return
        self._cancel_bridge_limit(room_id)

        def fire() -> None:
            self._bridge_limits.pop(room_id, None)
            task = asyncio.ensure_future(self._end_bridge_at_limit(room_id))
            self._bridge_limit_tasks.add(task)
            task.add_done_callback(self._bridge_limit_tasks.discard)

        self._bridge_limits[room_id] = call_max_length.clock.call_later(left, fire)

    def _cancel_bridge_limit(self, room_id: str) -> None:
        handle = self._bridge_limits.pop(room_id, None)
        if handle is not None:
            handle.cancel()

    async def _end_bridge_at_limit(self, room_id: str) -> None:
        legs = [k for k, v in self._bridge_rooms.items() if v == room_id]
        if not legs:
            return
        logger.bind(room=room_id, legs=legs).info(
            "voiceblender: bridged call reached its longest length; ending both legs"
        )
        for leg_id in legs:
            await self._call_api(
                "DELETE",
                f"/v1/legs/{leg_id}",
                {"reason": "normal_clearing"},
                raise_on_error=False,
            )

    async def _on_leg_disconnected(self, event: dict) -> None:
        leg_id = event.get("leg_id") or event.get("id")
        if not leg_id:
            return
        self._consult_targets.pop(leg_id, None)
        self._handed_legs.pop(leg_id, None)
        # A bridged-transfer watch ends when either bridged leg drops.
        gone = self._bta_gone_watchers.get(leg_id)
        if gone is not None:
            try:
                gone()
            except Exception as e:  # noqa: BLE001
                logger.bind(leg_id=leg_id).warning(
                    f"VSI: bridged-transfer gone-watcher failed: {e}"
                )
        if leg_id in self._bridging:
            self._bridging[leg_id] = True
        room_id = self._bridge_rooms.pop(leg_id, None)
        if room_id is not None:
            self._cancel_bridge_limit(room_id)
            for other in [k for k, v in self._bridge_rooms.items() if v == room_id]:
                self._bridge_rooms.pop(other, None)
            # The engine leaves the other leg in the room, and keeps the room.
            # Deleting the room hangs that leg up.
            with contextlib.suppress(Exception):
                await self._call_api(
                    "DELETE", f"/v1/rooms/{room_id}", None, raise_on_error=False
                )
        # If an originate/consult is still waiting for this leg to answer, the
        # leg dropping first means the call failed (busy / no-answer / 401).
        # Reason lives under the CDR (``cdr.reason``) on the flattened envelope.
        gate = self._pending_connected.get(leg_id)
        reason = (event.get("cdr") or {}).get("reason") or "disconnected"
        if gate is not None and not gate.done():
            gate.set_exception(_ended_before_answer(leg_id, reason))
        elif gate is None and leg_id not in self._leg_to_session:
            now = asyncio.get_running_loop().time()
            self._early_ends = {
                leg: end
                for leg, end in self._early_ends.items()
                if now - end[1] < _EARLY_END_SECS
            }
            self._early_ends[leg_id] = (reason, now)
        session_id = self._leg_to_session.get(leg_id)
        if not session_id:
            # No live mapping — call may have ended before our WS arrived,
            # or this is a leg we never owned. Clean any orphaned pending.
            self.pending_attaches = {
                sid: p for sid, p in self.pending_attaches.items() if p.leg_id != leg_id
            }
            return
        self._session_to_leg.pop(session_id, None)
        self._leg_to_session.pop(leg_id, None)
        self.pending_attaches.pop(session_id, None)
        # Signal the WS handler (outbound calls only — inbound handlers exit
        # via _run_session returning) that the call is over and it can stop
        # holding the WebSocket open.
        ev = self._leg_done_events.get(session_id)
        if ev is not None:
            ev.set()
        # The CallSession's runner will end on transport close; nothing
        # further to do here.
        logger.bind(leg_id=leg_id, session_id=session_id).info(
            "voiceblender leg disconnected"
        )

    def wait_for_leg_done(self, session_id: str) -> asyncio.Event:
        """Return (creating if necessary) the per-session leg-done event.

        Used by the ``/voiceblender/agent/{session_id}`` WebSocket handler
        on the outbound path to stay alive until voiceblender reports the
        leg gone.
        """
        ev = self._leg_done_events.get(session_id)
        if ev is None:
            ev = asyncio.Event()
            self._leg_done_events[session_id] = ev
        return ev

    def release_leg_done(self, session_id: str) -> None:
        """Drop the per-session leg-done event after the handler unwinds."""
        self._leg_done_events.pop(session_id, None)

    async def _on_leg_transfer(self, etype: str, event: dict) -> None:
        leg_id = event.get("leg_id") or event.get("id")
        if not leg_id:
            return
        session_id = self._leg_to_session.get(leg_id)
        if not session_id or self._session_lookup is None:
            return
        session = self._session_lookup(session_id)
        if session is None:
            return
        # Map VSI transfer events to our transfer_state taxonomy. The exact
        # shape mirrors how the FreeSWITCH path drives transfer_state via
        # esl-poller events.
        state_map = {
            "leg.transfer_initiated": ("initiated", "Transfer initiated"),
            "leg.transfer_requested": ("requested", "Transfer requested"),
            "leg.transfer_progress": (
                "in_progress",
                event.get("reason")
                or (f"SIP {event['status_code']}" if event.get("status_code") else None)
                or "Transfer in progress",
            ),
            "leg.transfer_completed": ("completed", "Transfer completed"),
            "leg.transfer_failed": ("failed", event.get("reason") or "Transfer failed"),
        }
        state, description = state_map.get(etype, ("unknown", etype))
        try:
            session.transfer_state.state = state
            session.transfer_state.description = description
        except Exception as e:  # noqa: BLE001
            logger.warning(f"VSI: failed to update transfer state: {e}")

    # ---- HTTP plumbing --------------------------------------------------

    async def _reject_leg(self, leg_id: str, reason: str) -> None:
        # ``reason`` must be in voiceblender's DeleteReasonEnum (busy, declined,
        # rejected, unavailable, not_found, forbidden, server_error). Any other
        # value on a ringing leg gets a 400 and the leg is not rejected.
        await self._call_api(
            "DELETE",
            f"/v1/legs/{leg_id}",
            {"reason": reason},
            raise_on_error=False,
        )

    async def _call_api(
        self,
        method: str,
        path: str,
        body: Optional[dict],
        *,
        raise_on_error: bool = True,
    ) -> Optional[dict]:
        url = f"{self.base_url}{path}"
        headers: dict[str, str] = {"content-type": "application/json"}
        if self.api_key:
            headers["authorization"] = f"Bearer {self.api_key}"
        client = await http_client.get_client("voiceblender")
        resp = await client.request(
            method, url, headers=headers, json=body, timeout=15.0
        )
        if resp.status_code >= 400:
            msg = f"voiceblender {method} {path} -> {resp.status_code} {resp.text}"
            if raise_on_error:
                raise RuntimeError(msg)
            logger.warning(msg)
            return None
        if resp.headers.get("content-type", "").startswith("application/json"):
            return resp.json()
        return None


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


# The engine's reasons for a leg whose SRTP offer the far end refused: a 488
# or an answer with no SRTP in it, a 415, a 606. sipbridge retries on the same.
_SRTP_REFUSALS = ("not_acceptable", "sip_415", "sip_606")

# How long a route that refused SRTP is called with plain RTP first. After it
# SRTP is offered again, so a route that gains SRTP is found.
_SRTP_REFUSED_SECS = 3600.0


def _ended_before_answer(leg_id: str, reason: str) -> RuntimeError:
    return RuntimeError(f"voiceblender leg {leg_id} ended before answer: {reason}")


def _srtp_refused(error: Optional[BaseException]) -> bool:
    return str(error).rpartition("ended before answer: ")[2] in _SRTP_REFUSALS


def _srtp_route(trunk: Optional[str], registration: Optional[str], target: str) -> str:
    """The route a leg goes out on, named as sipbridge names it. Every trunk
    call goes to the same SBC, so the target alone does not tell routes apart."""
    if trunk:
        return f"trunk:{trunk}"
    if registration:
        return f"reg:{registration}"
    return f"dest:{target}"


def _custom_headers_for(params: OutboundCallParams) -> dict[str, str]:
    """Return the X-Aplisay-* headers to stamp on the outbound INVITE.

    See section 6 of docs/livekit-agent-architecture.md.
    """
    h: dict[str, str] = {}
    if params.aplisay_id:
        h["X-Aplisay-Trunk"] = params.aplisay_id
    if params.call_id:
        h["X-Aplisay-Call-Id"] = params.call_id
    if params.registration_endpoint_id:
        h["X-Aplisay-PhoneRegistration"] = params.registration_endpoint_id
    if params.b2bua_gateway_ip:
        h["X-Lk-RealIp"] = params.b2bua_gateway_ip
    if params.b2bua_gateway_transport:
        h["X-Lk-Transport"] = params.b2bua_gateway_transport
    return h


def _transfer_headers_for(req: TransferRequest) -> dict[str, str]:
    """The routing headers for a leg dialled for a bridged transfer: the set
    the sipbridge gateway sends on its transfer legs. The SBC refuses a trunk
    leg that has no X-Aplisay-Trunk."""
    h: dict[str, str] = {}
    if req.aplisay_id:
        h["X-Aplisay-Trunk"] = req.aplisay_id
    if req.registration_endpoint_id:
        h["X-Aplisay-PhoneRegistration"] = req.registration_endpoint_id
    if req.b2bua_gateway_ip:
        h["X-Lk-RealIp"] = req.b2bua_gateway_ip
    if req.b2bua_gateway_transport:
        h["X-Lk-Transport"] = req.b2bua_gateway_transport
    if req.origin_caller_id:
        h["X-Aplisay-Origin-Caller-Id"] = req.origin_caller_id
    return h


def _credentials_allowed(to: str, outbound_sbc: Optional[str], b2bua: Optional[str]) -> bool:
    """Whether a leg to ``to`` may answer a digest challenge with the
    ``PIPECAT_SIP_*`` credentials: it goes to the SBC (``outbound_sbc``), or
    to the host of the call's registration B2BUA. sipbridge applies the same
    rule; both test it against ``sipbridge/internal/sip/testdata/
    credential_targets.json``."""
    target = _sip_socket(to)
    if target is None:
        return False
    if outbound_sbc and target == _sip_socket(f"sip:{_strip_sip_scheme(outbound_sbc)}"):
        return True
    host = _strip_sip_scheme(b2bua or "").split(";", 1)[0]
    if not host:
        return False
    # The B2BUA listens on several platform ports: the host decides.
    b = _sip_socket(f"sip:{host}")
    return b is not None and b[0] == target[0]


def _sip_socket(uri: str) -> Optional[tuple[str, int, str]]:
    """Host, port and transport of a ``sip:``/``sips:`` URI, with the
    defaults the engine fills in. ``None`` for anything else."""
    scheme, sep, rest = (uri or "").strip().partition(":")
    scheme = scheme.lower()
    if not sep or scheme not in ("sip", "sips"):
        return None
    if "@" in rest:
        rest = rest.split("@", 1)[1]
    rest = rest.split("?", 1)[0]
    hostport, _, params = rest.partition(";")
    transport = ""
    for p in params.split(";"):
        k, _, v = p.partition("=")
        if k.lower() == "transport" and v:
            transport = v.lower()
    transport = transport or ("tls" if scheme == "sips" else "udp")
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


def _strip_sip_scheme(authority: str) -> str:
    """Drop a leading ``sip:`` / ``sips:`` from a host/authority value so it can
    be embedded after ``sip:<user>@`` without producing ``sip:...@sip:...``.
    Mirrors ``sipbridge_gateway._strip_sip_scheme``."""
    a = (authority or "").strip()
    low = a.lower()
    if low.startswith("sips:"):
        return a[5:]
    if low.startswith("sip:"):
        return a[4:]
    return a


def _vb_reason_for(reason: str) -> str:
    """Map our disconnect taxonomy onto voiceblender's leg ``reason`` enum.

    Voiceblender accepts free-form reasons but translates a known set into
    SIP cause codes. ``normal_clearing`` is the safe default.
    """
    mapping = {
        "Agent initiated hangup": "normal_clearing",
        "Session timeout": "no_answer",
        "Session closed": "normal_clearing",
    }
    return mapping.get(reason, "normal_clearing")
