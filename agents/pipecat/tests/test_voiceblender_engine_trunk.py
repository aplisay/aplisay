"""``VOICEBLENDER_ENGINE_TRUNK``: the engine holds the outbound SIP
credentials as a trunk, and a leg to the SBC names the trunk in place of
sending them. Against a fake engine API only."""

from __future__ import annotations

import asyncio

import pytest

from pipecat_aplisay.sip_gateway.base import (
    GatewaySessionParams,
    OutboundCallParams,
    TransferRequest,
)
from pipecat_aplisay.sip_gateway.engine_trunk import HeldTrunkSpec, sip_socket
from pipecat_aplisay.sip_gateway.voiceblender_gateway import (
    VoiceblenderSipGateway,
    _VbGatewaySession,
)

PASSWORD = "test-password-one"


class FakeEngine:
    """Keeps trunks as the engine does: in memory, by an id it picks."""

    def __init__(self) -> None:
        self.trunks: list[dict] = []
        self.legs: list[dict] = []
        self.calls: list[tuple[str, str]] = []
        self.fail_make = False
        self.next = 0

    async def call_api(self, method, path, body, *, raise_on_error=True):
        self.calls.append((method, path))
        if (method, path) == ("GET", "/v1/sip/trunks"):
            return {"trunks": [dict(t) for t in self.trunks]}
        if (method, path) == ("POST", "/v1/sip/trunks"):
            if self.fail_make:
                raise RuntimeError("voiceblender POST /v1/sip/trunks -> 500 no")
            self.next += 1
            spec = body["ip_ip"]
            view = {
                "id": f"trunk-{self.next}",
                "type": "ip_ip",
                "created_at": f"2026-12-17T10:00:0{self.next}Z",
                "ip_ip": {"peer_uri": spec["peer_uri"], "username": spec["username"]},
                "_body": body,
            }
            self.trunks.append(view)
            return {"id": view["id"], "type": "ip_ip", "status": "active"}
        if (method, path) == ("POST", "/v1/legs"):
            self.legs.append(dict(body))
            tid = body.get("trunk_id")
            if tid and not any(t["id"] == tid for t in self.trunks):
                raise RuntimeError(
                    'voiceblender POST /v1/legs -> 404 {"error":"trunk not found"}'
                )
            return {"id": f"leg-{len(self.legs)}"}
        return None


@pytest.fixture
def engine():
    return FakeEngine()


def make_gateway(monkeypatch, engine, *, on=True, outbound="sbc.example:5061;transport=tls"):
    monkeypatch.setenv("PIPECAT_SIP_OUTBOUND", outbound)
    monkeypatch.setenv("PIPECAT_SIP_USERNAME", "test-user")
    monkeypatch.setenv("PIPECAT_SIP_PASSWORD", PASSWORD)
    if on:
        monkeypatch.setenv("VOICEBLENDER_ENGINE_TRUNK", "1")
    else:
        monkeypatch.delenv("VOICEBLENDER_ENGINE_TRUNK", raising=False)
    gw = VoiceblenderSipGateway()
    monkeypatch.setattr(gw, "_call_api", engine.call_api)

    async def no_answer(leg_id, *, timeout):
        raise RuntimeError("stop after the POST")

    monkeypatch.setattr(gw, "_await_connected", no_answer)
    return gw


def originate(gw, called="+442079460810"):
    params = OutboundCallParams(caller_id="+442079460811", called_id=called, call_id="call-1")
    with pytest.raises(RuntimeError, match="stop after the POST"):
        asyncio.run(gw.originate(params, GatewaySessionParams(session_id="s-1")))


def test_sip_socket():
    assert sip_socket("sip:+44@sbc.example:5061;transport=TLS") == ("sbc.example", 5061, "tls")
    assert sip_socket("sips:sbc.example") == ("sbc.example", 5061, "tls")
    assert sip_socket("sip:SBC.example") == ("sbc.example", 5060, "udp")
    assert sip_socket("sip:1@[2001:db8::1]:5070;transport=tcp") == ("[2001:db8::1]", 5070, "tcp")
    assert sip_socket("tel:+44") is None
    assert sip_socket("sip:") is None


def test_covers_only_the_peer():
    spec = HeldTrunkSpec("pipecat", "sip:sbc.example:5061;transport=tls", "u", "p")
    assert spec.covers("sip:+442079460810@sbc.example:5061;transport=tls")
    assert not spec.covers("sip:+442079460810@sbc.example:5061")
    assert not spec.covers("sip:+442079460810@b2bua.example:5070;transport=tcp")
    assert not spec.covers("sip:anyone@elsewhere.example:5061;transport=tls")


def test_marker_follows_every_setting_and_hides_the_password():
    base = HeldTrunkSpec("pipecat", "sip:sbc.example", "u", PASSWORD)
    assert PASSWORD not in base.marker()
    for other in (
        HeldTrunkSpec("pipecat", "sip:sbc.example", "u", "test-password-two"),
        HeldTrunkSpec("pipecat", "sip:sbc.example", "v", PASSWORD),
        HeldTrunkSpec("pipecat", "sip:sbc2.example", "u", PASSWORD),
        HeldTrunkSpec("callctl", "sip:sbc.example", "u", PASSWORD),
    ):
        assert other.marker() != base.marker()


def test_originate_names_the_trunk_and_sends_no_credentials(monkeypatch, engine):
    gw = make_gateway(monkeypatch, engine)
    originate(gw)
    originate(gw)
    assert len(engine.trunks) == 1
    made = engine.trunks[0]["_body"]
    assert "app_id" not in made
    spec = made["ip_ip"]
    assert spec["username"] == "test-user" and spec["password"] == PASSWORD
    assert "aor" not in spec and "inbound_sources" not in spec
    assert spec["peer_uri"].startswith(
        "sip:sbc.example:5061;transport=tls;x-aplisay-held=pipecat."
    )
    for leg in engine.legs:
        assert leg["trunk_id"] == "trunk-1"
        assert "auth" not in leg
        assert leg["to"] == "sip:+442079460810@sbc.example:5061;transport=tls"
        assert leg["from"] == "442079460811"
        assert leg["srtp"] is True


def test_a_trunk_left_on_the_engine_is_used(monkeypatch, engine):
    gw = make_gateway(monkeypatch, engine)
    uri = gw.held_trunk.spec.peer_uri()
    engine.trunks = [
        {"id": "newer", "type": "ip_ip", "created_at": "2026-12-17T09:00:02Z", "ip_ip": {"peer_uri": uri}},
        {"id": "older", "type": "ip_ip", "created_at": "2026-12-17T09:00:01Z", "ip_ip": {"peer_uri": uri}},
        {"id": "app", "type": "ip_ip", "app_id": "x", "created_at": "2026-12-17T08:00:00Z", "ip_ip": {"peer_uri": uri}},
        {"id": "callctl", "type": "ip_ip", "created_at": "2026-12-17T07:00:00Z",
         "ip_ip": {"peer_uri": "sip:sbc.example:5061;transport=tls;x-aplisay-held=callctl.0011223344556677"}},
    ]
    originate(gw)
    assert ("POST", "/v1/sip/trunks") not in engine.calls
    assert engine.legs[0]["trunk_id"] == "older"


def test_a_trunk_the_engine_lost_is_made_again(monkeypatch, engine):
    gw = make_gateway(monkeypatch, engine)
    originate(gw)
    engine.trunks = []  # the engine restarted
    originate(gw)
    assert [leg.get("trunk_id") for leg in engine.legs] == ["trunk-1", "trunk-1", "trunk-2"]
    assert all("auth" not in leg for leg in engine.legs)


def test_the_leg_carries_the_credentials_when_the_trunk_cannot_be_made(monkeypatch, engine):
    engine.fail_make = True
    gw = make_gateway(monkeypatch, engine)
    originate(gw)
    leg = engine.legs[-1]
    assert "trunk_id" not in leg
    assert leg["auth"] == {"username": "test-user", "password": PASSWORD}


def test_other_refusals_are_not_tried_again(monkeypatch, engine):
    gw = make_gateway(monkeypatch, engine)
    calls = {"n": 0}

    async def refuse(method, path, body, *, raise_on_error=True):
        if (method, path) == ("POST", "/v1/legs"):
            calls["n"] += 1
            raise RuntimeError("voiceblender POST /v1/legs -> 400 invalid SIP URI")
        return await engine.call_api(method, path, body)

    monkeypatch.setattr(gw, "_call_api", refuse)
    params = OutboundCallParams(caller_id="+44", called_id="+442079460810", call_id="c")
    with pytest.raises(RuntimeError, match="400"):
        asyncio.run(gw.originate(params, GatewaySessionParams(session_id="s-1")))
    assert calls["n"] == 1


@pytest.mark.parametrize(
    "called",
    [
        "sip:+442079460810@elsewhere.example:5061;transport=tls",  # passed through as given
        "sip:+442079460810@sbc.example:5060",  # the SBC host, another socket
    ],
)
def test_other_targets_get_neither_the_trunk_nor_the_credentials(monkeypatch, engine, called):
    # Credentials go only to the SBC or the registration's B2BUA.
    gw = make_gateway(monkeypatch, engine)
    originate(gw, called=called)
    assert engine.trunks == []
    assert "trunk_id" not in engine.legs[0]
    assert "auth" not in engine.legs[0]


def test_a_registration_leg_carries_the_credentials_as_before(monkeypatch, engine):
    gw = make_gateway(monkeypatch, engine)
    params = OutboundCallParams(
        caller_id="+44", called_id="+442079460810", call_id="c",
        registration_endpoint_id="reg-1", b2bua_gateway_ip="10.0.0.9",
    )
    with pytest.raises(RuntimeError, match="stop after the POST"):
        asyncio.run(gw.originate(params, GatewaySessionParams(session_id="s-1")))
    assert engine.legs[0]["to"] == "sip:+442079460810@10.0.0.9:5070;transport=tcp"
    assert "trunk_id" not in engine.legs[0] and "auth" in engine.legs[0]


def test_setting_off_changes_nothing(monkeypatch, engine):
    gw = make_gateway(monkeypatch, engine, on=False)
    assert gw.held_trunk is None
    originate(gw)
    assert engine.trunks == [] and ("GET", "/v1/sip/trunks") not in engine.calls
    assert engine.legs[0]["auth"] == {"username": "test-user", "password": PASSWORD}
    assert "trunk_id" not in engine.legs[0]


def test_setting_on_needs_the_credentials(monkeypatch):
    monkeypatch.setenv("VOICEBLENDER_ENGINE_TRUNK", "1")
    monkeypatch.setenv("PIPECAT_SIP_OUTBOUND", "sbc.example")
    monkeypatch.delenv("PIPECAT_SIP_PASSWORD", raising=False)
    with pytest.raises(RuntimeError, match="VOICEBLENDER_ENGINE_TRUNK"):
        VoiceblenderSipGateway()


def test_consult_and_bridge_legs_use_the_trunk(monkeypatch, engine):
    gw = make_gateway(monkeypatch, engine)

    async def answered(leg_id, *, timeout):
        return None

    async def no_attach(leg_id, session_id):
        return None

    monkeypatch.setattr(gw, "_await_connected", answered)
    monkeypatch.setattr(gw, "_connect_then_attach", no_attach)
    parent = _VbGatewaySession(transport=None, session_id="s-a", leg_id="leg-a", _gateway=gw)

    async def run():
        await parent.transfer(TransferRequest(operation="consultative", destination="+442079460812"))
        try:
            await parent.transfer(
                TransferRequest(operation="blind", destination="+442079460813", force_bridged=True)
            )
        except Exception:  # noqa: BLE001 - the bridge step after the dial is not under test
            pass

    asyncio.run(run())
    assert len(engine.legs) == 2
    for leg in engine.legs:
        assert leg["trunk_id"] == "trunk-1" and "auth" not in leg


def test_warm_makes_the_trunk_before_the_first_leg(monkeypatch, engine):
    gw = make_gateway(monkeypatch, engine)
    asyncio.run(gw.held_trunk.warm())
    assert len(engine.trunks) == 1
    originate(gw)
    assert engine.calls.count(("POST", "/v1/sip/trunks")) == 1
