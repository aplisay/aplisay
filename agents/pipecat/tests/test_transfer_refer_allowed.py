"""Whether a transfer is completed with SIP REFER or with a bridge.

A registration call may use REFER. A trunk call may when the server said so:
with the number on a call in, in the dispatch on a call the platform placed.
The worker does not read the trunk's flags, and ``forceRefer`` in the transfer
call picks REFER only where the call may use it.
"""

from __future__ import annotations

import asyncio

import pytest
from loguru import logger

from pipecat_aplisay import api_client
from pipecat_aplisay.call_session import CallSession

AGENT = {
    "id": "agent-1",
    "modelName": "pipecat:openai/gpt-4o",
    "organisationId": "org-1",
    "userId": "user-1",
    "options": {},
}


class _GatewaySession:
    transport = None

    def __init__(self) -> None:
        self.requests: list = []

    async def transfer(self, req) -> None:
        self.requests.append(req)

    async def shutdown(self) -> None:  # pragma: no cover
        return None


def _session(**kwargs) -> CallSession:
    call = api_client.CallRecord(
        id="call-1", userId="user-1", organisationId="org-1",
        instanceId="inst-1", agentId="agent-1", persisted=False,
    )
    return CallSession(
        session_id="s1",
        agent=dict(AGENT),
        instance={"streamLog": False},
        sip_gateway=None,  # type: ignore[arg-type]
        gateway_session=_GatewaySession(),  # type: ignore[arg-type]
        call=call,
        **kwargs,
    )


# The call as the worker builds it: a trunk call in the server allowed REFER
# on, one it did not, the same two for a call the platform placed, and a
# registration call.
TRUNK_IN_ALLOWED = {"force_refer_transfer": True}
TRUNK_IN = {}
PLACED_ALLOWED = {"refer_allowed": True}
PLACED = {}
REGISTRATION = {"registration_originated": True}


@pytest.fixture
def warnings():
    lines: list[str] = []
    sink = logger.add(lines.append, format="{message}", level="WARNING")
    yield lines
    logger.remove(sink)


@pytest.mark.parametrize(
    "call, args, refer",
    [
        (TRUNK_IN_ALLOWED, {}, True),
        (TRUNK_IN_ALLOWED, {"forceRefer": True}, True),
        (TRUNK_IN_ALLOWED, {"forceBridged": True}, False),
        (TRUNK_IN, {}, False),
        (PLACED_ALLOWED, {}, False),
        (PLACED_ALLOWED, {"forceRefer": True}, True),
        (REGISTRATION, {}, True),
        (REGISTRATION, {"forceBridged": True}, False),
        ({**REGISTRATION, "force_bridged_transfer": True}, {}, False),
        ({**REGISTRATION, "force_bridged_transfer": True}, {"forceRefer": True}, True),
    ],
)
def test_the_mode_of_a_transfer(call, args, refer, warnings):
    assert _session(**call)._resolve_use_refer(args) is refer
    assert warnings == []


@pytest.mark.parametrize(
    "call",
    [TRUNK_IN, PLACED, {"force_refer_transfer": False}, {"force_bridged_transfer": True}],
)
def test_force_refer_on_a_call_that_may_not_use_refer_is_bridged_with_a_warning(call, warnings):
    assert _session(**call)._resolve_use_refer({"forceRefer": True}) is False
    assert len(warnings) == 1
    assert "forceRefer" in warnings[0] and "bridging" in warnings[0]


def test_only_a_true_force_refer_counts(warnings):
    assert _session(**PLACED_ALLOWED)._resolve_use_refer({"forceRefer": "true"}) is False
    assert warnings == []


def _transfer(monkeypatch, call: dict, args: dict):
    async def allowed(**_kwargs):
        return {"allowed": True, "code": "ok", "reason": None, "chargeable": False}

    monkeypatch.setattr(api_client, "authorise_outbound_destination", allowed)
    session = _session(**call)
    result = asyncio.run(session._on_transfer({"number": "+447700900123", **args}))
    assert result["status"] == "OK"
    (request,) = session.gateway_session.requests
    return session, request


def test_a_blind_transfer_with_force_refer_is_sent_to_the_gateway_as_a_bridge(monkeypatch):
    _, request = _transfer(monkeypatch, TRUNK_IN, {"forceRefer": True})
    assert (request.can_refer, request.force_refer, request.force_bridged) == (False, False, True)


def test_a_blind_transfer_on_an_allowed_trunk_call_is_sent_as_a_refer(monkeypatch):
    _, request = _transfer(monkeypatch, TRUNK_IN_ALLOWED, {})
    assert (request.can_refer, request.force_refer, request.force_bridged) == (True, True, False)


def test_the_last_hop_of_a_consultative_transfer_follows_the_same_answer(monkeypatch):
    refused, request = _transfer(monkeypatch, TRUNK_IN, {"operation": "consultative", "forceRefer": True})
    assert refused._consult_use_refer is False
    assert request.force_bridged is True

    allowed, request = _transfer(monkeypatch, PLACED_ALLOWED, {"operation": "consultative", "forceRefer": True})
    assert allowed._consult_use_refer is True
    assert request.force_bridged is False


@pytest.mark.parametrize(
    "dispatch, allowed",
    [({"referAllowed": True}, True), ({}, False), ({"referAllowed": "true"}, False), ({"referAllowed": False}, False)],
)
def test_a_call_the_platform_places_takes_the_answer_from_its_dispatch(monkeypatch, dispatch, allowed):
    from types import SimpleNamespace

    from pipecat_aplisay import worker

    seen: dict = {}

    async def instance_by_id(_instance_id):
        return {"id": "inst-1", "Agent": dict(AGENT)}

    async def setup(_gateway, **kwargs):
        seen.update(kwargs)
        return SimpleNamespace(gateway_session=None)

    async def run_session(*_args):
        return None

    monkeypatch.setattr(api_client, "get_instance_by_id", instance_by_id)
    monkeypatch.setattr(worker, "setup_outbound_call", setup)
    monkeypatch.setattr(worker, "_run_session", run_session)
    app = SimpleNamespace(state=SimpleNamespace(sip_gateway=object(), live_calls={}, calls_by_channel={}, tasks=set()))
    payload = {
        "kind": "outbound", "sessionId": "s1", "callId": "call-1", "instanceId": "inst-1",
        "callerId": "441154960001", "calledId": "+447700900123", "aplisayId": "tk", **dispatch,
    }

    async def run():
        await worker._handle_outbound_dispatch(app, payload)  # type: ignore[arg-type]
        await asyncio.gather(*app.state.tasks)

    asyncio.run(run())
    assert seen["refer_allowed"] is allowed


def test_the_session_of_a_placed_call_holds_the_answer():
    from pipecat_aplisay.call_session import setup_outbound_call

    class Gateway:
        async def originate(self, _params, _session_params):
            return _GatewaySession()

    def placed(**kwargs) -> CallSession:
        return asyncio.run(setup_outbound_call(
            Gateway(),  # type: ignore[arg-type]
            session_id="s1", call_id="call-1", instance={"id": "inst-1"}, agent=dict(AGENT),
            caller_id="441154960001", called_id="+447700900123", aplisay_id="tk", **kwargs,
        ))

    assert placed(refer_allowed=True)._resolve_use_refer({"forceRefer": True}) is True
    assert placed()._resolve_use_refer({"forceRefer": True}) is False
