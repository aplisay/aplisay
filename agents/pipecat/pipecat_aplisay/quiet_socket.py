"""Keep the VoiceBlender engine's agent socket open while the agent is quiet.

The engine closes an agent's socket that has sent it nothing for 60 s, and it
answers no WebSocket ping. Pipecat's output transport sends nothing while the
bot has no audio, so a call whose agent says nothing for a minute would be cut.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable
from typing import Any

from loguru import logger
from pipecat.frames.frames import OutputAudioRawFrame
from pipecat.serializers.protobuf import ProtobufFrameSerializer

# The longest gap between two sends is twice this. The engine allows 60 s.
QUIET_SECS = 20.0


async def keep_quiet_socket_open(
    websocket: Any,
    quiet_secs: float = QUIET_SECS,
    *,
    sleep: Callable[[float], Awaitable[Any]] = asyncio.sleep,
    now: Callable[[], float] = time.monotonic,
) -> None:
    """Send 20 ms of silence whenever the socket has sent nothing for ``quiet_secs``.

    Runs until it is cancelled or the socket has closed. Silence is not sent
    while anything else is: a frame of it in the middle of speech would be heard.
    """
    sent_at = now()
    plain_send = websocket.send

    async def send(message: Any) -> None:
        nonlocal sent_at
        sent_at = now()
        await plain_send(message)

    # Starlette's send_bytes, send_text and close all go through send, so this
    # sees what the transport sends as well.
    websocket.send = send
    try:
        silence = await ProtobufFrameSerializer().serialize(
            OutputAudioRawFrame(audio=bytes(640), sample_rate=16000, num_channels=1)
        )
        while True:
            await sleep(quiet_secs)
            if now() - sent_at >= quiet_secs:
                for payload in silence:
                    await websocket.send_bytes(payload)
    except Exception as e:  # noqa: BLE001
        # Nearly always: the socket has closed.
        logger.debug(f"voiceblender quiet socket: keeper ended: {e}")
