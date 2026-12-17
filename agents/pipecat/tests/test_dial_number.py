"""The number a transfer dials.

The cases are shared with the API server and the LiveKit worker
(tests/fixtures/dial-numbers.json at the repo root).
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

from pipecat_aplisay import api_client, outbound_filter
from pipecat_aplisay.call_session import CallSession
from pipecat_aplisay.dial_number import dial_number

CASES = json.loads(
    (Path(__file__).resolve().parents[3] / "tests" / "fixtures" / "dial-numbers.json").read_text("utf-8")
)["cases"]

AGENT = {
    "id": "agent-1",
    "modelName": "pipecat:openai/gpt-4o",
    "organisationId": "org-1",
    "userId": "user-1",
    "options": {},
}


@pytest.mark.parametrize("case", CASES, ids=[json.dumps(c["in"]) for c in CASES])
def test_shared_cases(case: dict) -> None:
    assert dial_number(case["in"]) == case["dial"]


def _platform(monkeypatch, response: dict) -> list:
    asked: list = []

    async def fake(**kwargs):  # noqa: ANN003
        asked.append(kwargs["called_id"])
        return response

    monkeypatch.setattr(api_client, "authorise_outbound_destination", fake)
    return asked


def _decide(number: str) -> outbound_filter.OutboundDecision:
    return asyncio.run(outbound_filter.authorise_destination(number=number, agent=AGENT))


def test_the_decision_carries_the_number_the_platform_returned(monkeypatch) -> None:
    _platform(monkeypatch, {"allowed": True, "code": "ok", "dial": "02079460810"})
    assert _decide("020 7946 0810").dial == "02079460810"


@pytest.mark.parametrize("case", CASES, ids=[json.dumps(c["in"]) for c in CASES])
def test_with_no_number_from_the_platform_the_worker_cleans_it_by_the_shared_cases(monkeypatch, case: dict) -> None:
    _platform(monkeypatch, {"allowed": True, "code": "ok"})
    decision = asyncio.run(outbound_filter.authorise_destination(number=case["in"], agent=AGENT))
    if case["dial"] is None:
        assert decision.allowed is False
        assert decision.dial is None
    else:
        assert decision.allowed is True
        assert decision.dial == case["dial"]


def _session(**kwargs) -> CallSession:
    call = api_client.CallRecord(
        id="call-1", userId="user-1", organisationId="org-1",
        instanceId="inst-1", agentId="agent-1", persisted=False,
    )

    class _GatewaySession:
        transport = None

        def __init__(self) -> None:
            self.transfers: list = []

        async def transfer(self, request) -> None:  # noqa: ANN001
            self.transfers.append(request)

        async def shutdown(self) -> None:  # pragma: no cover
            return None

    return CallSession(
        session_id="s1",
        agent=dict(AGENT),
        instance={"streamLog": False},
        sip_gateway=None,  # type: ignore[arg-type]
        gateway_session=_GatewaySession(),  # type: ignore[arg-type]
        call=call,
        **kwargs,
    )


def test_a_tool_transfer_dials_the_number_the_check_returned(monkeypatch) -> None:
    asked = _platform(monkeypatch, {"allowed": True, "code": "ok", "dial": "+442079460810"})
    session = _session(aplisay_id="trunk-1")

    asyncio.run(session._on_transfer({"number": " +44 20 7946 0810 ", "operation": "blind"}))

    assert asked == ["+44 20 7946 0810"]
    [request] = session.gateway_session.transfers
    assert request.destination == "+442079460810"


def test_a_tool_transfer_to_a_sip_address_is_refused_before_any_dial(monkeypatch) -> None:
    _platform(monkeypatch, {"allowed": True, "code": "ok"})
    session = _session(aplisay_id="trunk-1")

    result = asyncio.run(session._on_transfer({"number": "sip:+442079460810@example.com"}))

    assert result["status"] == "FAILED"
    assert "not a phone number" in result["reason"]
    assert session.gateway_session.transfers == []


def test_a_browser_call_bridge_gets_the_number_the_check_returned(monkeypatch) -> None:
    _platform(monkeypatch, {"allowed": True, "code": "ok", "dial": "02079460810"})
    session = _session()
    session.is_webrtc_origin = True
    seen: list = []

    async def bridge(args):  # noqa: ANN001
        seen.append(args["number"])
        return {"status": "OK"}

    session._do_webrtc_bridge = bridge  # type: ignore[method-assign]
    session._do_webrtc_consultative = bridge  # type: ignore[method-assign]
    asyncio.run(session._on_transfer({"number": "020-7946-0810"}))
    asyncio.run(session._on_transfer({"number": "020-7946-0810", "operation": "consultative"}))
    assert seen == ["02079460810", "02079460810"]
