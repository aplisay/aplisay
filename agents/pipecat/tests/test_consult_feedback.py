"""What the first agent hears when the target of a consult refuses.

``consultFeedback`` on the transfer decides whether ``transfer_status`` gives
the target's reason or only "Transfer failed". It must do so for a phone caller
as for a browser one, and nothing the end of the consult leg sets off may
replace it.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from pipecat_aplisay import api_client, worker
from pipecat_aplisay.call_session import (
    CallSession,
    TransferState,
    _builtin_consult_reject,
    build_transfer_agent_dict,
)
from pipecat_aplisay.sip_gateway.kept_session import KeptCall, KeptConsultGatewaySession, KeptGatewaySession
from pipecat_aplisay.sip_gateway.voiceblender_gateway import VoiceblenderSipGateway

REASON = "They are in a meeting until three."
REFUSED = {"state": "rejected", "description": REASON}
GENERIC = {"state": "rejected", "description": "Transfer failed"}
MISSING = object()

FLAGS = [
    pytest.param(True, REFUSED, id="true"),
    pytest.param("true", REFUSED, id="true-string"),
    pytest.param(False, GENERIC, id="false"),
    pytest.param("false", GENERIC, id="false-string"),
    pytest.param(MISSING, GENERIC, id="missing"),
]


def _agent(flag: Any = MISSING) -> dict:
    transfer = {
        "number": {"type": "string", "source": "static", "from": "+442079460810"},
        "operation": {"type": "string", "source": "static", "from": "consultative"},
    }
    if flag is not MISSING:
        transfer["consultFeedback"] = {"type": "boolean", "source": "static", "from": flag}
    return {
        "id": "agent-1", "modelName": "pipecat:openai/gpt-4o", "organisationId": "org-1", "userId": "user-1",
        "options": {},
        "functions": [
            {"name": "transfer", "implementation": "builtin", "platform": "transfer",
             "input_schema": {"properties": transfer}},
            {"name": "transfer_status", "implementation": "builtin", "platform": "transfer_status",
             "input_schema": {"properties": {}}},
        ],
    }


class _Leg:
    """An ordinary gateway session. ``on_shutdown`` stands for what else the
    end of the leg sets off."""

    transport = None

    def __init__(self, on_shutdown=None) -> None:
        self.on_shutdown = on_shutdown
        self.ended = False

    async def transfer(self, _request) -> None:
        return None

    async def shutdown(self) -> None:
        if self.on_shutdown is not None:
            await self.on_shutdown()
        self.ended = True


class _Actions:
    """Call control, which does every action it is asked for."""

    def __init__(self) -> None:
        self.asked: list = []

    async def act(self, _kept, action: str, **_fields) -> dict:
        self.asked.append(action)
        return {"consultId": f"co-{len(self.asked)}"}


def _session(agent: dict, gateway_session: Any, **kwargs) -> CallSession:
    call = api_client.CallRecord(
        id="call-1", userId="user-1", organisationId="org-1", instanceId="inst-1", agentId="agent-1", persisted=False,
    )
    return CallSession(
        session_id="s1", agent=agent, instance={"streamLog": False}, sip_gateway=None,  # type: ignore[arg-type]
        gateway_session=gateway_session, call=call, **kwargs,
    )


def _kept_caller(agent: dict) -> CallSession:
    return _session(agent, KeptGatewaySession(
        transport=None, session_id="s1", leg_id="leg-1",  # type: ignore[arg-type]
        kept=KeptCall(call_id="cc-1", session_id="s1"), actions=_Actions(),  # type: ignore[arg-type]
        gateway=VoiceblenderSipGateway(),
    ))


def _browser_caller(agent: dict) -> CallSession:
    session = _session(agent, _Leg(), is_webrtc_origin=True, relay_endpoint=object())

    async def dial(_args, _transfer_agent) -> None:
        return None

    session._webrtc_consult_bg = dial  # type: ignore[method-assign]
    return session


def _phone_caller(agent: dict) -> CallSession:
    return _session(agent, _Leg())


CALLERS = [
    pytest.param(_phone_caller, id="phone"),
    pytest.param(_kept_caller, id="kept"),
    pytest.param(_browser_caller, id="browser"),
]


async def _use(session: CallSession, agent: dict, tool: str, args: dict | None = None, **kwargs) -> Any:
    [execute] = [t["execute"] for t in session._build_tools_for(agent, **kwargs) if t["schema"]["name"] == tool]
    return await execute(args or {})


async def _start_consult(caller: CallSession, agent: dict) -> None:
    """The first agent's transfer, up to the target's answer."""
    assert (await _use(caller, agent, "transfer"))["status"] == "OK"
    caller.transfer_state = TransferState("talking", "Speaking with transfer target...")


async def _refuse(caller: CallSession, leg: Any = None) -> None:
    kept = getattr(caller.gateway_session, "consult", None)
    if leg is None:
        leg = _Leg() if kept is None else KeptConsultGatewaySession(
            transport=None, session_id="c1", leg_id="", consult=kept,  # type: ignore[arg-type]
        )
    consult_agent = build_transfer_agent_dict(parent_agent=caller.agent, transfer_agent_prompt="p")
    consult = _session(consult_agent, leg, parent_session=caller)
    result = await _use(
        consult, consult_agent, "reject_transfer", {"reason": REASON},
        extra_builtins={"reject_transfer": _builtin_consult_reject(consult)},
    )
    assert result["status"] == "OK"


@pytest.fixture(autouse=True)
def _any_number_allowed(monkeypatch) -> None:
    async def allow(**kwargs):  # noqa: ANN003
        return {"allowed": True, "code": "ok", "dial": kwargs["called_id"]}

    monkeypatch.setattr(api_client, "authorise_outbound_destination", allow)


@pytest.mark.parametrize("make_caller", CALLERS)
@pytest.mark.parametrize("flag, heard", FLAGS)
def test_the_first_agent_hears_the_reason_only_when_asked_for(make_caller, flag, heard) -> None:
    async def run() -> None:
        agent = _agent(flag)
        caller = make_caller(agent)
        await _start_consult(caller, agent)
        await _refuse(caller)
        assert await _use(caller, agent, "transfer_status") == heard

    asyncio.run(run())


@pytest.mark.parametrize("make_caller", CALLERS)
def test_a_second_consult_does_not_keep_the_first_ones_flag(make_caller) -> None:
    async def run() -> None:
        first, second = _agent(True), _agent()
        caller = make_caller(first)
        await _start_consult(caller, first)
        await _refuse(caller)
        assert await _use(caller, first, "transfer_status") == REFUSED
        await _start_consult(caller, second)
        await _refuse(caller)
        assert await _use(caller, second, "transfer_status") == GENERIC

    asyncio.run(run())


def test_the_refusal_is_told_before_the_leg_ends() -> None:
    """The worker's clean-up gives a consult still "talking" a general outcome."""

    async def run() -> None:
        agent = _agent(True)
        caller = _phone_caller(agent)
        seen: list = []

        async def leg_ends() -> None:
            seen.append(await _use(caller, agent, "transfer_status"))

        await _start_consult(caller, agent)
        leg = _Leg(leg_ends)
        await _refuse(caller, leg)
        assert seen == [REFUSED] and leg.ended

    asyncio.run(run())


def test_a_slow_end_of_the_first_leg_does_not_touch_a_second_consult() -> None:
    async def run() -> None:
        agent = _agent(True)
        caller = _phone_caller(agent)
        await _start_consult(caller, agent)
        await _refuse(caller, _Leg(lambda: _start_consult(caller, agent)))
        assert caller.transfer_state.state == "talking"

    asyncio.run(run())


@pytest.mark.parametrize("flag, heard", FLAGS)
@pytest.mark.parametrize(
    "kind, reason",
    [("consult.cancelled", "cancelled"), ("consult.cancelled", "hung_up"), ("consult.failed", "restart")],
)
def test_call_controls_events_do_not_replace_a_refusal(kind, reason, flag, heard) -> None:
    async def run() -> None:
        agent = _agent(flag)
        caller = _kept_caller(agent)
        await _start_consult(caller, agent)
        await _refuse(caller)
        assert caller.gateway_session.actions.asked == ["consult", "cancel"]  # type: ignore[attr-defined]
        worker._apply_callctl_event(caller, "s1", {"id": "e1", "type": kind, "reason": reason})
        assert await _use(caller, agent, "transfer_status") == heard

    asyncio.run(run())


@pytest.mark.parametrize(
    "kind, reason, words", [("consult.cancelled", "hung_up", "hung up"), ("consult.failed", "no_answer", "no_answer")]
)
def test_a_consult_that_ends_with_no_refusal_still_fails(kind, reason, words) -> None:
    async def run() -> None:
        agent = _agent(True)
        caller = _kept_caller(agent)
        await _start_consult(caller, agent)
        worker._apply_callctl_event(caller, "s1", {"id": "e1", "type": kind, "reason": reason})
        assert caller.transfer_state.state == "failed" and words in caller.transfer_state.description

    asyncio.run(run())
