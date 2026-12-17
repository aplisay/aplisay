"""A hand-back on the voiceblender gateway: a person on a bridged call gives
the caller's leg back to an agent."""

from __future__ import annotations

import asyncio

import pytest

from pipecat_aplisay.sip_gateway.voiceblender_gateway import (
    VoiceblenderSipGateway,
    _VbGatewaySession,
)

ATTACH = ("POST", "/v1/legs/leg-caller/agent/pipecat")
ALREADY = '409 {"error":"agent already attached to this leg"}'


@pytest.fixture
def gateway(monkeypatch):
    monkeypatch.setenv("PIPECAT_SIP_OUTBOUND", "sbc.example:5060")
    monkeypatch.delenv("PIPECAT_SIP_PASSWORD", raising=False)
    gw = VoiceblenderSipGateway()
    gw.calls = []
    # Errors for the attach requests, in order. None: the engine accepts.
    gw.attach_answers = []

    async def call_api(method, path, body, *, raise_on_error=True):
        gw.calls.append((method, path))
        if (method, path) == ATTACH and gw.attach_answers:
            error = gw.attach_answers.pop(0)
            if error:
                raise RuntimeError(f"voiceblender {method} {path} -> {error}")
        return None

    monkeypatch.setattr(gw, "_call_api", call_api)
    return gw


def _bridged_caller(gw) -> _VbGatewaySession:
    session = _VbGatewaySession(
        transport=None, session_id="s-caller", leg_id="leg-caller", _gateway=gw
    )
    session.bridged = True
    session.bridge_room_id = "room-1"
    session.bridge_peer_leg_id = "leg-target"
    return session


def _hand_back(session) -> None:
    asyncio.run(session.takeover_to_agent(agent_ws_session_id="s-next"))


def _calls(gw) -> list:
    """The requests made, less the removal of the bridge's room: the gateway
    may tidy that up as well, and it is not what these tests are about."""
    return [call for call in gw.calls if call != ("DELETE", "/v1/rooms/room-1")]


def test_the_hand_back_drops_the_target_and_attaches_the_agent(gateway):
    caller = _bridged_caller(gateway)
    _hand_back(caller)
    assert _calls(gateway) == [
        ("DELETE", "/v1/legs/leg-target"),
        ("DELETE", "/v1/rooms/room-1/legs/leg-caller"),
        ATTACH,
    ]
    assert not caller.bridged


def test_an_agent_the_engine_still_holds_is_stopped_and_the_attach_is_sent_again(gateway):
    gateway.attach_answers = [ALREADY, None]
    _hand_back(_bridged_caller(gateway))
    assert _calls(gateway)[2:] == [
        ATTACH,
        ("DELETE", "/v1/legs/leg-caller/agent"),
        ATTACH,
    ]


def test_the_attach_is_sent_again_only_once(gateway):
    gateway.attach_answers = [ALREADY, ALREADY]
    with pytest.raises(RuntimeError, match="agent already attached"):
        _hand_back(_bridged_caller(gateway))
    assert gateway.calls.count(ATTACH) == 2


def test_another_refusal_of_the_attach_is_not_sent_again(gateway):
    gateway.attach_answers = ['409 {"error":"leg not connected"}']
    with pytest.raises(RuntimeError, match="leg not connected"):
        _hand_back(_bridged_caller(gateway))
    assert gateway.calls.count(ATTACH) == 1
    assert ("DELETE", "/v1/legs/leg-caller/agent") not in gateway.calls
