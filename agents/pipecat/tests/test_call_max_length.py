"""The platform's longest agent call (``AGENT_CALL_MAX_SECONDS``), on a fake clock.

The call's pipeline, the watchdog and the gateways' bridge timers are real;
the build step and the API calls are stubbed.
"""

from __future__ import annotations

import asyncio
from typing import Any, Callable, Optional

import pytest
from pipecat.frames.frames import EndFrame
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.task import PipelineTask
from pipecat.processors.frame_processor import FrameProcessor

from pipecat_aplisay import api_client, call_max_length, invocation_log
from pipecat_aplisay.bridged_transfer import BtaContext, bridge_end_reason
from pipecat_aplisay.call_session import CallSession, setup_takeover_call
from pipecat_aplisay.constants import DISCONNECT_REASONS
from pipecat_aplisay.sip_gateway import voiceblender_gateway
from pipecat_aplisay.sip_gateway.base import TransferRequest
from pipecat_aplisay.sip_gateway.sipbridge_gateway import _SbGatewaySession
from pipecat_aplisay.sip_gateway.voiceblender_gateway import VoiceblenderSipGateway, _VbGatewaySession

LIMIT = 14400.0
MAX = DISCONNECT_REASONS["CALL_MAX_LENGTH"]
TIMEOUT = DISCONNECT_REASONS["SESSION_TIMEOUT"]


class _Handle:
    def __init__(self, at: float, fn: Callable[[], Any]) -> None:
        self.at = at
        self.fn = fn
        self.done = False

    def cancel(self) -> None:
        self.done = True


class FakeClock(call_max_length.Clock):
    """Moves only when a test advances it."""

    def __init__(self, start: float = 1_700_000_000.0) -> None:
        self.t = start
        self.handles: list[_Handle] = []

    def now(self) -> float:
        return self.t

    def call_later(self, seconds: float, fn: Callable[[], Any]) -> _Handle:
        handle = _Handle(self.t + seconds, fn)
        self.handles.append(handle)
        return handle

    async def sleep(self, seconds: float) -> None:
        fut = asyncio.get_running_loop().create_future()
        handle = self.call_later(seconds, lambda: fut.done() or fut.set_result(None))
        try:
            await fut
        finally:
            handle.cancel()

    def pending(self) -> list[_Handle]:
        return [h for h in self.handles if not h.done]

    async def advance(self, seconds: float) -> None:
        end = self.t + seconds
        while True:
            due = [h for h in self.pending() if h.at <= end]
            if not due:
                break
            first = min(due, key=lambda h: h.at)
            first.done = True
            self.t = first.at
            first.fn()
            for _ in range(20):
                await asyncio.sleep(0)
        self.t = end
        for _ in range(20):
            await asyncio.sleep(0)


@pytest.fixture
def clock(monkeypatch) -> FakeClock:
    fake = FakeClock()
    monkeypatch.setattr(call_max_length, "clock", fake)
    monkeypatch.delenv("AGENT_CALL_MAX_SECONDS", raising=False)
    return fake


# ---- the setting ----------------------------------------------------------


def test_the_setting_is_4_hours_by_default_and_0_means_none() -> None:
    assert call_max_length.platform_max_seconds({}) == 14400
    assert call_max_length.platform_max_seconds({"AGENT_CALL_MAX_SECONDS": ""}) == 14400
    assert call_max_length.platform_max_seconds({"AGENT_CALL_MAX_SECONDS": "600"}) == 600
    assert call_max_length.platform_max_seconds({"AGENT_CALL_MAX_SECONDS": "0"}) == 0
    assert call_max_length.platform_max_seconds({"AGENT_CALL_MAX_SECONDS": "-1"}) == 14400
    assert call_max_length.platform_max_seconds({"AGENT_CALL_MAX_SECONDS": "4h"}) == 14400


# ---- the agent's own pipeline -------------------------------------------------


def _call(call_id: str) -> api_client.CallRecord:
    return api_client.CallRecord(
        id=call_id, userId="u", organisationId="o", instanceId="i", agentId="a", persisted=False
    )


class _Gateway:
    """The gateway session the watchdog shuts down: it stops the pipeline."""

    transport = None

    def __init__(self) -> None:
        self.call_deadline: Optional[float] = None
        self.session: Optional[CallSession] = None

    async def shutdown(self) -> None:
        await self.session._task.cancel()


def _session(agent_options: Optional[dict] = None) -> CallSession:
    gw = _Gateway()
    session = CallSession(
        session_id="s1",
        agent={"id": "a", "modelName": "pipecat:openai/gpt-4o-mini", "prompt": "p", "options": agent_options or {}},
        instance={"streamLog": False},
        sip_gateway=None,  # type: ignore[arg-type]
        gateway_session=gw,  # type: ignore[arg-type]
        call=_call("call-1"),
    )
    gw.session = session
    return session


def _stub(monkeypatch, *, max_duration: Optional[int] = None, ends_at_once: bool = False) -> list:
    ended: list[tuple[str, Optional[str]]] = []

    async def prepare_run(self, agent, model_name, system_prompt, *, history=None):  # noqa: ANN001
        task = PipelineTask(Pipeline([FrameProcessor()]))
        if ends_at_once:
            await task.queue_frames([EndFrame()])
        return task, max_duration

    async def end_call(call, reason=None):  # noqa: ANN001
        ended.append((call.id, reason))

    async def nothing(*_args, **_kwargs) -> None:
        return None

    monkeypatch.setattr(CallSession, "prepare_run", prepare_run)
    monkeypatch.setattr(api_client, "end_call", end_call)
    monkeypatch.setattr(api_client, "save_usage", nothing)
    monkeypatch.setattr(invocation_log, "flush_invocation_logs", nothing)
    return ended


async def _until(predicate: Callable[[], bool]) -> None:
    for _ in range(500):
        if predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("condition not reached")


async def _start(session: CallSession, clock: FakeClock) -> asyncio.Task:
    task, max_duration = await session.prepare_run(session.agent, session.agent["modelName"], "p")
    running = asyncio.create_task(session.run_prepared(task, max_duration))
    await _until(lambda: bool(clock.pending()) or running.done())
    return running


def test_no_transfer_the_call_ends_at_the_deadline_with_its_own_reason(monkeypatch, clock) -> None:
    ended = _stub(monkeypatch)
    session = _session()

    async def run() -> None:
        running = await _start(session, clock)
        assert session.call_deadline == clock.t + LIMIT
        assert session.gateway_session.call_deadline == session.call_deadline
        await clock.advance(LIMIT - 1)
        assert ended == []
        await clock.advance(1)
        await asyncio.wait_for(running, 5)

    asyncio.run(run())
    assert ended[0] == ("call-1", MAX)
    assert clock.pending() == []


def test_the_agents_own_shorter_max_duration_ends_it_as_before(monkeypatch, clock) -> None:
    ended = _stub(monkeypatch, max_duration=300)
    session = _session()

    async def run() -> None:
        running = await _start(session, clock)
        await clock.advance(300)
        await asyncio.wait_for(running, 5)

    asyncio.run(run())
    assert ended[0] == ("call-1", TIMEOUT)


def test_an_agent_max_duration_past_the_limit_gives_way(monkeypatch, clock) -> None:
    ended = _stub(monkeypatch, max_duration=20000)
    session = _session()

    async def run() -> None:
        running = await _start(session, clock)
        await clock.advance(LIMIT)
        await asyncio.wait_for(running, 5)

    asyncio.run(run())
    assert ended[0] == ("call-1", MAX)


def test_the_setting_at_0_leaves_only_the_agents_own_limit(monkeypatch, clock) -> None:
    monkeypatch.setenv("AGENT_CALL_MAX_SECONDS", "0")
    _stub(monkeypatch)
    session = _session()

    async def run() -> None:
        task, _ = await session.prepare_run(session.agent, "m", "p")
        running = asyncio.create_task(session.run_prepared(task, None))
        await asyncio.sleep(0.2)
        assert clock.pending() == []
        assert session.call_deadline is None
        await session._task.cancel()
        await asyncio.wait_for(running, 5)

    asyncio.run(run())
    assert call_max_length.session_limit(300, None, timeout_reason=TIMEOUT, max_reason=MAX) == (300.0, TIMEOUT)


def test_a_call_that_ends_before_the_limit_leaves_no_timer(monkeypatch, clock) -> None:
    ended = _stub(monkeypatch, ends_at_once=True)
    session = _session()

    async def run() -> None:
        task, _ = await session.prepare_run(session.agent, "m", "p")
        await asyncio.wait_for(session.run_prepared(task, None), 5)

    asyncio.run(run())
    assert ended[0] == ("call-1", DISCONNECT_REASONS["ORIGINAL_PARTICIPANT"])
    assert clock.pending() == []


def test_a_handover_between_agents_keeps_the_clock(monkeypatch, clock) -> None:
    ended = _stub(monkeypatch)
    session = _session()

    async def run() -> None:
        running = await _start(session, clock)
        deadline = session.call_deadline
        await clock.advance(3600)
        # What _begin_agent_handover leaves behind once it commits.
        session._pending_agent_handover = {
            "agent": {"id": "b", "modelName": "m", "prompt": "b", "options": {}},
            "system_prompt": "b",
            "call": _call("call-2"),
            "transport": None,
            "history": None,
        }
        await session._task.cancel()
        await _until(lambda: session.call.id == "call-2" and len(clock.pending()) == 1)
        assert session.call_deadline == deadline
        assert clock.pending()[0].at == deadline
        await clock.advance(LIMIT - 3600)
        await asyncio.wait_for(running, 5)

    asyncio.run(run())
    assert ended[0] == ("call-2", MAX)


def test_a_consult_leg_and_a_hand_back_keep_the_callers_deadline(clock) -> None:
    parent = _session()
    parent._start_call_clock()
    consult = _session()
    consult.parent_session = parent
    clock.t += 600
    consult._start_call_clock()
    assert consult.call_deadline == parent.call_deadline

    class _SipGateway:
        async def setup_inbound(self, inbound, params):  # noqa: ANN001
            return _Gateway()

    class _Payload:
        agent = {"id": "b", "modelName": "m", "prompt": "b", "options": {}}
        instance: dict = {}
        call = _call("call-3")
        summary_future = None
        call_deadline = parent.call_deadline

    inbound = type("Inbound", (), {"session_id": "s2"})()
    taken = asyncio.run(setup_takeover_call(_SipGateway(), inbound, payload=_Payload()))  # type: ignore[arg-type]
    assert taken.call_deadline == parent.call_deadline


# ---- sipbridge: the bridge holds the time left ---------------------------------


class _SbGateway:
    outbound_sbc = "sbc.example:5060"

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, Any]] = []

    async def _call_api(self, method, path, body, *, raise_on_error=True):  # noqa: ANN001
        self.calls.append((method, path, body))
        return {}

    def get_consult_call_id(self, session_id: str) -> None:
        return None


def test_sipbridge_blind_bridge_and_consult_bridge_carry_the_time_left(clock) -> None:
    gw = _SbGateway()
    caller = _SbGatewaySession(transport=None, session_id="s", bridge_call_id="c1", _gateway=gw)  # type: ignore[arg-type]
    consult = _SbGatewaySession(transport=None, session_id="t", bridge_call_id="c2", _gateway=gw)  # type: ignore[arg-type]
    caller.call_deadline = clock.t + LIMIT
    clock.t += 1000.5

    req = TransferRequest(destination="+447001", operation="blind", force_bridged=True)
    asyncio.run(caller.transfer(req))
    asyncio.run(caller.bridge_with(consult))
    assert [body["max_seconds"] for _, _, body in gw.calls] == [13400, 13400]

    caller.call_deadline = None
    gw.calls.clear()
    asyncio.run(caller.transfer(req))
    assert "max_seconds" not in gw.calls[0][2]


# ---- voiceblender: the gateway holds the bridge's timer -------------------------


@pytest.fixture
def vb(monkeypatch, clock):
    monkeypatch.setenv("PIPECAT_SIP_OUTBOUND", "sbc.example:5060")
    monkeypatch.delenv("PIPECAT_SIP_PASSWORD", raising=False)
    monkeypatch.setattr(voiceblender_gateway, "_AGENT_REMOVAL_RETRY_SECS", 0)
    gw = VoiceblenderSipGateway()
    gw.calls = []

    async def call_api(method, path, body, *, raise_on_error=True):  # noqa: ANN001
        gw.calls.append((method, path, body))
        if (method, path) == ("POST", "/v1/legs"):
            return {"id": "leg-target"}
        return None

    monkeypatch.setattr(gw, "_call_api", call_api)
    return gw


def _vb_caller(gw, deadline: Optional[float]) -> _VbGatewaySession:
    session = _VbGatewaySession(transport=None, session_id="s", leg_id="leg-caller", _gateway=gw)
    session.call_deadline = deadline
    return session


def _deleted_legs(gw) -> list[str]:
    return [path for method, path, _ in gw.calls if method == "DELETE" and path.startswith("/v1/legs/leg-")]


def test_voiceblender_blind_bridge_ends_both_legs_at_the_deadline(vb, clock) -> None:
    deadline = clock.t + LIMIT
    caller = _vb_caller(vb, deadline)

    async def run() -> None:
        clock.t += 60
        room = await caller._bridge_legs("leg-target", "leg-caller")
        assert [h.at for h in clock.pending()] == [deadline]
        await clock.advance(LIMIT - 61)
        assert _deleted_legs(vb) == []
        await clock.advance(1)
        assert sorted(_deleted_legs(vb)) == ["/v1/legs/leg-caller", "/v1/legs/leg-target"]
        # The engine then reports the legs gone, which removes the room.
        await vb._on_leg_disconnected({"leg_id": "leg-target"})
        assert ("DELETE", f"/v1/rooms/{room}", None) in vb.calls

    asyncio.run(run())
    assert clock.pending() == []


def test_voiceblender_consult_bridge_is_limited_the_same_way(vb, clock) -> None:
    deadline = clock.t + LIMIT
    caller = _vb_caller(vb, deadline)
    consult = _VbGatewaySession(transport=None, session_id="t", leg_id="leg-consult", _gateway=vb)

    async def run() -> None:
        await caller.bridge_with(consult)
        assert [h.at for h in clock.pending()] == [deadline]
        await clock.advance(LIMIT)
        assert sorted(_deleted_legs(vb)) == ["/v1/legs/leg-caller", "/v1/legs/leg-consult"]

    asyncio.run(run())


def test_voiceblender_two_transfers_keep_the_first_deadline(vb, clock) -> None:
    deadline = clock.t + LIMIT
    caller = _vb_caller(vb, deadline)

    async def attach(leg_id, session_id):  # noqa: ANN001
        return None

    vb._attach_pipecat = attach  # type: ignore[method-assign]

    async def run() -> None:
        caller.bridge_room_id = await caller._bridge_legs("leg-target", "leg-caller")
        caller.bridge_peer_leg_id = "leg-target"
        await clock.advance(3600)
        # Handed back to an agent: the bridge's timer goes, the agent's session keeps the deadline.
        await caller.takeover_to_agent(agent_ws_session_id="s2")
        assert clock.pending() == []
        await clock.advance(3600)
        # The second transfer.
        await caller._bridge_legs("leg-target", "leg-caller")
        assert [h.at for h in clock.pending()] == [deadline]

    asyncio.run(run())


def test_voiceblender_bridge_that_ends_first_leaves_no_timer(vb, clock) -> None:
    caller = _vb_caller(vb, clock.t + LIMIT)

    async def run() -> None:
        await caller._bridge_legs("leg-target", "leg-caller")
        await clock.advance(600)
        await vb._on_leg_disconnected({"leg_id": "leg-caller"})
        assert clock.pending() == []
        await clock.advance(LIMIT)
        assert _deleted_legs(vb) == []

    asyncio.run(run())


def test_voiceblender_setting_at_0_sets_no_timer(vb, clock) -> None:
    caller = _vb_caller(vb, None)
    asyncio.run(caller._bridge_legs("leg-target", "leg-caller"))
    assert clock.pending() == []


def test_the_bridged_record_names_the_longest_length_when_it_ended_it(clock) -> None:
    ctx = BtaContext(
        targets={},
        agent={},
        instance={},
        parent_call_id="call-1",
        organisation_id=None,
        user_id=None,
        instance_id=None,
        caller_id="c",
        called_id="d",
        transcript="",
        call_deadline=clock.t + LIMIT,
    )
    clock.t += 600
    assert bridge_end_reason(ctx) == "Bridged call ended"
    clock.t += LIMIT
    assert bridge_end_reason(ctx) == MAX
    ctx.call_deadline = None
    assert bridge_end_reason(ctx) == "Bridged call ended"
