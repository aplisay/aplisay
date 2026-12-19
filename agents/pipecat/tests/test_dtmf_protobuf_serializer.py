"""The sipbridge and voiceblender keypad path: a ``{"type": "dtmf"}`` message on
the audio socket becomes an ``InputDTMFFrame``; any other frame passes through."""

from __future__ import annotations

import asyncio

from pipecat.audio.dtmf.types import KeypadEntry
from pipecat.frames.frames import (
    InputAudioRawFrame,
    InputDTMFFrame,
    InputTransportMessageFrame,
    OutputAudioRawFrame,
    OutputTransportMessageUrgentFrame,
)
from pipecat.serializers.protobuf import ProtobufFrameSerializer

from pipecat_aplisay.serializers import DtmfProtobufFrameSerializer


def _wire(frame) -> bytes:
    """What the Go gateway sends: stock Pipecat protobuf."""
    payloads = asyncio.run(ProtobufFrameSerializer().serialize(frame))
    assert len(payloads) == 1
    return payloads[0]


def _read(data: bytes) -> list:
    return asyncio.run(DtmfProtobufFrameSerializer().deserialize(data))


def _message(message: dict) -> bytes:
    return _wire(OutputTransportMessageUrgentFrame(message=message))


def test_a_keypress_is_a_dtmf_frame():
    frames = _read(_message({"type": "dtmf", "digit": "5", "duration_ms": 120, "call_id": "c"}))
    assert len(frames) == 1
    assert isinstance(frames[0], InputDTMFFrame)
    assert frames[0].button == KeypadEntry.FIVE


def test_the_dtmf_alias_is_read():
    frames = _read(_message({"type": "dtmf", "dtmf": "#"}))
    assert [f.button for f in frames] == [KeypadEntry.POUND]


def test_a_transfer_target_press_and_a_bad_digit_are_dropped():
    assert _read(_message({"type": "dtmf", "digit": "1", "source": "transfer_target"})) == []
    assert _read(_message({"type": "dtmf", "digit": "A"})) == []
    assert _read(_message({"type": "dtmf"})) == []


def test_other_messages_and_audio_pass_through():
    frames = _read(_message({"type": "hello"}))
    assert len(frames) == 1
    assert isinstance(frames[0], InputTransportMessageFrame)
    assert frames[0].message == {"type": "hello"}

    frames = _read(_wire(OutputAudioRawFrame(audio=bytes(640), sample_rate=16000, num_channels=1)))
    assert len(frames) == 1
    assert isinstance(frames[0], InputAudioRawFrame)
