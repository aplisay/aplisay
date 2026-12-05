"""The recording of a bridged part on the voiceblender gateway: the engine
sends the bridge room's audio to the worker, which records it."""

from __future__ import annotations

import asyncio
import types

import pytest
from loguru import logger
from pipecat.frames.frames import OutputAudioRawFrame
from pipecat.serializers.protobuf import ProtobufFrameSerializer
from starlette.websockets import WebSocketDisconnect

from pipecat_aplisay import api_client, bridged_transfer
from pipecat_aplisay.bridged_transfer import (
    BtaContext,
    BtaTarget,
    arm_voiceblender_bta_watch,
    run_room_listener,
)
from pipecat_aplisay.call_session import CallSession
from pipecat_aplisay.sip_gateway.voiceblender_gateway import VoiceblenderSipGateway

# ---- the gateway's requests to the engine ------------------------------------


@pytest.fixture
def gateway(monkeypatch):
    monkeypatch.setenv("PIPECAT_SIP_OUTBOUND", "sbc.example:5060")
    gw = VoiceblenderSipGateway()
    gw.calls = []
    gw.refuses = False

    async def call_api(method, path, body, *, raise_on_error=True):
        gw.calls.append((method, path, body))
        if gw.refuses:
            raise RuntimeError(f"voiceblender {method} {path} -> 404 room not found")
        return None

    monkeypatch.setattr(gw, "_call_api", call_api)
    return gw


def test_a_room_listener_asks_the_engine_to_send_the_rooms_audio_here(gateway):
    sink = object()
    session_id = asyncio.run(gateway.start_room_listener("room-1", sink))
    assert gateway.calls == [
        (
            "POST",
            "/v1/rooms/room-1/agent/pipecat",
            {"websocket_url": f"{gateway.worker_ws_base}/voiceblender/agent/{session_id}"},
        )
    ]
    assert gateway.room_listener(session_id) is sink
    gateway.clear_room_listener(session_id)
    assert gateway.room_listener(session_id) is None


def test_a_room_listener_the_engine_refuses_is_forgotten(gateway):
    gateway.refuses = True
    with pytest.raises(RuntimeError):
        asyncio.run(gateway.start_room_listener("room-1", object()))
    assert gateway._room_listeners == {}


def test_stopping_a_room_listener_stops_the_rooms_agent(gateway):
    asyncio.run(gateway.stop_room_listener("room-1"))
    assert gateway.calls == [("DELETE", "/v1/rooms/room-1/agent", None)]


# ---- the listener's socket ------------------------------------------------------


class _Sink:
    def __init__(self) -> None:
        self.written: list[tuple[bytes, int, int]] = []

    async def append_pcm(self, audio, sample_rate, num_channels) -> None:
        self.written.append((audio, sample_rate, num_channels))


class _Socket:
    """Gives its messages, waits, then closes."""

    def __init__(self, messages, wait: float = 0.0) -> None:
        self.messages = list(messages)
        self.wait = wait
        self.sent: list[bytes] = []

    async def receive_bytes(self) -> bytes:
        if self.messages:
            return self.messages.pop(0)
        await asyncio.sleep(self.wait)
        raise WebSocketDisconnect(1000)

    async def send_bytes(self, data: bytes) -> None:
        self.sent.append(data)


def _audio_message(audio: bytes) -> bytes:
    return asyncio.run(
        ProtobufFrameSerializer().serialize(
            OutputAudioRawFrame(audio=audio, sample_rate=16000, num_channels=1)
        )
    )


def test_the_listener_writes_the_engines_audio_to_the_recorder():
    first, second = b"\x01\x02" * 320, b"\x03\x04" * 320
    socket = _Socket([_audio_message(first), b"not a frame", _audio_message(second)])
    sink = _Sink()
    asyncio.run(run_room_listener(socket, sink))
    assert sink.written == [(first, 16000, 1), (second, 16000, 1)]
    assert socket.sent == []


@pytest.mark.parametrize("bridge_up", [True, False])
def test_a_socket_that_closes_with_the_bridge_still_up_is_logged(bridge_up):
    lines: list = []
    log = logger.add(lines.append, format="{message}", level="WARNING")
    try:
        asyncio.run(run_room_listener(_Socket([]), _Sink(), lambda: bridge_up))
    finally:
        logger.remove(log)
    assert [("not recorded" in line) for line in lines] == ([True] if bridge_up else [])


def test_the_listener_sends_silence_so_the_engine_keeps_its_socket(monkeypatch):
    monkeypatch.setattr(bridged_transfer, "_ROOM_LISTENER_KEEPALIVE_S", 0.01)
    socket = _Socket([], wait=0.1)
    asyncio.run(run_room_listener(socket, _Sink()))
    assert socket.sent
    frame = asyncio.run(ProtobufFrameSerializer().deserialize(socket.sent[0]))
    assert (frame.audio, frame.sample_rate, frame.num_channels) == (bytes(640), 16000, 1)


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

    async def start_room_listener(self, room_id, sink):
        if self.refuses_listener:
            raise RuntimeError("404 room not found")
        self.events.append(("listen", room_id))
        self.listeners["vb-listen-1"] = sink
        if self.while_starting:
            self.while_starting()
        await sink.append_pcm(bytes(640), 16000, 1)
        return "vb-listen-1"

    async def stop_room_listener(self, room_id):
        self.events.append(("stop", room_id))

    def clear_room_listener(self, session_id):
        self.listeners.pop(session_id, None)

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


def test_the_bridge_rooms_audio_is_recorded_until_a_leg_ends(watch):
    async def run():
        await arm_voiceblender_bta_watch(watch, _bridge(), _ctx(), platform="pipecat")
        assert watch.events == [("listen", "room-1")]
        assert isinstance(watch.listeners["vb-listen-1"], _Recorder)
        watch.gone["leg-target"]()
        # At once: the close of the listener's socket is expected from here on.
        assert watch.listeners == {}
        await _settled(watch, "recording")

    asyncio.run(run())
    assert watch.events[1:] == [
        ("stop", "room-1"),
        ("end", "bridge-1"),
        ("upload",),
        ("recording", "bridge-1", "recordings/bridge-1"),
    ]
    assert watch.listeners == {}


def test_a_hand_back_to_an_agent_ends_the_recording(watch, monkeypatch):
    async def prepare_takeover(ctx, target, *, platform, session_id):
        return types.SimpleNamespace(extra={}, call=types.SimpleNamespace(id="next-1"))

    monkeypatch.setattr(bridged_transfer, "prepare_takeover", prepare_takeover)
    ctx = _ctx(targets={"1": BtaTarget(key="1", agent_id="agent-2")})

    async def takeover_to_agent(*, agent_ws_session_id):
        # The close of the listener's socket is expected from here on.
        assert watch.listeners == {}

    async def run():
        bridge = _bridge(takeover_to_agent=takeover_to_agent)
        await arm_voiceblender_bta_watch(watch, bridge, ctx, platform="pipecat")
        await watch.on_digit("1")
        await _settled(watch, "recording")

    asyncio.run(run())
    assert watch.events == [
        ("listen", "room-1"),
        ("end", "bridge-1"),
        ("stop", "room-1"),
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
    assert ("stop", "room-1") in watch.events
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
