"""The voiceblender agent socket is sent silence while nothing else is sent on
it, and only then."""

from __future__ import annotations

import asyncio

import pytest
from pipecat.serializers.protobuf import ProtobufFrameSerializer
from starlette.websockets import WebSocket

from pipecat_aplisay import quiet_socket, worker
from pipecat_aplisay.quiet_socket import QUIET_SECS, keep_quiet_socket_open


class _EndOfTest(BaseException):
    pass


async def _socket() -> tuple[WebSocket, list[bytes]]:
    """An accepted Starlette socket, so a change in how it sends fails here.
    Returns it with the list of what goes out on it."""
    out: list[bytes] = []

    async def receive() -> dict:
        return {"type": "websocket.connect"}

    async def send(message: dict) -> None:
        if message["type"] == "websocket.send":
            out.append(message["bytes"])

    websocket = WebSocket({"type": "websocket", "headers": [], "subprotocols": []}, receive, send)
    await websocket.accept()
    return websocket, out


class _Clock:
    """Time that moves only when the keeper sleeps. ``speaks`` says, for each
    sleep in turn, whether the transport sends audio half way through it."""

    def __init__(self, websocket: WebSocket, speaks: list[bool]) -> None:
        self.at = 1000.0
        self._websocket = websocket
        self._speaks = list(speaks)

    def now(self) -> float:
        return self.at

    async def sleep(self, secs: float) -> None:
        if not self._speaks:
            raise _EndOfTest
        self.at += secs / 2
        if self._speaks.pop(0):
            await self._websocket.send_bytes(b"speech")
        self.at += secs / 2


def _sent_while(speaks: list[bool]) -> list[bytes]:
    async def run() -> list[bytes]:
        websocket, out = await _socket()
        clock = _Clock(websocket, speaks)
        with pytest.raises(_EndOfTest):
            await keep_quiet_socket_open(websocket, sleep=clock.sleep, now=clock.now)
        return out

    return asyncio.run(run())


def _is_silence(data: bytes) -> bool:
    [frame] = asyncio.run(ProtobufFrameSerializer().deserialize(data))
    return (frame.audio, frame.sample_rate, frame.num_channels) == (bytes(640), 16000, 1)


def test_a_quiet_socket_is_sent_silence_each_time_the_limit_passes():
    sent = _sent_while([False, False, False])
    assert len(sent) == 3
    assert all(_is_silence(data) for data in sent)


def test_a_socket_that_is_sending_audio_is_sent_no_silence():
    assert _sent_while([True, True, True]) == [b"speech"] * 3


def test_silence_starts_once_the_audio_stops():
    # The first check comes half a limit after the audio: too soon.
    sent = _sent_while([True, False])
    assert len(sent) == 2 and sent[0] == b"speech" and _is_silence(sent[1])


def test_the_limit_is_well_inside_the_engines_60_seconds():
    # The longest gap between two sends is twice the limit.
    assert 2 * QUIET_SECS < 60


def test_the_keeper_ends_when_the_socket_has_closed():
    async def run() -> list[bytes]:
        websocket, out = await _socket()
        await websocket.close()
        clock = _Clock(websocket, [False, False])
        await keep_quiet_socket_open(websocket, sleep=clock.sleep, now=clock.now)
        return out

    assert asyncio.run(run()) == []


def test_the_keeper_ends_quietly_when_its_silence_cannot_be_made(monkeypatch):
    class _NoSerializer:
        async def serialize(self, frame):
            raise ValueError("no frame")

    monkeypatch.setattr(quiet_socket, "ProtobufFrameSerializer", _NoSerializer)

    async def run() -> list[bytes]:
        websocket, out = await _socket()
        await keep_quiet_socket_open(websocket)
        return out

    assert asyncio.run(run()) == []


@pytest.mark.parametrize("handler_fails", [False, True])
def test_the_socket_has_a_keeper_for_as_long_as_its_handler_runs(monkeypatch, handler_fails):
    during: list[asyncio.Task] = []

    async def handler(websocket: WebSocket, session_id: str) -> None:
        await asyncio.sleep(0)
        during.extend(t for t in asyncio.all_tasks() if t.get_name() == "vb-quiet-socket")
        if handler_fails:
            raise RuntimeError("the call failed")

    monkeypatch.setattr(worker, "_voiceblender_agent", handler)

    async def run() -> None:
        websocket, _ = await _socket()
        try:
            await worker.voiceblender_agent(websocket, "session-1")
        except RuntimeError:
            pass
        await asyncio.sleep(0)

    asyncio.run(run())
    (keeper,) = during
    assert keeper.cancelled()
