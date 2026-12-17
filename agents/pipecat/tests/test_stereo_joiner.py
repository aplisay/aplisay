"""The joiner that makes one stereo recording of a bridged part from the two
listener legs of the voiceblender gateway."""

from __future__ import annotations

import asyncio

import numpy as np

from pipecat_aplisay.recording.stereo_joiner import CALLER, TARGET, StereoJoiner

F = 0.02  # one frame, in seconds
FRAME = 640  # bytes in 20 ms of 16 kHz mono


def frame(value: int) -> bytes:
    return np.full(FRAME // 2, value, dtype=np.int16).tobytes()


def caller(n: int) -> int:
    return 1000 + n


def target(n: int) -> int:
    return 2000 + n


class _Sink:
    def __init__(self) -> None:
        self.pcm = bytearray()
        self.formats: set = set()

    async def append_pcm(self, audio, sample_rate, num_channels) -> None:
        self.formats.add((sample_rate, num_channels))
        self.pcm += audio

    def slots(self) -> list[tuple[int, int]]:
        """(left, right) of each 20 ms slot written, from its first sample."""
        samples = np.frombuffer(bytes(self.pcm), dtype=np.int16)
        per_slot = FRAME  # stereo samples in a slot: 320 a side
        return [
            (int(samples[i]), int(samples[i + 1])) for i in range(0, len(samples), per_slot)
        ]


def run(steps):
    """Runs (side, value, at) pushes, or ("close", side), then finish."""

    async def go():
        sink = _Sink()
        joiner = StereoJoiner(sink)
        for step in steps:
            if step[0] == "close":
                joiner.close(step[1])
            else:
                side, value, at = step
                await joiner.push(side, frame(value), at=at)
        figures = await joiner.finish()
        return sink, figures

    return asyncio.run(go())


def test_two_sides_in_step_are_caller_left_and_target_right():
    steps = []
    for n in range(100):
        steps += [(CALLER, caller(n), n * F), (TARGET, target(n), n * F + 0.00005)]
    sink, figures = run(steps)
    assert sink.formats == {(16000, 2)}
    assert sink.slots() == [(caller(n), target(n)) for n in range(100)]
    assert figures["seconds"] == 2.0
    assert figures["caller"] == {"first_frame_ms": 0, "frames": 100, "gap_frames": 0, "dropped_frames": 0}


def test_a_side_that_starts_later_starts_at_its_own_time():
    steps = []
    for n in range(60):
        steps.append((CALLER, caller(n), n * F))
        if n >= 5:
            steps.append((TARGET, target(n), n * F + 0.001))
    sink, figures = run(steps)
    slots = sink.slots()
    assert slots[:5] == [(caller(n), 0) for n in range(5)]
    assert slots[5:] == [(caller(n), target(n)) for n in range(5, 60)]
    assert figures["target"]["first_frame_ms"] == 101


def test_a_side_that_never_opens_is_silence():
    sink, _ = run([(CALLER, caller(n), n * F) for n in range(80)])
    assert sink.slots() == [(caller(n), 0) for n in range(80)]


def test_writing_waits_for_a_side_that_has_not_sent_yet_no_longer_than_a_second():
    async def go():
        sink = _Sink()
        joiner = StereoJoiner(sink)
        for n in range(75):
            await joiner.push(CALLER, frame(caller(n)), at=n * F)
        return len(sink.slots())

    # 75 frames in: the last 50 are held back for the other side.
    assert asyncio.run(go()) == 75 - 50


def test_a_side_that_closes_is_silence_from_then_on_and_is_not_waited_for():
    async def go():
        sink = _Sink()
        joiner = StereoJoiner(sink)
        for n in range(20):
            await joiner.push(CALLER, frame(caller(n)), at=n * F)
            await joiner.push(TARGET, frame(target(n)), at=n * F)
        joiner.close(TARGET)
        for n in range(20, 40):
            await joiner.push(CALLER, frame(caller(n)), at=n * F)
        written = len(sink.slots())
        await joiner.finish()
        return written, sink.slots()

    written, slots = asyncio.run(go())
    assert written == 40
    assert slots == [(caller(n), target(n) if n < 20 else 0) for n in range(40)]


def test_frames_a_side_lost_stay_a_gap():
    # The target loses frames 30 to 39. After that its frames come on time, so
    # they arrive late for their count: a second of that moves it on.
    steps = []
    for n in range(200):
        steps.append((CALLER, caller(n), n * F))
        if not 30 <= n < 40:
            steps.append((TARGET, target(n), n * F + 0.0005))
    sink, figures = run(steps)
    slots = sink.slots()
    assert figures["target"]["gap_frames"] == 10
    # Once moved on, every frame is in its own slot again.
    assert slots[100:] == [(caller(n), target(n)) for n in range(100, 200)]
    assert all(left == caller(n) for n, (left, _) in enumerate(slots))


def test_a_stall_in_the_worker_moves_neither_side():
    # The worker reads nothing for 300 ms, then reads both backlogs at once.
    steps = []
    for n in range(150):
        at = n * F if not 50 <= n < 65 else 65 * F
        steps += [(CALLER, caller(n), at), (TARGET, target(n), at + 0.0001)]
    sink, figures = run(steps)
    assert sink.slots() == [(caller(n), target(n)) for n in range(150)]
    assert figures["caller"]["gap_frames"] == figures["target"]["gap_frames"] == 0


def test_a_side_more_than_a_second_behind_loses_only_the_frames_already_written():
    async def go():
        sink = _Sink()
        joiner = StereoJoiner(sink)
        for n in range(120):
            await joiner.push(CALLER, frame(caller(n)), at=n * F)
            if n < 10:
                await joiner.push(TARGET, frame(target(n)), at=n * F)
        # The target's backlog comes in a burst, 2.2 s after it began.
        for n in range(10, 120):
            await joiner.push(TARGET, frame(target(n)), at=120 * F)
        return sink, await joiner.finish()

    sink, figures = asyncio.run(go())
    slots = sink.slots()
    written_before = 120 - 50 + 1  # what a second of hold has let out by the burst
    assert figures["target"]["dropped_frames"] == written_before - 10
    assert slots[:10] == [(caller(n), target(n)) for n in range(10)]
    assert slots[written_before:] == [(caller(n), target(n)) for n in range(written_before, 120)]


def test_parts_of_frames_are_joined_across_messages():
    async def go():
        sink = _Sink()
        joiner = StereoJoiner(sink)
        whole = frame(caller(0)) + frame(caller(1))
        await joiner.push(CALLER, whole[:500], at=0.0)
        await joiner.push(CALLER, whole[500:], at=F)
        await joiner.push(TARGET, frame(target(0)) + frame(target(1)), at=F)
        return sink, await joiner.finish()

    sink, figures = asyncio.run(go())
    assert sink.slots() == [(caller(0), target(0)), (caller(1), target(1))]
    assert figures["caller"]["frames"] == 2


def test_nothing_is_written_after_finish():
    async def go():
        sink = _Sink()
        joiner = StereoJoiner(sink)
        await joiner.push(CALLER, frame(caller(0)), at=0.0)
        await joiner.finish()
        await joiner.push(CALLER, frame(caller(1)), at=F)
        await joiner.finish()
        return sink

    assert asyncio.run(go()).slots() == [(caller(0), 0)]


def test_no_audio_writes_nothing():
    sink, figures = run([])
    assert sink.pcm == b""
    assert figures["seconds"] == 0.0
