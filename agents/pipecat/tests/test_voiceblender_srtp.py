"""SRTP on the calls the voiceblender gateway places: it is offered unless the
trunk forbids it, and a far end that refuses it is called once more with
plain RTP."""

from __future__ import annotations

import asyncio

import pytest

from pipecat_aplisay.sip_gateway.base import GatewaySessionParams, OutboundCallParams
from pipecat_aplisay.sip_gateway.voiceblender_gateway import VoiceblenderSipGateway

ANSWERED = "answered"


@pytest.fixture
def gateway(monkeypatch):
    """A gateway whose engine is a list: ``outcomes`` says how each leg it
    places ends up, in order (answered when the list runs out)."""
    monkeypatch.setenv("PIPECAT_SIP_OUTBOUND", "sbc.example:5060")
    monkeypatch.delenv("PIPECAT_SIP_PASSWORD", raising=False)
    gw = VoiceblenderSipGateway()
    gw.calls = []
    gw.outcomes = []
    gw.engine_refuses = None
    gw.placed = 0

    async def report(leg_id, outcome):
        if outcome == ANSWERED:
            await gw._on_leg_connected({"type": "leg.connected", "leg_id": leg_id})
        else:
            await gw._on_leg_disconnected(
                {"type": "leg.disconnected", "leg_id": leg_id, "cdr": {"reason": outcome}}
            )

    async def call_api(method, path, body, *, raise_on_error=True):
        gw.calls.append((method, path, dict(body) if body else body))
        if (method, path) == ("POST", "/v1/legs"):
            if gw.engine_refuses and "srtp" in body:
                raise RuntimeError(
                    f'voiceblender POST /v1/legs -> 400 {{"error":"{gw.engine_refuses}"}}'
                )
            gw.placed += 1
            leg_id = f"leg-{gw.placed}"
            outcome = gw.outcomes.pop(0) if gw.outcomes else ANSWERED
            asyncio.get_running_loop().call_soon(
                lambda: asyncio.ensure_future(report(leg_id, outcome))
            )
            return {"id": leg_id}
        if method == "POST" and path.endswith("/agent/pipecat"):
            # The engine connects to the worker, which makes the session.
            waiting = gw._pending_outbound.get(body["websocket_url"].rsplit("/", 1)[1])
            if waiting is not None and not waiting.done():
                waiting.set_result(path.split("/")[3])
        return None

    monkeypatch.setattr(gw, "_call_api", call_api)
    return gw


def legs(gw) -> list[dict]:
    """The body of each leg the gateway asked the engine for."""
    return [body for method, path, body in gw.calls if (method, path) == ("POST", "/v1/legs")]


def _call_out(gw, **params):
    return asyncio.run(
        gw.originate(
            OutboundCallParams(caller_id="+441234", called_id="+445678", call_id="call-1", **params),
            GatewaySessionParams(session_id="s-1"),
        )
    )


# ---- a call out ---------------------------------------------------------------


def test_a_call_out_offers_srtp(gateway):
    assert _call_out(gateway) == "leg-1"
    assert [body["srtp"] for body in legs(gateway)] == [True]


def test_a_call_out_on_a_trunk_that_forbids_srtp_is_plain(gateway):
    _call_out(gateway, srtp=False)
    assert [body["srtp"] for body in legs(gateway)] == [False]


@pytest.mark.parametrize("reason", ["not_acceptable", "sip_415", "sip_606"])
def test_a_call_out_refused_for_srtp_is_placed_once_more_as_plain(gateway, reason):
    gateway.outcomes = [reason]
    assert _call_out(gateway, aplisay_id="tk-1") == "leg-2"
    first, second = legs(gateway)
    assert (first["srtp"], second["srtp"]) == (True, False)
    assert {**first, "srtp": False} == second
    assert gateway.pending_attaches["s-1"].leg_id == "leg-2"


def test_a_call_out_refused_twice_fails(gateway):
    gateway.outcomes = ["not_acceptable", "not_acceptable"]
    with pytest.raises(RuntimeError, match="not_acceptable"):
        _call_out(gateway)
    assert [body["srtp"] for body in legs(gateway)] == [True, False]
    assert gateway.pending_attaches == {} and gateway._pending_outbound == {}


def test_a_call_out_that_fails_for_another_reason_is_not_placed_again(gateway):
    gateway.outcomes = ["busy"]
    with pytest.raises(RuntimeError, match="busy"):
        _call_out(gateway)
    assert len(legs(gateway)) == 1


# ---- an engine whose own setting rules the request out --------------------------


@pytest.mark.parametrize(
    "refusal, srtp",
    [
        ("srtp is disabled for this call (SIP_SRTP=disabled)", None),
        ("srtp cannot be turned off: SIP_SRTP=required", False),
    ],
)
def test_an_srtp_request_the_engine_rules_out_goes_with_the_engines_setting(gateway, refusal, srtp):
    gateway.engine_refuses = refusal
    assert _call_out(gateway, srtp=srtp) == "leg-1"
    asked = [body.get("srtp", "not sent") for body in legs(gateway)]
    assert asked == [srtp is not False, "not sent"]


def test_a_call_with_the_engines_own_setting_is_not_placed_again_as_plain(gateway):
    gateway.engine_refuses = "srtp is disabled for this call (SIP_SRTP=disabled)"
    gateway.outcomes = ["not_acceptable"]
    with pytest.raises(RuntimeError, match="not_acceptable"):
        _call_out(gateway)
    assert len(legs(gateway)) == 2 and gateway.placed == 1


def test_another_400_from_the_engine_is_not_tried_again(gateway, monkeypatch):
    async def call_api(method, path, body, *, raise_on_error=True):
        gateway.calls.append((method, path, dict(body)))
        raise RuntimeError('voiceblender POST /v1/legs -> 400 {"error":"bad SIP URI"}')

    monkeypatch.setattr(gateway, "_call_api", call_api)
    with pytest.raises(RuntimeError, match="bad SIP URI"):
        _call_out(gateway)
    assert len(legs(gateway)) == 1
