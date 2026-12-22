"""Spike 2: an aiortc peer on a Cloudflare SIP call.

The worker's own WebRTC library joins the SFU twice: one connection
publishes the agent's audio, one receives the caller's. The first is made
before any call and kept, so answering does not wait for it.
"""

from __future__ import annotations

import asyncio
import dataclasses
import logging
import time
import wave
from pathlib import Path

import av
import numpy as np
from aiortc import RTCPeerConnection, RTCSessionDescription
from aiortc.mediastreams import MediaStreamError

from cfsfu import Sfu, track_errors
from rtc import (
    PacedTrack,
    audio_codecs,
    offers_telephone_event,
    prefer_codec,
    resample,
    rtc_config,
    to_mono8k,
    wait_connected,
)
from tones import FRAME, PING_FRAMES, PING_HZ, RATE, DtmfDetector, PingDetector, Tone, level_dbfs, silence

log = logging.getLogger("spike")

TRACK_NAME = "agent"
BEEP_FRAMES = 25  # half a second
PING_EVERY_FRAMES = 100  # two seconds


class AgentTrack(PacedTrack):
    """What the caller hears. Silent between calls."""

    def __init__(self, clip: np.ndarray | None = None) -> None:
        super().__init__()
        self.mode = "silence"
        self.pings_sent: list[float] = []
        self._clip = clip
        self._clip_at = 0
        self._call_frames = 0
        self._tone = Tone(440)
        self._ping = Tone(PING_HZ, amplitude=0.5)

    def start_call(self, mode: str) -> None:
        self.clear()
        self.pings_sent = []
        self._call_frames = 0
        self._clip_at = 0
        self.mode = mode

    def end_call(self) -> None:
        self.mode = "silence"
        self.clear()

    def samples(self) -> np.ndarray:
        if self.mode == "silence":
            return silence(FRAME)
        n = self._call_frames
        self._call_frames += 1
        if self.mode == "tone":
            return self._tone.next(FRAME)
        if self.mode == "echo":
            # A beep first: it proves the agent's side with nobody speaking.
            if n < BEEP_FRAMES:
                return self._tone.next(FRAME)
            if n == BEEP_FRAMES:
                self.clear()
            return self.queued()
        if self.mode == "ping":
            at = n % PING_EVERY_FRAMES
            if at == 0:
                self.pings_sent.append(time.monotonic())
            return self._ping.next(FRAME) if at < PING_FRAMES else silence(FRAME)
        if self.mode == "file" and self._clip is not None and len(self._clip):
            take = self._clip[self._clip_at : self._clip_at + FRAME]
            self._clip_at = (self._clip_at + FRAME) % len(self._clip)
            return np.concatenate([take, silence(FRAME - len(take))])
        return silence(FRAME)


def load_clip(path: str) -> np.ndarray:
    """Any audio file PyAV reads, as 8 kHz mono."""
    resampler = to_mono8k()
    parts = []
    with av.open(path) as container:
        for frame in container.decode(audio=0):
            parts.append(resample(resampler, frame))
    return np.concatenate(parts) if parts else silence(0)


class Peer:
    def __init__(self, sfu: Sfu, args) -> None:
        self.sfu = sfu
        self.args = args
        self.mode = "file" if args.play else args.mode
        self.agent = AgentTrack(load_clip(args.play) if args.play else None)
        self.session_id: str | None = None
        self.published_as: list[str] = []
        self._publisher: RTCPeerConnection | None = None
        self._receiver: RTCPeerConnection | None = None
        self._reader: asyncio.Task | None = None
        self._wav: wave.Wave_write | None = None

    @property
    def publication(self) -> dict:
        return {"sessionId": self.session_id, "trackName": TRACK_NAME}

    async def publish(self) -> None:
        """Publish the agent's track. The endpoint offers, the SFU answers."""
        pc = self._publisher = RTCPeerConnection(rtc_config(self.args.stun))
        _log_state(pc, "publishing")
        transceiver = pc.addTransceiver(self.agent, direction="sendonly")
        if self.args.publish_codec != "any":
            prefer_codec(transceiver, f"audio/{self.args.publish_codec}")
        await pc.setLocalDescription(await pc.createOffer())
        self.session_id = (await self.sfu.call("POST", "/sessions/new")).data["sessionId"]
        reply = await self.sfu.call(
            "POST",
            f"/sessions/{self.session_id}/tracks/new",
            {
                "sessionDescription": {"type": "offer", "sdp": pc.localDescription.sdp},
                "tracks": [{"location": "local", "mid": transceiver.mid, "trackName": TRACK_NAME}],
            },
        )
        if track_errors(reply.data):
            raise RuntimeError(f"the SFU refused the agent's track: {track_errors(reply.data)}")
        answer = reply.data["sessionDescription"]
        await pc.setRemoteDescription(RTCSessionDescription(sdp=answer["sdp"], type=answer["type"]))
        started = time.monotonic()
        await wait_connected(pc)
        self.published_as = audio_codecs(answer["sdp"])
        log.info(
            "peer: publishing as %s, connected %s ms after the answer",
            self.published_as[:1] or "?",
            round((time.monotonic() - started) * 1000),
        )

    async def subscribe(self, ingress: dict, rec: dict, accepted_at: float) -> None:
        """Receive the caller's track. The SFU offers, the endpoint answers."""
        pc = self._receiver = RTCPeerConnection(rtc_config(self.args.stun))
        _log_state(pc, "receiving")

        @pc.on("track")
        def on_track(track) -> None:
            self._reader = asyncio.create_task(self._read(track, rec, accepted_at))

        session_id = (await self.sfu.call("POST", "/sessions/new")).data["sessionId"]
        reply = await self.sfu.call(
            "POST",
            f"/sessions/{session_id}/tracks/new",
            {"tracks": [{"location": "remote", **ingress}]},
        )
        if track_errors(reply.data):
            raise RuntimeError(f"the SFU refused the caller's track: {track_errors(reply.data)}")
        offer = reply.data["sessionDescription"]
        rec["callerTrackOffered"] = audio_codecs(offer["sdp"])
        rec["callerTrackOffersTelephoneEvent"] = offers_telephone_event(offer["sdp"])
        await pc.setRemoteDescription(RTCSessionDescription(sdp=offer["sdp"], type=offer["type"]))
        await pc.setLocalDescription(await pc.createAnswer())
        rec["callerTrackAnswered"] = audio_codecs(pc.localDescription.sdp)
        await self.sfu.call(
            "PUT",
            f"/sessions/{session_id}/renegotiate",
            {"sessionDescription": {"type": "answer", "sdp": pc.localDescription.sdp}},
        )
        await wait_connected(pc)
        rec["acceptToSubscribedMs"] = round((time.monotonic() - accepted_at) * 1000)
        if self.args.record:
            folder = Path(self.args.record)
            folder.mkdir(parents=True, exist_ok=True)
            path = folder / f"caller-{rec['callId'][:12]}.wav"
            self._wav = wave.open(str(path), "wb")
            self._wav.setnchannels(1)
            self._wav.setsampwidth(2)
            self._wav.setframerate(RATE)
            rec["recording"] = str(path)
        self.agent.start_call(self.mode)
        log.info("peer: receiving the caller as %s, agent mode %s", rec["callerTrackAnswered"][:1], self.mode)

    async def _read(self, track, rec: dict, accepted_at: float) -> None:
        resampler, keys, pings = to_mono8k(), DtmfDetector(), PingDetector()
        rec.update(dtmfInAudio="", pingRoundTripMs=[], callerFrames=0)
        window: list[np.ndarray] = []
        level_at = time.monotonic()
        pending = silence(0)
        try:
            while True:
                frame = await track.recv()
                now = time.monotonic()
                if not rec["callerFrames"]:
                    rec["acceptToFirstAudioMs"] = round((now - accepted_at) * 1000)
                    rec["callerAudioDecodedAs"] = f"{frame.sample_rate} Hz {frame.layout.name}"
                rec["callerFrames"] += 1
                pcm = resample(resampler, frame)
                if self._wav is not None:
                    self._wav.writeframes(pcm.astype("<i2").tobytes())
                for key in keys.feed(pcm):
                    rec["dtmfInAudio"] += key
                    log.info("peer: keypad tone in the audio: %s", key)
                if self.agent.mode == "echo":
                    self.agent.push(pcm)
                pending = np.concatenate([pending, pcm])
                while len(pending) >= FRAME:
                    block, pending = pending[:FRAME], pending[FRAME:]
                    if self.agent.mode == "ping" and pings.feed(block) and self.agent.pings_sent:
                        delay = now - self.agent.pings_sent[-1]
                        if 0 < delay < 1.9:
                            rec["pingRoundTripMs"].append(round(delay * 1000))
                            log.info("peer: ping came back after %s ms", round(delay * 1000))
                window.append(pcm)
                if now - level_at >= 2:
                    log.info("peer: caller level %s dBFS", level_dbfs(np.concatenate(window)))
                    window, level_at = [], now
        except MediaStreamError:
            pass

    async def call_ended(self, rec: dict) -> None:
        self.agent.end_call()
        if self._receiver is not None:
            rec["receiverStats"] = await _stats(self._receiver)
        if self._publisher is not None:
            rec["publisherStats"] = await _stats(self._publisher)
        if self._reader is not None:
            self._reader.cancel()
            self._reader = None
        if self._receiver is not None:
            await self._receiver.close()
            self._receiver = None
        if self._wav is not None:
            self._wav.close()
            self._wav = None

    async def close(self) -> None:
        for pc in (self._receiver, self._publisher):
            if pc is not None:
                await pc.close()


def _log_state(pc: RTCPeerConnection, name: str) -> None:
    """A connection that drops between calls should say so."""

    @pc.on("connectionstatechange")
    def on_change() -> None:
        if pc.connectionState in ("failed", "disconnected", "closed"):
            log.warning("peer: the %s connection is %s", name, pc.connectionState)


async def _stats(pc: RTCPeerConnection) -> list[dict]:
    """The RTP counters worth keeping: packets, loss, jitter and round trip."""
    keep = ("type", "kind", "packetsReceived", "packetsLost", "jitter", "packetsSent", "roundTripTime", "fractionLost")
    out = []
    for stat in (await pc.getStats()).values():
        fields = dataclasses.asdict(stat) if dataclasses.is_dataclass(stat) else vars(stat)
        if str(fields.get("type", "")).endswith("-rtp"):
            out.append({name: fields[name] for name in keep if fields.get(name) is not None})
    return out
