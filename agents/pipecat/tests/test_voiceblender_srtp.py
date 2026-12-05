"""SRTP on the legs the voiceblender gateway places: it is offered unless the
trunk forbids it, and a far end that refuses it is called once more with
plain RTP."""

from __future__ import annotations

import asyncio

import pytest

from pipecat_aplisay.sip_gateway.base import (
    GatewaySessionParams,
    OutboundCallParams,
    TransferRequest,
)
from pipecat_aplisay.sip_gateway.voiceblender_gateway import (
    VoiceblenderSipGateway,
    _VbGatewaySession,
)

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
    gw.early = False  # a leg's end is reported before the request for it returns
    gw.on_place = None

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
            # A setting of required rules out srtp false, one of disabled srtp true.
            ruled_out = "turned off" not in (gw.engine_refuses or "")
            if gw.engine_refuses and body.get("srtp") is ruled_out:
                raise RuntimeError(
                    f'voiceblender POST /v1/legs -> 400 {{"error":"{gw.engine_refuses}"}}'
                )
            gw.placed += 1
            leg_id = f"leg-{gw.placed}"
            outcome = gw.outcomes.pop(0) if gw.outcomes else ANSWERED
            if gw.on_place:
                gw.on_place(leg_id)
            if gw.early and outcome != ANSWERED:
                await report(leg_id, outcome)
            else:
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


def _parent(gw) -> _VbGatewaySession:
    return _VbGatewaySession(transport=None, session_id="s-a", leg_id="leg-a", _gateway=gw)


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


def test_a_refusal_reported_before_the_request_returns_is_not_lost(gateway):
    gateway.early = True
    gateway.outcomes = ["sip_415"]
    assert _call_out(gateway) == "leg-2"
    assert [body["srtp"] for body in legs(gateway)] == [True, False]
    assert gateway._early_ends == {}


def test_a_call_out_that_ends_before_the_request_returns_fails_at_once(gateway):
    gateway.early = True
    gateway.outcomes = ["busy"]
    with pytest.raises(RuntimeError, match="ended before answer: busy"):
        _call_out(gateway)


def test_the_end_of_a_leg_that_nothing_waits_for_is_not_kept_for_long(gateway, monkeypatch):
    async def two_ends():
        loop = asyncio.get_running_loop()
        monkeypatch.setattr(loop, "time", lambda: 100.0)
        await gateway._on_leg_disconnected({"leg_id": "leg-x", "cdr": {"reason": "busy"}})
        monkeypatch.setattr(loop, "time", lambda: 111.0)
        await gateway._on_leg_disconnected({"leg_id": "leg-y", "cdr": {"reason": "busy"}})

    asyncio.run(two_ends())
    assert list(gateway._early_ends) == ["leg-y"]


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


def test_a_refused_call_is_not_placed_again_when_the_engine_requires_srtp(gateway):
    gateway.engine_refuses = "srtp cannot be turned off: SIP_SRTP=required"
    gateway.outcomes = ["not_acceptable"]
    with pytest.raises(RuntimeError, match="leg-1 ended before answer: not_acceptable"):
        _call_out(gateway)
    assert gateway.placed == 1
    assert [body["srtp"] for body in legs(gateway)] == [True, False]
    assert gateway.pending_attaches == {} and gateway._pending_outbound == {}


def test_another_400_from_the_engine_is_not_tried_again(gateway, monkeypatch):
    async def call_api(method, path, body, *, raise_on_error=True):
        gateway.calls.append((method, path, dict(body)))
        raise RuntimeError('voiceblender POST /v1/legs -> 400 {"error":"bad SIP URI"}')

    monkeypatch.setattr(gateway, "_call_api", call_api)
    with pytest.raises(RuntimeError, match="bad SIP URI"):
        _call_out(gateway)
    assert len(legs(gateway)) == 1


# ---- the leg of a consultative transfer -------------------------------------------


async def _consult(gw, parent_ends: bool = False, **request) -> None:
    await _parent(gw).transfer(
        TransferRequest(destination="+447000", operation="consultative", **request)
    )
    if parent_ends:
        gw.clear_consult_call_id("s-a")
    # The answer is waited for in a task of its own.
    for _ in range(50):
        if not [t for t in asyncio.all_tasks() if t.get_name().startswith("vb-consult-attach")]:
            return
        await asyncio.sleep(0)
    raise AssertionError("the consult leg was never settled")


def test_a_consult_leg_offers_srtp(gateway):
    asyncio.run(_consult(gateway))
    assert [body["srtp"] for body in legs(gateway)] == [True]
    assert gateway.get_consult_call_id("s-a") == "leg-1"


def test_a_consult_leg_on_a_trunk_that_forbids_srtp_is_plain(gateway):
    asyncio.run(_consult(gateway, srtp=False))
    assert [body["srtp"] for body in legs(gateway)] == [False]


def test_a_consult_leg_refused_for_srtp_is_dialled_once_more_as_plain(gateway):
    gateway.outcomes = ["not_acceptable"]
    asyncio.run(_consult(gateway))
    first, second = legs(gateway)
    assert (first["srtp"], second["srtp"]) == (True, False)
    assert {**first, "srtp": False} == second
    # The parent's consult is the second leg, with one agent session for it.
    assert gateway.get_consult_call_id("s-a") == "leg-2"
    assert [p.leg_id for p in gateway.pending_attaches.values()] == ["leg-2"]
    assert len(gateway._consult_payloads) == 1
    attached = [path for method, path, _ in gateway.calls if path.endswith("/agent/pipecat")]
    assert attached == ["/v1/legs/leg-2/agent/pipecat"]


def test_a_consult_leg_that_fails_for_another_reason_is_not_dialled_again(gateway):
    gateway.outcomes = ["busy"]
    asyncio.run(_consult(gateway))
    assert len(legs(gateway)) == 1
    assert gateway.pending_attaches == {} and gateway._consult_payloads == {}


def test_a_consult_leg_is_not_dialled_again_once_the_parent_call_has_ended(gateway):
    gateway.outcomes = ["not_acceptable"]
    asyncio.run(_consult(gateway, parent_ends=True))
    assert len(legs(gateway)) == 1


def test_a_plain_consult_leg_that_is_refused_is_not_dialled_again(gateway):
    gateway.outcomes = ["not_acceptable"]
    asyncio.run(_consult(gateway, srtp=False))
    assert len(legs(gateway)) == 1


def test_a_consult_refusal_reported_before_the_request_returns_is_not_lost(gateway):
    gateway.early = True
    gateway.outcomes = ["not_acceptable"]
    asyncio.run(_consult(gateway))
    assert [body["srtp"] for body in legs(gateway)] == [True, False]
    assert gateway.get_consult_call_id("s-a") == "leg-2"


def test_a_refused_consult_leg_is_not_dialled_again_when_the_engine_requires_srtp(gateway):
    gateway.engine_refuses = "srtp cannot be turned off: SIP_SRTP=required"
    gateway.outcomes = ["not_acceptable"]
    asyncio.run(_consult(gateway))
    assert gateway.placed == 1
    assert gateway.pending_attaches == {} and gateway._consult_payloads == {}


def test_a_consult_leg_dialled_again_is_hung_up_when_the_parent_call_ends_meanwhile(gateway):
    gateway.outcomes = ["not_acceptable"]
    gateway.on_place = lambda leg_id: leg_id == "leg-2" and gateway.clear_consult_call_id("s-a")
    asyncio.run(_consult(gateway))
    assert ("DELETE", "/v1/legs/leg-2", None) in gateway.calls
    assert gateway.get_consult_call_id("s-a") is None
    assert gateway.pending_attaches == {} and gateway._consult_payloads == {}


# ---- the leg of a bridged transfer ---------------------------------------------------


def _bridged_leg(gw, **request) -> dict:
    asyncio.run(
        _parent(gw).transfer(
            TransferRequest(destination="+447001", operation="blind", force_bridged=True, **request)
        )
    )
    return legs(gw)[0]


def test_a_bridged_transfer_leg_on_a_trunk_that_forbids_srtp_is_plain(gateway):
    assert _bridged_leg(gateway, srtp=False)["srtp"] is False


def test_a_bridged_transfer_leg_otherwise_follows_the_engines_setting(gateway):
    assert "srtp" not in _bridged_leg(gateway)


def test_a_bridged_transfer_leg_the_engine_rules_out_goes_with_the_engines_setting(gateway):
    gateway.engine_refuses = "srtp cannot be turned off: SIP_SRTP=required"
    _bridged_leg(gateway, srtp=False)
    assert [body.get("srtp", "not sent") for body in legs(gateway)] == [False, "not sent"]
