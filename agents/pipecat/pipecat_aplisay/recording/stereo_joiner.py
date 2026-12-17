"""Join the two parties of a bridged part into one stereo recording.

On the voiceblender gateway the engine sends each party's audio to the worker
on a socket of its own: one 20 ms frame of 16-bit mono PCM each mixer tick, with
no time or sequence number on it. ``StereoJoiner`` writes the caller on the left
channel and the target on the right, in the layout of the sipbridge tap.

A frame's place is its count on its socket, from the slot its first frame came
in. The two sockets are fed on the same mixer tick, so counts keep the channels
in step while the worker reads them late (a busy event loop delays both).
Arrival time only corrects a side that has fallen behind for good: the engine
drops a listener's frames when its socket backs up, and a count would then put
the rest of that channel early for the rest of the call. A side whose frames
all arrive at least a frame later than their count says, for a whole second of
arrivals at the rate they are made, is moved on by the frames it lost, and the
gap is silence. A backlog that was only held up comes in faster than that, so it
moves nothing.
"""

from __future__ import annotations

import asyncio
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

import numpy as np
from loguru import logger

CALLER = 0
TARGET = 1
SIDE_NAMES = ("caller", "target")

# Frames over which a side must stay late before it is moved on: one second.
_LATENESS_WINDOW = 50


@dataclass
class _Side:
    next_slot: Optional[int] = None
    frames: dict[int, bytes] = field(default_factory=dict)
    rest: bytes = b""
    closed: bool = False
    first_at: Optional[float] = None
    base_late: Optional[float] = None
    # (arrival, lateness) of the last messages
    recent: deque = field(default_factory=lambda: deque(maxlen=_LATENESS_WINDOW))
    placed: int = 0
    gap_frames: int = 0
    dropped: int = 0


class StereoJoiner:
    """Writes two mono streams to ``sink.append_pcm`` as one stereo stream."""

    def __init__(
        self,
        sink: Any,
        *,
        sample_rate: int = 16000,
        frame_ms: int = 20,
        hold_ms: int = 1000,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._sink = sink
        self._rate = sample_rate
        self._frame_s = frame_ms / 1000.0
        self._frame_bytes = sample_rate * frame_ms // 1000 * 2
        self._silence = bytes(self._frame_bytes)
        # How long a slot waits for a side that has not sent it.
        self._hold = max(1, hold_ms // frame_ms)
        self._clock = clock
        self._sides = (_Side(), _Side())
        self._origin: Optional[float] = None
        self._written = 0
        self._finished = False
        self._lock = asyncio.Lock()

    @property
    def origin(self) -> Optional[float]:
        """When the first frame of either side came in: the recording's start."""
        return self._origin

    async def push(self, side: int, pcm: bytes, at: Optional[float] = None) -> None:
        """Take audio from one side's socket, as it came in."""
        if self._finished or not pcm:
            return
        at = self._clock() if at is None else at
        s = self._sides[side]
        if s.closed:
            return
        data = s.rest + pcm
        count = len(data) // self._frame_bytes
        s.rest = data[count * self._frame_bytes :]
        if count == 0:
            return
        if self._origin is None:
            self._origin = at
        if s.first_at is None:
            s.first_at = at
        if s.next_slot is None:
            s.next_slot = max(self._written, round((at - self._origin) / self._frame_s))
        self._catch_up(s, at, count)
        for i in range(count):
            frame = data[i * self._frame_bytes : (i + 1) * self._frame_bytes]
            if s.next_slot < self._written:
                s.dropped += 1  # its slot has been written already
            else:
                s.frames[s.next_slot] = frame
                s.placed += 1
            s.next_slot += 1
        await self._write(at)

    def close(self, side: int) -> None:
        """No more audio comes from this side. Its slots from here are silence."""
        self._sides[side].closed = True

    async def finish(self) -> dict:
        """Write what is left, and stop. Returns figures for the log."""
        if not self._finished:
            async with self._lock:
                self._finished = True
                ends = [s.next_slot for s in self._sides if s.next_slot is not None]
                if ends:
                    await self._write_to(max(ends))
        return self.figures()

    def figures(self) -> dict:
        def side(s: _Side) -> dict:
            first = None
            if s.first_at is not None and self._origin is not None:
                first = round((s.first_at - self._origin) * 1000)
            return {
                "first_frame_ms": first,
                "frames": s.placed,
                "gap_frames": s.gap_frames,
                "dropped_frames": s.dropped,
            }

        return {
            "seconds": round(self._written * self._frame_s, 2),
            **{name: side(s) for name, s in zip(SIDE_NAMES, self._sides)},
        }

    def _catch_up(self, s: _Side, at: float, count: int) -> None:
        # The last frame of a message is the one that came in at ``at``.
        due = self._origin + (s.next_slot + count - 1) * self._frame_s
        late = at - due
        s.base_late = late if s.base_late is None else min(s.base_late, late)
        s.recent.append((at, late))
        if len(s.recent) < _LATENESS_WINDOW:
            return
        if s.recent[-1][0] - s.recent[0][0] < 0.9 * (_LATENESS_WINDOW - 1) * self._frame_s:
            return  # a backlog coming in at once
        behind = min(late for _, late in s.recent) - s.base_late
        if behind <= 0.75 * self._frame_s:
            return
        lost = round(behind / self._frame_s)
        s.next_slot += lost
        s.gap_frames += lost
        s.recent.clear()

    async def _write(self, now: float) -> None:
        now_slot = round((now - self._origin) / self._frame_s)
        by_time = now_slot - self._hold + 1
        waits: list[float] = []
        ends: list[int] = []
        for s in self._sides:
            if s.next_slot is not None:
                ends.append(s.next_slot)
            if s.closed:
                continue
            waits.append(s.next_slot if s.next_slot is not None else by_time)
        upto = min(waits) if waits else max(ends)
        upto = min(max(upto, by_time), max(ends))
        async with self._lock:
            if not self._finished:
                await self._write_to(upto)

    async def _write_to(self, upto: int) -> None:
        if upto <= self._written:
            return
        left = bytearray()
        right = bytearray()
        caller, target = self._sides
        for slot in range(self._written, upto):
            left += caller.frames.pop(slot, self._silence)
            right += target.frames.pop(slot, self._silence)
        self._written = upto
        stereo = np.empty(len(left), dtype=np.int16)
        stereo[0::2] = np.frombuffer(left, dtype=np.int16)
        stereo[1::2] = np.frombuffer(right, dtype=np.int16)
        try:
            await self._sink.append_pcm(stereo.tobytes(), self._rate, 2)
        except Exception as e:  # noqa: BLE001
            logger.warning(f"bridged transfer: recording write failed: {e}")
