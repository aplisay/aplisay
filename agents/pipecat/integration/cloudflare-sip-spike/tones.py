"""Test tones and the detectors that listen for them. numpy only.

Telephone audio here is 8 kHz mono, signed 16-bit, in 20 ms frames.
"""

from __future__ import annotations

import numpy as np

RATE = 8000
FRAME = 160  # 20 ms at 8 kHz

DTMF_LOW = (697, 770, 852, 941)
DTMF_HIGH = (1209, 1336, 1477, 1633)
DTMF_KEYS = ("123A", "456B", "789C", "*0#D")
# A tone no keypad makes, for the round trip measurement.
PING_HZ = 2000
PING_FRAMES = 3  # 60 ms


class Tone:
    """A sine wave that keeps its phase from one block to the next."""

    def __init__(self, hz: float, rate: int = RATE, amplitude: float = 0.3) -> None:
        self._step = 2 * np.pi * hz / rate
        self._amplitude = amplitude * 32767
        self._at = 0

    def next(self, samples: int) -> np.ndarray:
        n = np.arange(self._at, self._at + samples)
        self._at += samples
        return (self._amplitude * np.sin(self._step * n)).astype(np.int16)


def silence(samples: int) -> np.ndarray:
    return np.zeros(samples, dtype=np.int16)


def dtmf(digits: str, on: float = 0.1, off: float = 0.1, amplitude: float = 0.25) -> np.ndarray:
    """The keypad tones for `digits`, as a phone that sends them in the audio would."""
    parts = []
    n = np.arange(int(on * RATE))
    for digit in digits:
        row = next(i for i, keys in enumerate(DTMF_KEYS) if digit in keys)
        column = DTMF_KEYS[row].index(digit)
        wave = np.sin(2 * np.pi * DTMF_LOW[row] * n / RATE) + np.sin(
            2 * np.pi * DTMF_HIGH[column] * n / RATE
        )
        parts.append((amplitude * 32767 * wave / 2).astype(np.int16))
        parts.append(silence(int(off * RATE)))
    return np.concatenate(parts) if parts else silence(0)


def level_dbfs(pcm: np.ndarray) -> float:
    if not len(pcm):
        return -100.0
    rms = float(np.sqrt(np.mean(pcm.astype(np.float64) ** 2)))
    return -100.0 if rms < 1 else round(20 * np.log10(rms / 32768), 1)


def stereo48k_to_mono8k(payload: bytes) -> np.ndarray:
    """An adapter payload as telephone audio. Rough: it averages, no filter."""
    stereo = np.frombuffer(payload[: len(payload) // 4 * 4], dtype="<i2").reshape(-1, 2)
    mono = stereo.mean(axis=1)
    mono = mono[: len(mono) // 6 * 6].reshape(-1, 6).mean(axis=1)
    return mono.astype(np.int16)


def _power(block: np.ndarray, hz: float) -> float:
    n = np.arange(len(block))
    return float(np.abs(np.dot(block, np.exp(-2j * np.pi * hz * n / RATE))) ** 2)


class DtmfDetector:
    """Finds keypad tones carried in the audio itself.

    A key is reported once, when two blocks in a row hold one low and one
    high keypad tone and little else.
    """

    BLOCK = 205  # the usual block for keypad tones at 8 kHz

    def __init__(self) -> None:
        self._buffer = np.zeros(0, dtype=np.float64)
        self._candidate: str | None = None
        self._reported: str | None = None

    def feed(self, pcm: np.ndarray) -> list[str]:
        found = []
        self._buffer = np.concatenate([self._buffer, pcm.astype(np.float64)])
        while len(self._buffer) >= self.BLOCK:
            block, self._buffer = self._buffer[: self.BLOCK], self._buffer[self.BLOCK :]
            key = self._key(block)
            if key and key == self._candidate and key != self._reported:
                found.append(key)
                self._reported = key
            if key is None:
                self._reported = None
            self._candidate = key
        return found

    def _key(self, block: np.ndarray) -> str | None:
        energy = float(np.dot(block, block))
        if energy / len(block) < 200.0**2:  # quieter than about -44 dBFS
            return None
        low = [_power(block, hz) for hz in DTMF_LOW]
        high = [_power(block, hz) for hz in DTMF_HIGH]
        row, column = int(np.argmax(low)), int(np.argmax(high))
        # For two equal tones and nothing else this ratio is 1.
        share = (low[row] + high[column]) / (energy * len(block) / 2)
        twist = min(low[row], high[column]) / max(low[row], high[column])
        return DTMF_KEYS[row][column] if share > 0.7 and twist > 0.15 else None


class PingDetector:
    """Reports the start of each burst of the ping tone in the audio."""

    def __init__(self) -> None:
        self._quiet_frames = 100

    def feed(self, pcm: np.ndarray) -> bool:
        block = pcm.astype(np.float64)
        energy = float(np.dot(block, block))
        heard = False
        if len(block) and energy / len(block) > 300.0**2:
            heard = _power(block, PING_HZ) / (energy * len(block) / 2) > 0.5
        # A burst counts once, and only after 200 ms without one.
        start = heard and self._quiet_frames >= 10
        self._quiet_frames = 0 if heard else self._quiet_frames + 1
        return start
