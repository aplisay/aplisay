"""A room listener on the voiceblender gateway: the engine sends a room's
audio to the worker."""

from __future__ import annotations

import asyncio

import pytest
from pipecat.frames.frames import OutputAudioRawFrame
from pipecat.serializers.protobuf import ProtobufFrameSerializer
from starlette.websockets import WebSocketDisconnect

from pipecat_aplisay import bridged_transfer
from pipecat_aplisay.bridged_transfer import run_room_listener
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


def test_the_listener_sends_silence_so_the_engine_keeps_its_socket(monkeypatch):
    monkeypatch.setattr(bridged_transfer, "_ROOM_LISTENER_KEEPALIVE_S", 0.01)
    socket = _Socket([], wait=0.1)
    asyncio.run(run_room_listener(socket, _Sink()))
    assert socket.sent
    frame = asyncio.run(ProtobufFrameSerializer().deserialize(socket.sent[0]))
    assert (frame.audio, frame.sample_rate, frame.num_channels) == (bytes(640), 16000, 1)
