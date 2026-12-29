"""The worker's metrics: off with no token, and each figure moves when the
thing it counts happens. The turn time runs on a real Pipecat pipeline."""

from __future__ import annotations

import asyncio
import re
import subprocess
import sys
import time
import wave
from pathlib import Path
from types import SimpleNamespace

import pipecat
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    Frame,
    LLMContextFrame,
    InputAudioRawFrame,
    TranscriptionFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
    VADUserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
)
from pipecat.observers.base_observer import BaseObserver, FramePushed
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.runner import PipelineRunner
from pipecat.pipeline.task import PipelineTask
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.services.stt_service import STTService

from pipecat_aplisay import metrics, voice_session, worker
from pipecat_aplisay.transcript_observer import TranscriptForwardingObserver
from pipecat_aplisay.user_turn_times import UserTurnClock

TOKEN = "made-up-metrics-token"
AUTH = {"Authorization": f"Bearer {TOKEN}"}
CALLER = "+441632960001"


@pytest.fixture(autouse=True)
def _off_afterwards(monkeypatch):
    monkeypatch.setattr(metrics, "_metrics", None)


@pytest.fixture
def app(monkeypatch):
    """An app with metrics on."""
    monkeypatch.setenv("WORKER_METRICS_TOKEN", TOKEN)
    app = FastAPI()
    app.state.live_calls = {}
    assert metrics.install(app) is True
    return app


def _scrape(app) -> str:
    response = TestClient(app).get("/metrics", headers=AUTH)
    assert response.status_code == 200
    assert response.headers["content-type"] == "text/plain; version=0.0.4; charset=utf-8"
    return response.text


def _value(text: str, name: str) -> float:
    return float(re.search(rf"^{name} (\S+)$", text, re.MULTILINE).group(1))


# ---- the route ----


@pytest.mark.parametrize("token", [None, "", "  "])
def test_with_no_token_set_there_is_no_route_and_nothing_is_measured(monkeypatch, token):
    if token is None:
        monkeypatch.delenv("WORKER_METRICS_TOKEN", raising=False)
    else:
        monkeypatch.setenv("WORKER_METRICS_TOKEN", token)
    app = FastAPI()
    routes = list(app.routes)
    assert metrics.install(app) is False
    assert app.routes == routes
    assert TestClient(app).get("/metrics", headers=AUTH).status_code == 404
    assert metrics.turn_response_timer("pipeline") is None
    assert metrics.start_loop_watch() is None
    metrics.note_refused_full()


def test_the_worker_has_no_metrics_route_and_no_library_by_default():
    code = (
        "import os, sys; os.environ.pop('WORKER_METRICS_TOKEN', None)\n"
        "from pipecat_aplisay import worker\n"
        "assert '/metrics' not in {getattr(r, 'path', None) for r in worker.app.routes}\n"
        "assert 'prometheus_client' not in sys.modules\n"
    )
    subprocess.run([sys.executable, "-c", code], check=True, timeout=60)


def test_the_route_needs_the_token(app):
    client = TestClient(app)
    for headers in ({}, {"Authorization": "Bearer wrong"}, {"Authorization": TOKEN}, {"Authorization": b"Bearer \xff"}):
        response = client.get("/metrics", headers=headers)
        assert response.status_code == 401
        assert "aplisay_worker" not in response.text


# ---- the figures ----


def test_every_figure_is_present_with_its_type_and_no_labels(app):
    text = _scrape(app)
    types = dict(re.findall(r"^# TYPE (\S+) (\S+)$", text, re.MULTILINE))
    assert types == {
        "aplisay_worker_live_calls": "gauge",
        "aplisay_worker_calls_refused_full_total": "counter",
        "aplisay_worker_event_loop_lag_seconds": "histogram",
        "aplisay_worker_turn_response_seconds": "histogram",
        "aplisay_worker_threads": "gauge",
        "aplisay_worker_resident_memory_bytes": "gauge",
    }
    assert set(re.findall(r"(\w+)=\"", text)) == {"le"}


def test_live_calls_threads_and_memory_are_read_at_each_request(app):
    before = _scrape(app)
    assert _value(before, "aplisay_worker_live_calls") == 0
    assert _value(before, "aplisay_worker_threads") >= 1
    assert _value(before, "aplisay_worker_resident_memory_bytes") > 1_000_000
    app.state.live_calls[CALLER] = object()
    after = _scrape(app)
    assert _value(after, "aplisay_worker_live_calls") == 1
    assert CALLER not in after


@pytest.mark.parametrize(
    "decide",
    [
        lambda app: worker._decide_prepare(app, None, {}),
        lambda app: worker._decide_inbound_dispatch(app, None, {"legId": "leg-1"}, 0.0),
    ],
)
def test_a_call_refused_as_full_is_counted(app, decide):
    full = {str(i): object() for i in range(worker.HEALTHZ_MAX_SESSIONS)}
    state = SimpleNamespace(draining=False, live_calls=full)
    status, body, _ = asyncio.run(decide(SimpleNamespace(state=state)))
    assert (status, body["reason"]) == (503, "full")
    assert _value(_scrape(app), "aplisay_worker_calls_refused_full_total") == 1
    # Another refusal is not counted as full.
    state.draining = True
    assert asyncio.run(decide(SimpleNamespace(state=state)))[1]["reason"] == "stopping"
    assert _value(_scrape(app), "aplisay_worker_calls_refused_full_total") == 1


def test_a_blocked_event_loop_shows_as_lag(app, monkeypatch):
    monkeypatch.setattr(metrics, "LOOP_LAG_INTERVAL_SECS", 0.01)

    async def run():
        watch = metrics.start_loop_watch()
        await asyncio.sleep(0.05)
        time.sleep(0.3)  # holds the loop
        await asyncio.sleep(0.05)
        watch.cancel()

    asyncio.run(run())
    text = _scrape(app)
    name = "aplisay_worker_event_loop_lag_seconds"
    count = _value(text, f"{name}_count")
    assert count >= 3
    assert _value(text, f"{name}_sum") >= 0.25
    assert _value(text, rf'{name}_bucket{{le="0.25"}}') < count


# ---- turn response time ----


class _STT(STTService):
    """Passes frames on. The test gives it the transcripts to send."""

    async def run_stt(self, audio):
        yield None


class _Agent(FrameProcessor):
    """Stands in for the model, the voice and the output transport: starts to
    speak ``delay`` seconds after the caller's turn reaches it."""

    def __init__(self, delay: float) -> None:
        super().__init__()
        self._delay = delay
        self.spoke = asyncio.Event()

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMContextFrame):
            await asyncio.sleep(self._delay)
            await self.broadcast_frame(BotStartedSpeakingFrame)
            self.spoke.set()
        await self.push_frame(frame, direction)


def test_a_turn_that_voice_detection_missed_is_timed_from_the_transcript(app):
    """The aggregator and its turn strategies are Pipecat's own. No audio is
    sent, so its voice detector has nothing to hear."""
    timer = metrics.turn_response_timer("pipeline")
    waited = {}

    async def run():
        async def send(message, **kwargs):
            return None

        stt = _STT(ttfs_p99_latency=0.2)
        agent = _Agent(0.3)
        user, assistant = LLMContextAggregatorPair(LLMContext())
        task = PipelineTask(
            Pipeline([stt, user, agent, assistant]),
            observers=[
                TranscriptForwardingObserver(send, mode="pipeline", clock=UserTurnClock(), turn_timer=timer)
            ],
        )

        async def caller():
            await asyncio.sleep(0.3)
            started = time.time()
            await stt.push_frame(TranscriptionFrame("hello", CALLER, "now"))
            await asyncio.wait_for(agent.spoke.wait(), 10)
            waited["secs"] = time.time() - started
            await asyncio.sleep(0.2)
            await task.cancel()

        await asyncio.gather(PipelineRunner(handle_sigint=False).run(task), caller())

    asyncio.run(run())
    text = _scrape(app)
    assert _value(text, "aplisay_worker_turn_response_seconds_count") == 1
    measured = _value(text, "aplisay_worker_turn_response_seconds_sum")
    # The wait to decide that the turn is over is in it, as well as the agent's own delay.
    assert measured == pytest.approx(waited["secs"], abs=0.15)
    assert measured >= 0.3
    assert CALLER not in text


#: A spoken word, 16 kHz mono, that comes with the Pipecat package.
_SPEECH = Path(pipecat.__file__).parent / "services/aws/nova_sonic/ready.wav"
_TRANSCRIPT_DELAY = 0.4


class _Pass(FrameProcessor):
    """Passes every frame on."""

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        await self.push_frame(frame, direction)


class _LateSTT(_STT):
    """Gives its transcript some time after the caller stops, as a vendor does."""

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        if isinstance(frame, VADUserStoppedSpeakingFrame):
            self.create_task(self._transcribe())

    async def _transcribe(self) -> None:
        await asyncio.sleep(_TRANSCRIPT_DELAY)
        await self.push_frame(_transcript())


class _Seen(BaseObserver):
    """When the frames that matter here were first seen."""

    def __init__(self) -> None:
        super().__init__()
        self.vad_stops: dict[float, float] = {}
        self.transcript_at = 0.0
        self.agent_at = 0.0

    async def on_push_frame(self, data: FramePushed) -> None:
        # A broadcast frame goes both ways: read one of the two.
        if data.direction != FrameDirection.DOWNSTREAM:
            return
        frame = data.frame
        if isinstance(frame, VADUserStoppedSpeakingFrame):
            self.vad_stops.setdefault(frame.timestamp, frame.stop_secs)
        elif isinstance(frame, TranscriptionFrame):
            self.transcript_at = self.transcript_at or time.time()
        elif isinstance(frame, BotStartedSpeakingFrame):
            self.agent_at = self.agent_at or time.time()


def test_a_pipeline_agent_is_timed_from_the_voice_detection_pipecat_adds(app, monkeypatch):
    """The worker's own pipeline builder, with speech at the worker's 16 kHz.
    Only the vendors' services and the transport are stand-ins."""
    timer = metrics.turn_response_timer("pipeline")
    seen = _Seen()

    async def send(message, **kwargs):
        return None

    async def run():
        source, sink, agent = _Pass(), _Pass(), _Agent(0.2)
        transport = SimpleNamespace(input=lambda: source, output=lambda: sink)
        monkeypatch.setattr(voice_session, "build_stt_service", lambda _agent: _LateSTT(ttfs_p99_latency=0.2))
        monkeypatch.setattr(voice_session, "build_pipeline_llm", lambda *_: agent)
        monkeypatch.setattr(voice_session, "build_tts_service", lambda _agent: _Pass())
        task, _, _ = await voice_session._build_pipeline(
            transport, "pipecat:openai/gpt-4o-mini", {}, {}, [], "prompt", None
        )
        task.add_observer(
            TranscriptForwardingObserver(send, mode="pipeline", clock=UserTurnClock(), turn_timer=timer)
        )
        task.add_observer(seen)

        async def caller():
            with wave.open(str(_SPEECH)) as wav:
                assert (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) == (16000, 1, 2)
                # The voiced part of the word, over and over: the detector misses
                # speech much shorter than this.
                speech = wav.readframes(wav.getnframes())[3072:15360] * 5
            chunk = 640  # 20 ms
            chunks = [speech[i:i + chunk].ljust(chunk, b"\0") for i in range(0, len(speech), chunk)]
            # At the speed of a call, then silence until the agent speaks.
            for i in range(600):
                if agent.spoke.is_set():
                    break
                audio = chunks[i] if i < len(chunks) else bytes(chunk)
                await task.queue_frame(InputAudioRawFrame(audio, sample_rate=16000, num_channels=1))
                await asyncio.sleep(0.02)
            await asyncio.sleep(0.2)
            await task.cancel()

        await asyncio.gather(PipelineRunner(handle_sigint=False).run(task), caller())

    asyncio.run(run())
    assert len(seen.vad_stops) == 1
    [(reported_at, stop_secs)] = seen.vad_stops.items()
    assert stop_secs > 0
    count, total = _turns(app)
    assert count == 1
    assert total == pytest.approx(seen.agent_at - (reported_at - stop_secs), abs=0.1)
    # Not from the transcript, which came later.
    assert total > seen.agent_at - seen.transcript_at + _TRANSCRIPT_DELAY


def _drive(timer, *frames, clock=True) -> None:
    """Push frames past the observer. Each is seen twice, as on a real pipeline."""

    async def send(message, **kwargs):
        return None

    async def run():
        observer = TranscriptForwardingObserver(
            send, mode="pipeline", clock=UserTurnClock() if clock else None, turn_timer=timer
        )
        stt = _STT()
        for frame in frames:
            for source in (stt, None):
                await observer.on_push_frame(
                    FramePushed(
                        source=source, destination=None, frame=frame,
                        direction=FrameDirection.DOWNSTREAM, timestamp=0,
                    )
                )

    asyncio.run(run())


def _turns(app) -> tuple[float, float]:
    text = _scrape(app)
    name = "aplisay_worker_turn_response_seconds"
    return _value(text, f"{name}_count"), _value(text, f"{name}_sum")


def _transcript() -> TranscriptionFrame:
    return TranscriptionFrame("hello", CALLER, "now")


def test_voice_detection_gives_the_end_of_speech_when_there_is_any(app):
    # Heard to stop 2 s ago, after 0.5 s of silence.
    stopped = VADUserStoppedSpeakingFrame(stop_secs=0.5, timestamp=time.time() - 2.0)
    _drive(
        metrics.turn_response_timer("pipeline"),
        VADUserStartedSpeakingFrame(), UserStartedSpeakingFrame(), stopped, _transcript(),
        UserStoppedSpeakingFrame(), BotStartedSpeakingFrame(),
    )
    count, total = _turns(app)
    assert count == 1
    assert total == pytest.approx(2.5, abs=0.2)


def test_only_the_first_speech_after_a_finished_turn_is_timed(app):
    timer = metrics.turn_response_timer("pipeline")
    # A greeting, and speech that Pipecat did not take as a turn.
    _drive(timer, BotStartedSpeakingFrame(), _transcript(), BotStartedSpeakingFrame())
    assert _turns(app)[0] == 0
    _drive(
        timer,
        _transcript(), UserStartedSpeakingFrame(), UserStoppedSpeakingFrame(),
        BotStartedSpeakingFrame(), BotStartedSpeakingFrame(),
    )
    assert _turns(app)[0] == 1


def test_a_caller_who_goes_on_speaking_is_timed_from_the_last_words(app):
    timer = metrics.turn_response_timer("pipeline")
    first = VADUserStoppedSpeakingFrame(stop_secs=0.0, timestamp=time.time() - 9.0)
    last = VADUserStoppedSpeakingFrame(stop_secs=0.0, timestamp=time.time() - 1.0)
    _drive(
        timer,
        UserStartedSpeakingFrame(), first, UserStoppedSpeakingFrame(),
        VADUserStartedSpeakingFrame(), UserStartedSpeakingFrame(), last, UserStoppedSpeakingFrame(),
        BotStartedSpeakingFrame(),
    )
    count, total = _turns(app)
    assert count == 1
    assert total == pytest.approx(1.0, abs=0.2)


def test_a_realtime_agent_is_not_timed(app):
    assert metrics.turn_response_timer("realtime") is None
