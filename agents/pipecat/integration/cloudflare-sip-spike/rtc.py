"""The aiortc pieces the peer spike and the stand-in share."""

from __future__ import annotations

import asyncio
import fractions
import re
import time

import av
import numpy as np
from aiortc import (
    MediaStreamTrack,
    RTCConfiguration,
    RTCIceServer,
    RTCPeerConnection,
    RTCRtpSender,
)

from tones import FRAME, RATE, silence

CLOUDFLARE_STUN = "stun:stun.cloudflare.com:3478"


def rtc_config(stun: str | None) -> RTCConfiguration:
    """With no STUN server aiortc must be told so, or it asks Google's."""
    servers = [RTCIceServer(urls=stun)] if stun and stun != "none" else []
    return RTCConfiguration(iceServers=servers)


def prefer_codec(transceiver, mime: str) -> None:
    """Offer only this audio codec, for example "audio/PCMA"."""
    codecs = [
        codec
        for codec in RTCRtpSender.getCapabilities("audio").codecs
        if codec.mimeType.lower() == mime.lower()
    ]
    if not codecs:
        raise ValueError(f"aiortc has no codec {mime}")
    transceiver.setCodecPreferences(codecs)


def audio_codecs(sdp: str) -> list[str]:
    """The audio codecs an SDP names, in order, without telephone-event."""
    names = re.findall(r"^a=rtpmap:\d+ ([A-Za-z0-9-]+/\d+)", sdp, flags=re.MULTILINE)
    return [name for name in names if not name.lower().startswith("telephone-event")]


def offers_telephone_event(sdp: str) -> bool:
    return bool(re.search(r"^a=rtpmap:\d+ telephone-event/", sdp, flags=re.MULTILINE | re.I))


async def wait_connected(pc: RTCPeerConnection, timeout: float = 15.0) -> None:
    deadline = time.monotonic() + timeout
    while pc.connectionState != "connected":
        if pc.connectionState in ("failed", "closed"):
            raise RuntimeError(f"the WebRTC connection is {pc.connectionState}")
        if time.monotonic() > deadline:
            raise TimeoutError(f"no WebRTC connection after {timeout:.0f} s ({pc.connectionState})")
        await asyncio.sleep(0.05)


class PacedTrack(MediaStreamTrack):
    """An audio source that hands aiortc one 20 ms frame every 20 ms.

    It plays what `push` gave it, and silence when that runs out. A subclass
    overrides `samples` to make its own audio.
    """

    kind = "audio"
    MAX_QUEUED = 2 * RATE

    def __init__(self) -> None:
        super().__init__()
        self._queue = silence(0)
        self._started: float | None = None
        self._frames = 0

    def push(self, pcm: np.ndarray) -> None:
        self._queue = np.concatenate([self._queue, pcm.astype(np.int16)])[-self.MAX_QUEUED :]

    def clear(self) -> None:
        self._queue = silence(0)

    def queued(self) -> np.ndarray:
        """The next frame of what was pushed, padded with silence."""
        take, self._queue = self._queue[:FRAME], self._queue[FRAME:]
        if len(take) < FRAME:
            take = np.concatenate([take, silence(FRAME - len(take))])
        return take

    def samples(self) -> np.ndarray:
        return self.queued()

    async def recv(self) -> av.AudioFrame:
        if self._started is None:
            self._started = time.monotonic()
        else:
            self._frames += 1
            wait = self._started + self._frames * FRAME / RATE - time.monotonic()
            if wait > 0:
                await asyncio.sleep(wait)
        frame = av.AudioFrame.from_ndarray(self.samples().reshape(1, -1), format="s16", layout="mono")
        frame.sample_rate = RATE
        frame.pts = self._frames * FRAME
        frame.time_base = fractions.Fraction(1, RATE)
        return frame


def to_mono8k() -> av.AudioResampler:
    return av.AudioResampler(format="s16", layout="mono", rate=RATE)


def resample(resampler: av.AudioResampler, frame: av.AudioFrame) -> np.ndarray:
    out = [f.to_ndarray().reshape(-1) for f in resampler.resample(frame)]
    return np.concatenate(out).astype(np.int16) if out else silence(0)
