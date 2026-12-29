"""Metrics for operations and capacity tests, in Prometheus text format.

Off unless ``WORKER_METRICS_TOKEN`` is set. The worker then serves
``GET /metrics`` on its HTTP port to a caller that sends the token as a bearer
token. That port is often open to browsers, so there is no way to turn the
route on without a token. See ``docs/self-hosting/metrics.md``.

Nothing here runs for each audio frame, and no label holds a value that comes
from a call.
"""

from __future__ import annotations

import asyncio
import hmac
import os
import threading
import time
from typing import Any, Iterator, Optional

from fastapi import FastAPI, Header, HTTPException, Response

#: How often the event loop timer is due. A shorter interval sees more of the
#: short stalls and costs more.
LOOP_LAG_INTERVAL_SECS = 0.1

_LAG_BUCKETS = (0.001, 0.0025, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0)
_TURN_BUCKETS = (0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0, 5.0, 7.5, 10.0, 20.0)

#: The Prometheus text format that ``generate_latest`` writes.
_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8"


def resident_memory_bytes() -> Optional[int]:
    """The process's resident set size, or None where /proc does not have it."""
    try:
        with open("/proc/self/statm", encoding="ascii") as statm:
            return int(statm.read().split()[1]) * os.sysconf("SC_PAGE_SIZE")
    except OSError:  # non-Linux dev hosts
        return None


def thread_count() -> int:
    """The process's threads, with those that Python did not start."""
    try:
        return len(os.listdir("/proc/self/task"))
    except OSError:  # non-Linux dev hosts
        return threading.active_count()


class WorkerMetrics:
    """The worker's figures. One per process, in a registry of its own."""

    def __init__(self, state: Any) -> None:
        # Imported here, so a worker with metrics off never loads the library.
        from prometheus_client import (
            CollectorRegistry,
            Counter,
            Histogram,
            disable_created_metrics,
        )

        disable_created_metrics()
        self._state = state
        self._registry = CollectorRegistry()
        self.refused_full = Counter(
            "aplisay_worker_calls_refused_full_total",
            "Calls refused because the worker had as many live calls as it may take.",
            registry=self._registry,
        )
        self.loop_lag = Histogram(
            "aplisay_worker_event_loop_lag_seconds",
            "How late a repeating timer fires on the event loop.",
            buckets=_LAG_BUCKETS,
            registry=self._registry,
        )
        self.turn_response = Histogram(
            "aplisay_worker_turn_response_seconds",
            "Time from the end of the caller's speech to the start of the agent's, on pipeline agents.",
            buckets=_TURN_BUCKETS,
            registry=self._registry,
        )
        self._registry.register(self)

    def collect(self) -> Iterator[Any]:
        """The figures that are read at the moment of the request."""
        from prometheus_client.core import GaugeMetricFamily

        yield GaugeMetricFamily(
            "aplisay_worker_live_calls",
            "Calls the worker has now.",
            value=len(getattr(self._state, "live_calls", None) or {}),
        )
        yield GaugeMetricFamily(
            "aplisay_worker_threads", "Threads of the worker process.", value=thread_count()
        )
        memory = resident_memory_bytes()
        if memory is not None:
            yield GaugeMetricFamily(
                "aplisay_worker_resident_memory_bytes",
                "Resident memory of the worker process.",
                value=memory,
            )

    def text(self) -> bytes:
        from prometheus_client import generate_latest

        return generate_latest(self._registry)

    async def watch_loop(self) -> None:
        """Measure event loop lag until cancelled."""
        loop = asyncio.get_running_loop()
        while True:
            due = loop.time() + LOOP_LAG_INTERVAL_SECS
            await asyncio.sleep(LOOP_LAG_INTERVAL_SECS)
            self.loop_lag.observe(max(0.0, loop.time() - due))


class TurnResponseTimer:
    """Times each turn of one pipeline agent. The transcript observer feeds it
    from frames it already reads. Times are wall-clock seconds.

    A turn is timed from when Pipecat's voice detection hears the caller stop,
    less the silence it waits for before it says so. The worker sets up no
    detector for a pipeline agent, but Pipecat's user aggregator adds one by
    default at the worker's input rate. Only when no voice detection frame came
    is a turn timed from its last final transcript, which is later.

    A turn counts only once Pipecat has ended it. So a transcript that Pipecat
    drops, such as one during a protected greeting, is not timed against the
    agent's next speech.
    """

    def __init__(self, metrics: WorkerMetrics) -> None:
        self._metrics = metrics
        self._reset()

    def _reset(self) -> None:
        self._speech_ended_at: Optional[float] = None
        self._from_vad = False
        self._turn_ended = False

    def note_speech_started(self) -> None:
        """Voice detection heard the caller start again."""
        self._reset()

    def note_speech_ended(self, at: float) -> None:
        """Voice detection heard the caller stop, at ``at``."""
        self._speech_ended_at = at
        self._from_vad = True

    def note_transcript(self) -> None:
        """A final transcript of the caller arrived."""
        if not self._from_vad:
            self._speech_ended_at = time.time()

    def note_turn_started(self) -> None:
        # Keeps the end of speech: when voice detection missed the caller, it is
        # the transcript that starts the turn, and it has already been noted.
        self._turn_ended = False

    def note_turn_ended(self) -> None:
        self._turn_ended = True

    def note_agent_started(self) -> None:
        if self._turn_ended and self._speech_ended_at is not None:
            self._metrics.turn_response.observe(max(0.0, time.time() - self._speech_ended_at))
            self._reset()


_metrics: Optional[WorkerMetrics] = None


def note_refused_full() -> None:
    """A call was refused because the worker is full."""
    if _metrics is not None:
        _metrics.refused_full.inc()


def turn_response_timer(mode: str) -> Optional[TurnResponseTimer]:
    """A timer for one session, or None when metrics are off or the agent is
    not a pipeline agent."""
    if _metrics is None or mode != "pipeline":
        return None
    return TurnResponseTimer(_metrics)


def start_loop_watch() -> Optional[asyncio.Task]:
    """Start measuring event loop lag. None when metrics are off."""
    if _metrics is None:
        return None
    return asyncio.create_task(_metrics.watch_loop(), name="metrics-loop-lag")


def install(app: FastAPI) -> bool:
    """Add ``GET /metrics`` if ``WORKER_METRICS_TOKEN`` is set. Without it the
    app is left as it is."""
    global _metrics
    token = (os.environ.get("WORKER_METRICS_TOKEN") or "").strip()
    if not token:
        _metrics = None
        return False
    metrics = _metrics = WorkerMetrics(app.state)
    expected = f"Bearer {token}".encode()

    @app.get("/metrics", include_in_schema=False)
    async def worker_metrics(authorization: Optional[str] = Header(default=None)) -> Response:
        if not hmac.compare_digest((authorization or "").encode(), expected):
            raise HTTPException(status_code=401, detail="invalid metrics token")
        return Response(metrics.text(), headers={"Content-Type": _CONTENT_TYPE})

    return True
