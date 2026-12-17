"""The recording of a bridged part on the voiceblender gateway: the engine
sends each party to the worker on a listener leg of its own, and the worker
joins the two into one stereo recording."""

from __future__ import annotations

import asyncio
import json
import time
import types

import pytest
from loguru import logger
from starlette.websockets import WebSocketDisconnect

from pipecat_aplisay import api_client, bridged_transfer
from pipecat_aplisay.bridged_transfer import (
    BtaContext,
    BtaTarget,
    arm_voiceblender_bta_watch,
    run_leg_listener,
)
from pipecat_aplisay.call_session import CallSession
from pipecat_aplisay.recording.stereo_joiner import StereoJoiner
from pipecat_aplisay.sip_gateway import voiceblender_gateway as vbg
from pipecat_aplisay.sip_gateway.voiceblender_gateway import VoiceblenderSipGateway

# ---- the gateway's requests to the engine ------------------------------------


class _Joiner:
    def __init__(self) -> None:
        self.pushed: list = []
        self.closed: list[int] = []

    async def push(self, side, pcm, at=None) -> None:
        self.pushed.append((side, pcm))

    def close(self, side) -> None:
        self.closed.append(side)


@pytest.fixture
def gateway(monkeypatch):
    """The engine answers each request. Each listener leg's socket opens unless
    its side is in ``never_opens``; a request whose path ends with an entry of
    ``refuses`` fails."""
    monkeypatch.setenv("PIPECAT_SIP_OUTBOUND", "sbc.example:5060")
    gw = VoiceblenderSipGateway()
    gw.calls = []
    gw.refuses = set()
    gw.never_opens = set()

    async def call_api(method, path, body, *, raise_on_error=True):
        gw.calls.append((method, path, body))
        if any(path.endswith(end) or f"{method} {path}" == end for end in gw.refuses):
            raise RuntimeError(f"voiceblender {method} {path} -> 404")
        if method == "POST" and path == "/v1/legs":
            *_, session_id, side = body["url"].split("/")
            index = vbg.LISTEN_SIDES.index(side)
            if side not in gw.never_opens:
                gw._leg_listeners[session_id].opened[index].set()
            return {"id": f"listen-leg-{side}"}
        return None

    monkeypatch.setattr(gw, "_call_api", call_api)
    monkeypatch.setattr(vbg, "_LISTENER_OPEN_SECS", 0.05)
    return gw


def test_two_listener_legs_join_the_room_each_hearing_one_party(gateway):
    joiner = _Joiner()
    session_id = asyncio.run(gateway.start_leg_listeners("room-1", "leg-c", "leg-t", joiner))
    url = f"{gateway.worker_ws_base}/voiceblender/listen/{session_id}"
    assert gateway.calls == [
        (
            "PATCH",
            "/v1/rooms/room-1/routing",
            {
                "updates": [
                    {"listener_role": "listen-bridge-caller", "sources": ["bridge-caller"]},
                    {"listener_role": "listen-bridge-target", "sources": ["bridge-target"]},
                ]
            },
        ),
        ("PATCH", "/v1/legs/leg-c/role", {"role": "bridge-caller"}),
        ("PATCH", "/v1/legs/leg-t/role", {"role": "bridge-target"}),
        (
            "POST",
            "/v1/legs",
            {"type": "websocket", "url": f"{url}/caller", "sample_rate": 16000, "app_id": gateway.app_id},
        ),
        (
            "POST",
            "/v1/legs",
            {"type": "websocket", "url": f"{url}/target", "sample_rate": 16000, "app_id": gateway.app_id},
        ),
        (
            "POST",
            "/v1/rooms/room-1/legs",
            {"leg_id": "listen-leg-caller", "role": "listen-bridge-caller", "mute": True},
        ),
        (
            "POST",
            "/v1/rooms/room-1/legs",
            {"leg_id": "listen-leg-target", "role": "listen-bridge-target", "mute": True},
        ),
    ]
    listeners = gateway.leg_listeners(session_id)
    assert listeners.joiner is joiner
    assert listeners.legs == {0: "listen-leg-caller", 1: "listen-leg-target"}
    assert joiner.closed == []


def test_no_request_for_the_listeners_takes_a_legs_audio_tap(gateway):
    asyncio.run(gateway.start_leg_listeners("room-1", "leg-c", "leg-t", _Joiner()))
    paths = [path for _, path, _ in gateway.calls]
    assert not [p for p in paths if p.endswith(("/stt", "/agent", "/record")) or "/agent/" in p]


def test_a_listener_whose_socket_never_opens_leaves_its_channel_silent(gateway):
    gateway.never_opens = {"target"}
    joiner = _Joiner()
    lines: list = []
    log = logger.add(lines.append, format="{message}", level="WARNING")
    try:
        session_id = asyncio.run(gateway.start_leg_listeners("room-1", "leg-c", "leg-t", joiner))
    finally:
        logger.remove(log)
    assert joiner.closed == [1]
    assert ("DELETE", "/v1/legs/listen-leg-target", {"reason": "normal"}) in gateway.calls
    assert ("POST", "/v1/rooms/room-1/legs", {"leg_id": "listen-leg-target", "role": "listen-bridge-target", "mute": True}) not in gateway.calls
    assert gateway.leg_listeners(session_id) is not None
    assert [line for line in lines if "target channel of the recording is silence" in line]


def test_a_listener_the_room_refuses_leaves_its_channel_silent(gateway, monkeypatch):
    monkeypatch.setattr(vbg.asyncio, "sleep", _no_wait)
    gateway.refuses = {"POST /v1/rooms/room-1/legs"}
    joiner = _Joiner()
    asyncio.run(gateway.start_leg_listeners("room-1", "leg-c", "leg-t", joiner))
    assert sorted(joiner.closed) == [0, 1]


async def _no_wait(_secs):
    return None


@pytest.mark.parametrize("refused", ["/routing", "/v1/legs/leg-t/role", "POST /v1/legs"])
def test_listeners_the_engine_refuses_are_forgotten_and_hung_up(gateway, refused):
    gateway.refuses = {refused}
    with pytest.raises(RuntimeError):
        asyncio.run(gateway.start_leg_listeners("room-1", "leg-c", "leg-t", _Joiner()))
    assert gateway._leg_listeners == {}


def test_a_second_listener_leg_the_engine_refuses_hangs_up_the_first(gateway):
    made = []

    async def call_api(method, path, body, *, raise_on_error=True):
        gateway.calls.append((method, path, body))
        if method == "POST" and path == "/v1/legs":
            if made:
                raise RuntimeError("voiceblender POST /v1/legs -> 503")
            made.append(1)
            return {"id": "listen-leg-caller"}
        return None

    gateway._call_api = call_api
    with pytest.raises(RuntimeError):
        asyncio.run(gateway.start_leg_listeners("room-1", "leg-c", "leg-t", _Joiner()))
    assert ("DELETE", "/v1/legs/listen-leg-caller", {"reason": "normal"}) in gateway.calls
    assert gateway._leg_listeners == {}


def test_stopping_the_listeners_hangs_up_both_legs_and_minds_no_leg_that_has_gone(gateway):
    session_id = asyncio.run(gateway.start_leg_listeners("room-1", "leg-c", "leg-t", _Joiner()))
    gateway.calls.clear()
    gateway.refuses = {"/v1/legs/listen-leg-caller"}
    asyncio.run(gateway.stop_leg_listeners(session_id))
    assert gateway.calls == [
        ("DELETE", "/v1/legs/listen-leg-caller", {"reason": "normal"}),
        ("DELETE", "/v1/legs/listen-leg-target", {"reason": "normal"}),
    ]
    assert gateway.leg_listeners(session_id) is None


def test_the_engines_ringing_for_a_listener_leg_is_not_taken_for_a_call_in(gateway):
    gateway.inbound_mode = vbg.INBOUND_EVENTS
    asyncio.run(
        gateway._handle_vsi_event(
            {"type": "leg.ringing", "leg_id": "listen-leg-caller", "leg_type": "websocket_out"}
        )
    )
    assert gateway.calls == []


# ---- the listener's socket ------------------------------------------------------


class _Socket:
    """Gives its messages, then a disconnect (or raises one)."""

    def __init__(self, messages, raises: bool = False) -> None:
        self.messages = list(messages)
        self.raises = raises
        self.sent: list[str] = []

    async def receive(self) -> dict:
        if self.messages:
            return self.messages.pop(0)
        if self.raises:
            raise WebSocketDisconnect(1000)
        return {"type": "websocket.disconnect", "code": 1000}

    async def send_text(self, data: str) -> None:
        self.sent.append(data)


def _audio(pcm: bytes) -> dict:
    return {"type": "websocket.receive", "bytes": pcm}


def _text(text: str) -> dict:
    return {"type": "websocket.receive", "text": text}


def test_the_listener_gives_its_partys_audio_to_the_joiner_and_answers_pings():
    first, second = b"\x01\x02" * 320, b"\x03\x04" * 320
    socket = _Socket(
        [
            _audio(first),
            _text(json.dumps({"type": "ping", "event_id": 42})),
            _text("not json"),
            _text(json.dumps({"type": "text", "text": "hello"})),
            _audio(second),
        ]
    )
    joiner = _Joiner()
    asyncio.run(run_leg_listener(socket, joiner, 1))
    assert joiner.pushed == [(1, first), (1, second)]
    assert [json.loads(sent) for sent in socket.sent] == [{"type": "pong", "event_id": 42}]
    assert joiner.closed == [1]


@pytest.mark.parametrize("bridge_up", [True, False])
@pytest.mark.parametrize("raises", [True, False])
def test_a_socket_that_closes_with_the_bridge_still_up_is_logged(bridge_up, raises):
    lines: list = []
    log = logger.add(lines.append, format="{message}", level="WARNING")
    joiner = _Joiner()
    try:
        asyncio.run(run_leg_listener(_Socket([], raises=raises), joiner, 0, lambda: bridge_up))
    finally:
        logger.remove(log)
    assert joiner.closed == [0]
    assert [("the rest of that channel is silence" in line) for line in lines] == (
        [True] if bridge_up else []
    )


# ---- the watch on a bridge --------------------------------------------------------


class _Gateway:
    def __init__(self, refuses_listener: bool = False) -> None:
        self.refuses_listener = refuses_listener
        self.listeners: dict = {}
        self.on_digit = None
        self.gone: dict = {}
        self.events: list = []
        self.while_starting = None  # run while the engine starts the listener

    def register_bta_watcher(self, target_leg, caller_leg, on_digit, on_gone):
        self.on_digit = on_digit
        self.gone[target_leg] = on_gone

    def clear_bta_watcher(self, *leg_ids):
        for leg_id in leg_ids:
            self.gone.pop(leg_id, None)

    async def start_leg_listeners(self, room_id, caller_leg, target_leg, joiner):
        if self.refuses_listener:
            raise RuntimeError("404 room not found")
        self.events.append(("listen", room_id, caller_leg, target_leg))
        self.listeners["vb-listen-1"] = joiner
        if self.while_starting:
            self.while_starting()
        for side in (0, 1):
            await joiner.push(side, bytes(640))
        return "vb-listen-1"

    def forget_leg_listeners(self, session_id):
        return self.listeners.pop(session_id, None)

    async def delete_leg_listeners(self, listeners):
        if listeners is not None:
            self.events.append(("delete listeners",))

    def register_takeover_session(self, session_id, payload):
        pass

    def clear_takeover_session(self, session_id):
        pass


class _Recorder:
    """Like the real one, it has nothing to upload when it was given no audio
    or has been stopped before."""

    def __init__(self, events) -> None:
        self.events = events
        self.audio = False

    async def append_pcm(self, audio, sample_rate, num_channels) -> None:
        self.audio = True

    async def stop_and_upload(self):
        self.events.append(("upload",) if self.audio else ("nothing to upload",))
        if not self.audio:
            return None
        self.audio = False
        return types.SimpleNamespace(gcs_object="recordings/bridge-1", server_generated_key="k")


def _ctx(**fields) -> BtaContext:
    ctx = BtaContext(
        targets={},
        agent={"id": "agent-1", "options": {}},
        instance={"id": "inst-1"},
        parent_call_id="call-1",
        organisation_id="org-1",
        user_id="user-1",
        instance_id="inst-1",
        caller_id="+441234567890",
        called_id="+441234567891",
        transcript="",
        recording_enabled=True,
    )
    ctx.bridged_call = types.SimpleNamespace(id="bridge-1")
    for name, value in fields.items():
        setattr(ctx, name, value)
    return ctx


def _bridge(**fields):
    async def takeover_to_agent(*, agent_ws_session_id):
        return None

    session = types.SimpleNamespace(
        leg_id="leg-caller",
        bridge_peer_leg_id="leg-target",
        bridge_room_id="room-1",
        takeover_to_agent=takeover_to_agent,
    )
    for name, value in fields.items():
        setattr(session, name, value)
    return session


@pytest.fixture
def watch(monkeypatch):
    """Arms the watch with a recorder and the API calls that are made for it."""
    gateway = _Gateway()
    gateway.while_opening = None  # run while the recorder is opened

    async def start_recorder(ctx):
        if gateway.while_opening:
            gateway.while_opening()
        return _Recorder(gateway.events) if ctx.recording_enabled else None

    async def end_call(call, reason="", ended_at=None):
        gateway.events.append(("end", call.id))

    async def set_recording(call_id, recording_id, encryption_key=None):
        gateway.events.append(("recording", call_id, recording_id))

    monkeypatch.setattr(bridged_transfer, "maybe_start_bridge_recorder", start_recorder)
    monkeypatch.setattr(api_client, "end_call", end_call)
    monkeypatch.setattr(api_client, "set_call_recording_data", set_recording)
    return gateway


async def _settled(gateway, last: str) -> None:
    for _ in range(100):
        if gateway.events and gateway.events[-1][0] == last:
            return
        await asyncio.sleep(0.01)
    raise AssertionError(f"no {last!r} in {gateway.events}")


async def _ended(gateway) -> None:
    """The bridged record has been ended, and the recorder stopped after it."""
    for _ in range(100):
        if ("end", "bridge-1") in gateway.events:
            return await _settled(gateway, "nothing to upload")
        await asyncio.sleep(0.01)
    raise AssertionError(f"the bridged record was not ended: {gateway.events}")


def test_each_party_of_the_bridge_is_recorded_until_a_leg_ends(watch):
    async def run():
        await arm_voiceblender_bta_watch(watch, _bridge(), _ctx(), platform="pipecat")
        assert watch.events == [("listen", "room-1", "leg-caller", "leg-target")]
        assert isinstance(watch.listeners["vb-listen-1"], StereoJoiner)
        watch.gone["leg-target"]()
        # At once: the close of the listeners' sockets is expected from here on.
        assert watch.listeners == {}
        await _settled(watch, "recording")

    asyncio.run(run())
    assert watch.events[1:] == [
        ("end", "bridge-1"),
        ("delete listeners",),
        ("upload",),
        ("recording", "bridge-1", "recordings/bridge-1"),
    ]
    assert watch.listeners == {}


def test_the_log_says_how_much_of_the_bridge_the_recording_misses(watch):
    seen: list = []
    log = logger.add(lambda m: seen.append(m.record["extra"]), level="INFO",
                     filter=lambda r: "recording of the bridged part is joined" in r["message"])

    async def run():
        ctx = _ctx(bridged_at=time.monotonic() - 1.5)
        await arm_voiceblender_bta_watch(watch, _bridge(), ctx, platform="pipecat")
        watch.gone["leg-target"]()
        await _settled(watch, "recording")

    try:
        asyncio.run(run())
    finally:
        logger.remove(log)
    assert 1500 <= seen[0]["starts_after_bridge_ms"] < 2500
    assert seen[0]["caller"]["frames"] == seen[0]["target"]["frames"] == 1


def test_a_hand_back_to_an_agent_ends_the_recording(watch, monkeypatch):
    async def prepare_takeover(ctx, target, *, platform, session_id):
        return types.SimpleNamespace(extra={}, call=types.SimpleNamespace(id="next-1"))

    monkeypatch.setattr(bridged_transfer, "prepare_takeover", prepare_takeover)
    ctx = _ctx(targets={"1": BtaTarget(key="1", agent_id="agent-2")})

    async def takeover_to_agent(*, agent_ws_session_id):
        # The close of the listeners' sockets is expected from here on.
        assert watch.listeners == {}

    async def run():
        bridge = _bridge(takeover_to_agent=takeover_to_agent)
        await arm_voiceblender_bta_watch(watch, bridge, ctx, platform="pipecat")
        await watch.on_digit("1")
        await _settled(watch, "recording")

    asyncio.run(run())
    assert watch.events == [
        ("listen", "room-1", "leg-caller", "leg-target"),
        ("end", "bridge-1"),
        ("delete listeners",),
        ("upload",),
        ("recording", "bridge-1", "recordings/bridge-1"),
    ]
    assert watch.listeners == {}


def test_a_leg_that_ends_while_the_listener_starts_ends_the_recording(watch):
    watch.while_starting = lambda: watch.gone.get("leg-target", lambda: None)()

    async def run():
        await arm_voiceblender_bta_watch(watch, _bridge(), _ctx(), platform="pipecat")
        await _ended(watch)

    asyncio.run(run())
    assert ("delete listeners",) in watch.events
    assert watch.events.count(("upload",)) == 1
    assert watch.events.count(("recording", "bridge-1", "recordings/bridge-1")) == 1
    assert watch.listeners == {}


def test_a_leg_that_ends_while_the_recorder_is_opened_leaves_no_listener(watch):
    watch.while_opening = lambda: watch.gone.get("leg-target", lambda: None)()

    async def run():
        await arm_voiceblender_bta_watch(watch, _bridge(), _ctx(), platform="pipecat")
        await _ended(watch)

    asyncio.run(run())
    assert not [event for event in watch.events if event[0] in ("listen", "recording")]
    assert watch.listeners == {}


def test_a_call_that_is_not_recorded_has_no_listener(watch):
    async def run():
        await arm_voiceblender_bta_watch(
            watch, _bridge(), _ctx(recording_enabled=False), platform="pipecat"
        )
        watch.gone["leg-target"]()
        await _settled(watch, "end")

    asyncio.run(run())
    assert watch.events == [("end", "bridge-1")]


def test_a_listener_the_engine_refuses_leaves_the_watch_armed(watch):
    watch.refuses_listener = True

    async def run():
        await arm_voiceblender_bta_watch(watch, _bridge(), _ctx(), platform="pipecat")
        assert "leg-target" in watch.gone
        watch.gone["leg-target"]()
        await _settled(watch, "nothing to upload")

    asyncio.run(run())
    # A recorder that was given no audio stamps no recording on the call.
    assert watch.events == [("end", "bridge-1"), ("nothing to upload",)]


# ---- the switch in the transfer tool ------------------------------------------------


class _Stop(Exception):
    pass


def _transfer_request(monkeypatch, sip_gateway):
    """The request the transfer tool gives the gateway, for a call that records
    and has a hand-back key."""
    monkeypatch.setenv("RECORDING_STORAGE_PATH", "file:///tmp/recordings")

    async def allowed(**kwargs):
        return {"allowed": True, "code": "ok", "reason": None, "chargeable": False}

    monkeypatch.setattr(api_client, "authorise_outbound_destination", allowed)
    seen: list = []

    class _GatewaySession:
        transport = None

        async def transfer(self, req):
            seen.append(req)
            raise _Stop("stop once the request is built")

    session = CallSession(
        session_id="s1",
        agent={
            "id": "agent-1",
            "modelName": "pipecat:openai/gpt-4o",
            "organisationId": "org-1",
            "userId": "user-1",
            "options": {
                "recording": {"enabled": True},
                "bridgedTransferToAgent": {"1": {"agent": "agent-2"}},
            },
        },
        instance={"streamLog": False},
        sip_gateway=sip_gateway,
        gateway_session=_GatewaySession(),
        call=api_client.CallRecord(
            id="call-1", userId="user-1", organisationId="org-1",
            instanceId="inst-1", agentId="agent-1", persisted=False,
        ),
    )
    asyncio.run(session._on_transfer({"number": "+447001"}))
    return session, seen[0]


def test_a_recorded_call_asks_for_the_recording_of_its_bridged_part(monkeypatch, gateway):
    session, req = _transfer_request(monkeypatch, gateway)
    assert session._bta_record is True
    assert req.force_bridged and req.tap_audio


def test_a_gateway_with_no_way_to_hear_a_bridge_is_not_asked_to_record_it(monkeypatch):
    session, req = _transfer_request(monkeypatch, object())
    assert session._bta_record is False
    assert not req.tap_audio
