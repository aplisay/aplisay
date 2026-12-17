"""The worker sends ``PIPECAT_SIP_*`` credentials on a leg only to the SBC
(``PIPECAT_SIP_OUTBOUND``) or to the registration's B2BUA, which challenges
with the same credentials. The engine answers any challenge on the path with
them, so a destination given as a ``sip:`` URI gets none."""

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
    _sip_socket,
    _VbGatewaySession,
)

AUTH = {"username": "test-user", "password": "test-password"}


@pytest.fixture
def gateway(monkeypatch):
    monkeypatch.setenv("PIPECAT_SIP_OUTBOUND", "sbc.example:5061;transport=tls")
    monkeypatch.setenv("PIPECAT_SIP_USERNAME", AUTH["username"])
    monkeypatch.setenv("PIPECAT_SIP_PASSWORD", AUTH["password"])
    gw = VoiceblenderSipGateway()
    legs: list[dict] = []

    async def fake_call_api(method, path, body, *, raise_on_error=True):
        if method == "POST" and path == "/v1/legs":
            legs.append(dict(body))
            return {"id": f"leg-{len(legs)}"}
        return None

    async def no_answer(leg_id, *, timeout):
        raise RuntimeError("stop after the POST")

    monkeypatch.setattr(gw, "_call_api", fake_call_api)
    monkeypatch.setattr(gw, "_await_connected", no_answer)
    gw.legs = legs
    return gw


def originate(gw, **kw):
    params = OutboundCallParams(caller_id="+442079460811", call_id="c", **kw)
    with pytest.raises(RuntimeError, match="stop after the POST"):
        asyncio.run(gw.originate(params, GatewaySessionParams(session_id="s-1")))
    return gw.legs[-1]


def test_sip_socket():
    assert _sip_socket("sip:+44@SBC.example:5061;transport=TLS") == ("sbc.example", 5061, "tls")
    assert _sip_socket("sips:sbc.example") == ("sbc.example", 5061, "tls")
    assert _sip_socket("sip:x@[2001:db8::1]") == ("[2001:db8::1]", 5060, "udp")
    assert _sip_socket("tel:+44") is None


def test_a_number_goes_to_the_sbc_with_the_credentials(gateway):
    leg = originate(gateway, called_id="+442079460810")
    assert leg["to"] == "sip:+442079460810@sbc.example:5061;transport=tls"
    assert leg["auth"] == AUTH


def test_a_registration_leg_keeps_the_credentials_for_its_b2bua(gateway):
    # The B2BUA's platform flank challenges every INVITE with these.
    leg = originate(
        gateway, called_id="+442079460810",
        registration_endpoint_id="reg-1", b2bua_gateway_ip="10.0.0.9",
    )
    assert leg["to"] == "sip:+442079460810@10.0.0.9:5070;transport=tcp"
    assert leg["auth"] == AUTH


@pytest.mark.parametrize(
    "called",
    [
        "sip:someone@elsewhere.example",
        "sip:+442079460810@elsewhere.example:5061;transport=tls",
        # The SBC's host on another transport is another socket.
        "sip:+442079460810@sbc.example:5061",
    ],
)
def test_a_sip_destination_given_as_it_is_gets_no_credentials(gateway, called):
    leg = originate(gateway, called_id=called)
    assert leg["to"] == called
    assert "auth" not in leg


def test_a_sip_destination_that_is_the_sbc_keeps_them(gateway):
    leg = originate(gateway, called_id="sip:+442079460810@sbc.example:5061;transport=tls")
    assert leg["auth"] == AUTH


def test_a_registration_b2bua_does_not_cover_other_hosts(gateway):
    leg = originate(
        gateway, called_id="sip:someone@elsewhere.example",
        registration_endpoint_id="reg-1", b2bua_gateway_ip="10.0.0.9",
    )
    assert "auth" not in leg


def test_transfers_follow_the_same_rule(gateway, monkeypatch):
    async def answered(leg_id, *, timeout):
        return None

    async def no_attach(leg_id, session_id):
        return None

    monkeypatch.setattr(gateway, "_await_connected", answered)
    monkeypatch.setattr(gateway, "_connect_then_attach", no_attach)
    parent = _VbGatewaySession(transport=None, session_id="s-a", leg_id="leg-a", _gateway=gateway)

    async def run():
        for dest in ("+442079460812", "sip:someone@elsewhere.example"):
            await parent.transfer(TransferRequest(operation="consultative", destination=dest))
            try:
                await parent.transfer(
                    TransferRequest(operation="blind", destination=dest, force_bridged=True)
                )
            except Exception:  # noqa: BLE001 - the bridge after the dial is not under test
                pass

    asyncio.run(run())
    assert [("auth" in leg) for leg in gateway.legs] == [True, True, False, False]


def test_no_password_no_credentials(gateway, monkeypatch):
    gateway.sip_password = None
    assert "auth" not in originate(gateway, called_id="+442079460810")


def _shared_cases():
    import json
    from pathlib import Path

    path = (
        Path(__file__).resolve().parents[1]
        / "sipbridge" / "internal" / "sip" / "testdata" / "credential_targets.json"
    )
    return json.loads(path.read_text())["cases"]


@pytest.mark.parametrize("case", _shared_cases(), ids=lambda c: c["name"])
def test_the_rule_matches_sipbridge(case):
    from pipecat_aplisay.sip_gateway.voiceblender_gateway import _credentials_allowed

    assert _credentials_allowed(case["to"], case["outbound"], case["b2bua"]) is case["want"]
