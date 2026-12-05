"""A bridged transfer on the voiceblender gateway: the target is dialled as a
second leg and the two legs are put in one room."""

from __future__ import annotations

import asyncio

import pytest

from pipecat_aplisay.sip_gateway import voiceblender_gateway
from pipecat_aplisay.sip_gateway.base import TransferRequest
from pipecat_aplisay.sip_gateway.voiceblender_gateway import (
    VoiceblenderSipGateway,
    _VbGatewaySession,
)


@pytest.fixture
def gateway(monkeypatch):
    monkeypatch.setenv("PIPECAT_SIP_OUTBOUND", "sbc.example:5060")
    monkeypatch.delenv("PIPECAT_SIP_PASSWORD", raising=False)
    monkeypatch.setattr(voiceblender_gateway, "_AGENT_REMOVAL_RETRY_SECS", 0)
    gw = VoiceblenderSipGateway()
    gw.calls = []
    gw.refuses = lambda method, path, body: False
    gw.refusal = "400 refused"
    gw.during = None  # awaited while a request is in flight

    async def call_api(method, path, body, *, raise_on_error=True):
        gw.calls.append((method, path, body))
        if gw.during is not None:
            await gw.during(method, path, body)
        if gw.refuses(method, path, body):
            if raise_on_error:
                raise RuntimeError(f"voiceblender {method} {path} -> {gw.refusal}")
            return None
        if (method, path) == ("POST", "/v1/legs"):
            return {"id": "leg-target"}
        return None

    monkeypatch.setattr(gw, "_call_api", call_api)
    return gw


def _caller(gw) -> _VbGatewaySession:
    return _VbGatewaySession(
        transport=None, session_id="s-caller", leg_id="leg-caller", _gateway=gw
    )


def _bridged(**fields) -> TransferRequest:
    return TransferRequest(
        destination="+447001", operation="blind", force_bridged=True, **fields
    )


async def _dialled(gw, session, req) -> asyncio.Task:
    """Start the transfer and return once it waits for the target's answer."""
    moving = asyncio.create_task(session.transfer(req))
    for _ in range(50):
        if "leg-target" in gw._pending_connected:
            return moving
        await asyncio.sleep(0)
    raise AssertionError("the transfer did not wait for the answer")


async def _answer(gw) -> None:
    await gw._on_leg_connected({"type": "leg.connected", "leg_id": "leg-target"})


def test_the_room_is_joined_only_after_the_target_answers(gateway):
    caller = _caller(gateway)

    async def run():
        moving = await _dialled(gateway, caller, _bridged())
        before = [(method, path) for method, path, _ in gateway.calls]
        await _answer(gateway)
        await moving
        return before

    assert asyncio.run(run()) == [("POST", "/v1/legs")]
    room = caller.bridge_room_id
    assert gateway.calls[1:4] == [
        ("POST", "/v1/rooms", {"id": room, "app_id": gateway.app_id}),
        ("POST", f"/v1/rooms/{room}/legs", {"leg_id": "leg-target"}),
        ("POST", f"/v1/rooms/{room}/legs", {"leg_id": "leg-caller"}),
    ]
    assert caller.bridged
    assert caller.bridge_peer_leg_id == "leg-target"


def test_a_target_that_does_not_answer_fails_the_transfer(gateway):
    caller = _caller(gateway)

    async def run():
        moving = await _dialled(gateway, caller, _bridged())
        await gateway._on_leg_disconnected(
            {"type": "leg.disconnected", "leg_id": "leg-target", "cdr": {"reason": "busy"}}
        )
        await moving

    with pytest.raises(RuntimeError, match="busy"):
        asyncio.run(run())
    assert gateway.calls[1:] == [("DELETE", "/v1/legs/leg-target", None)]
    assert not caller.bridged
    assert caller.bridge_room_id is None


def _room(gw) -> str:
    return gw.calls[1][2]["id"]


def _answered_transfer(gw, session) -> None:
    async def run():
        moving = await _dialled(gw, session, _bridged())
        await _answer(gw)
        await moving

    asyncio.run(run())


def test_the_room_and_the_target_go_when_the_caller_cannot_join_the_room(gateway):
    caller = _caller(gateway)
    gateway.refuses = lambda method, path, body: body == {"leg_id": "leg-caller"}

    with pytest.raises(RuntimeError, match="400"):
        _answered_transfer(gateway, caller)
    room = _room(gateway)
    # Both legs are out of the room before it is deleted.
    assert gateway.calls[4:] == [
        ("DELETE", f"/v1/rooms/{room}/legs/leg-target", None),
        ("DELETE", f"/v1/rooms/{room}/legs/leg-caller", None),
        ("DELETE", f"/v1/rooms/{room}", None),
        ("DELETE", "/v1/legs/leg-target", None),
    ]
    assert not caller.bridged
    assert gateway._bridge_rooms == {} and gateway._bridging == {}


def test_the_room_is_kept_when_a_leg_cannot_be_taken_out_of_it(gateway):
    # Deleting a room hangs up the legs that are in it.
    caller = _caller(gateway)
    gateway.refuses = lambda method, path, body: (
        body == {"leg_id": "leg-caller"}
        or (method == "DELETE" and path.endswith("/legs/leg-caller"))
    )

    with pytest.raises(RuntimeError, match="400"):
        _answered_transfer(gateway, caller)
    assert ("DELETE", f"/v1/rooms/{_room(gateway)}", None) not in gateway.calls
    assert gateway.calls[-1] == ("DELETE", "/v1/legs/leg-target", None)


def _ends_while_the_caller_joins(gw, leg_id: str) -> None:
    async def during(method, path, body):
        if method == "POST" and body == {"leg_id": "leg-caller"}:
            gw.during = None
            await gw._on_leg_disconnected({"type": "leg.disconnected", "leg_id": leg_id})

    gw.during = during


def test_a_target_that_ends_while_the_legs_join_leaves_the_caller_with_the_agent(gateway):
    caller = _caller(gateway)
    _ends_while_the_caller_joins(gateway, "leg-target")

    with pytest.raises(RuntimeError, match="a leg ended"):
        _answered_transfer(gateway, caller)
    room = _room(gateway)
    assert gateway.calls[4:] == [
        ("DELETE", f"/v1/rooms/{room}/legs/leg-caller", None),
        ("DELETE", f"/v1/rooms/{room}", None),
        ("DELETE", "/v1/legs/leg-target", None),
    ]
    assert not caller.bridged
    assert gateway._bridge_rooms == {} and gateway._bridging == {}


def test_a_caller_who_ends_while_the_legs_join_does_not_leave_the_target_in_the_room(gateway):
    caller = _caller(gateway)
    _ends_while_the_caller_joins(gateway, "leg-caller")

    with pytest.raises(RuntimeError, match="a leg ended"):
        _answered_transfer(gateway, caller)
    room = _room(gateway)
    assert gateway.calls[4:] == [
        ("DELETE", f"/v1/rooms/{room}/legs/leg-target", None),
        ("DELETE", f"/v1/rooms/{room}", None),
        ("DELETE", "/v1/legs/leg-target", None),
    ]
    assert gateway._bridge_rooms == {} and gateway._bridging == {}


def test_a_transfer_cancelled_while_the_legs_join_removes_the_room(gateway):
    caller = _caller(gateway)

    async def run():
        moving = await _dialled(gateway, caller, _bridged())

        async def during(method, path, body):
            if body == {"leg_id": "leg-caller"}:
                gateway.during = None
                moving.cancel()
                await asyncio.sleep(0)

        gateway.during = during
        await _answer(gateway)
        await moving

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(run())
    room = _room(gateway)
    assert gateway.calls[4:] == [
        ("DELETE", f"/v1/rooms/{room}/legs/leg-target", None),
        ("DELETE", f"/v1/rooms/{room}/legs/leg-caller", None),
        ("DELETE", f"/v1/rooms/{room}", None),
        ("DELETE", "/v1/legs/leg-target", None),
    ]
    assert not caller.bridged


def test_the_target_is_dropped_when_the_transfer_is_cancelled(gateway):
    caller = _caller(gateway)

    async def run():
        moving = await _dialled(gateway, caller, _bridged())
        moving.cancel()
        await moving

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(run())
    assert gateway.calls[1:] == [("DELETE", "/v1/legs/leg-target", None)]
    assert not caller.bridged


def _transfer_to_an_answering_target(gw, session, req) -> None:
    async def run():
        moving = await _dialled(gw, session, req)
        await _answer(gw)
        await moving
        if session._agent_removal is not None:
            await session._agent_removal

    asyncio.run(run())


def test_the_agent_is_taken_off_the_caller_leg_once_it_is_bridged(gateway):
    caller = _caller(gateway)
    _transfer_to_an_answering_target(gateway, caller, _bridged())
    assert gateway.calls[4:] == [("DELETE", "/v1/legs/leg-caller/agent", None)]


def test_the_transfer_returns_before_the_agent_is_taken_off(gateway):
    # The engine closes the agent's socket on that request, which ends the
    # session that is still waiting for the transfer.
    caller = _caller(gateway)

    async def transfer():
        await caller.transfer(_bridged())
        return len(gateway.calls)

    async def run():
        moving = asyncio.create_task(transfer())
        while "leg-target" not in gateway._pending_connected:
            await asyncio.sleep(0)
        await _answer(gateway)
        sent = await moving
        await caller._agent_removal
        return sent

    assert asyncio.run(run()) == 4
    assert gateway.calls[4:] == [("DELETE", "/v1/legs/leg-caller/agent", None)]


def test_a_refused_agent_removal_is_sent_once_more(gateway):
    caller = _caller(gateway)
    refused = []

    def refuses(method, path, body):
        if path.endswith("/agent") and not refused:
            refused.append(path)
            return True
        return False

    gateway.refuses = refuses
    _transfer_to_an_answering_target(gateway, caller, _bridged())
    assert gateway.calls[4:] == [("DELETE", "/v1/legs/leg-caller/agent", None)] * 2


def test_an_agent_removal_is_not_repeated_when_no_agent_is_attached(gateway):
    caller = _caller(gateway)
    gateway.refuses = lambda method, path, body: path.endswith("/agent")
    gateway.refusal = "404 no agent attached to this leg"
    _transfer_to_an_answering_target(gateway, caller, _bridged())
    assert gateway.calls[4:] == [("DELETE", "/v1/legs/leg-caller/agent", None)]


def test_an_agent_removal_is_not_repeated_once_the_bridge_has_ended(gateway):
    caller = _caller(gateway)

    def refuses(method, path, body):
        if path.endswith("/agent"):
            gateway._bridge_rooms.clear()
            return True
        return False

    gateway.refuses = refuses
    _transfer_to_an_answering_target(gateway, caller, _bridged())
    assert gateway.calls[4:] == [("DELETE", "/v1/legs/leg-caller/agent", None)]


@pytest.mark.parametrize("watch", [{"monitor_dtmf": True}, {"tap_audio": True}])
def test_a_monitored_bridge_leaves_the_agent_for_its_session_to_end(gateway, watch):
    caller = _caller(gateway)
    _transfer_to_an_answering_target(gateway, caller, _bridged(**watch))
    assert caller.bridged
    assert len(gateway.calls) == 4


def _leg_ends(gw, leg_id: str) -> None:
    asyncio.run(gw._on_leg_disconnected({"type": "leg.disconnected", "leg_id": leg_id}))


@pytest.mark.parametrize(
    "first, second", [("leg-target", "leg-caller"), ("leg-caller", "leg-target")]
)
def test_the_room_is_deleted_when_either_bridged_leg_ends(gateway, first, second):
    caller = _caller(gateway)
    _transfer_to_an_answering_target(gateway, caller, _bridged())
    room = caller.bridge_room_id
    before = len(gateway.calls)

    _leg_ends(gateway, first)
    assert gateway.calls[before:] == [("DELETE", f"/v1/rooms/{room}", None)]
    assert gateway._bridge_rooms == {}

    # The room's end hangs the other leg up. That leg's end asks for nothing more.
    _leg_ends(gateway, second)
    assert len(gateway.calls) == before + 1


def test_a_leg_that_is_not_bridged_ends_with_no_room_request(gateway):
    _leg_ends(gateway, "leg-caller")
    assert gateway.calls == []


def test_a_hand_back_to_an_agent_does_not_end_the_callers_leg(gateway):
    caller = _caller(gateway)
    _transfer_to_an_answering_target(gateway, caller, _bridged(monitor_dtmf=True))
    room = caller.bridge_room_id

    asyncio.run(caller.takeover_to_agent(agent_ws_session_id="s-next"))
    assert gateway._bridge_rooms == {}
    sent = [(method, path) for method, path, _ in gateway.calls]
    # The room goes only once the caller's leg is out of it.
    out = sent.index(("DELETE", f"/v1/rooms/{room}/legs/leg-caller"))
    assert sent.index(("DELETE", f"/v1/rooms/{room}")) > out
    _leg_ends(gateway, "leg-target")
    assert len(gateway.calls) == len(sent)


def test_a_hand_back_keeps_the_room_when_the_caller_cannot_be_taken_out(gateway):
    caller = _caller(gateway)
    _transfer_to_an_answering_target(gateway, caller, _bridged(monitor_dtmf=True))
    room = caller.bridge_room_id
    gateway.refuses = lambda method, path, body: (
        method == "DELETE" and path.endswith("/legs/leg-caller")
    )

    asyncio.run(caller.takeover_to_agent(agent_ws_session_id="s-next"))
    assert ("DELETE", f"/v1/rooms/{room}", None) not in gateway.calls


@pytest.mark.parametrize("first", ["leg-caller", "leg-consult"])
def test_a_consult_bridge_ends_when_either_of_its_legs_ends(gateway, first):
    caller = _caller(gateway)
    consult = _VbGatewaySession(
        transport=None, session_id="s-consult", leg_id="leg-consult", _gateway=gateway
    )
    asyncio.run(caller.bridge_with(consult))
    room = caller.bridge_room_id
    sent = len(gateway.calls)

    _leg_ends(gateway, first)
    assert gateway.calls[sent:] == [("DELETE", f"/v1/rooms/{room}", None)]
    assert gateway._bridge_rooms == {}


def _target_leg_request(gw, req) -> dict:
    _transfer_to_an_answering_target(gw, _caller(gw), req)
    method, path, body = gw.calls[0]
    assert (method, path) == ("POST", "/v1/legs")
    return body


def test_the_target_leg_carries_the_trunk_and_the_callers_number(gateway):
    body = _target_leg_request(
        gateway, _bridged(aplisay_id="tk-1", origin_caller_id="+447700900123")
    )
    assert body["to"] == "sip:+447001@sbc.example:5060"
    assert body["from"] == "447700900123"
    assert body["headers"] == {
        "X-Aplisay-Trunk": "tk-1",
        "X-Aplisay-Origin-Caller-Id": "+447700900123",
    }


def test_a_caller_id_given_for_the_transfer_is_the_from_of_the_target_leg(gateway):
    body = _target_leg_request(
        gateway, _bridged(caller_id_override="8092", origin_caller_id="+447700900123")
    )
    assert body["from"] == "8092"


def test_the_target_leg_of_a_registration_call_goes_to_its_gateway(gateway):
    body = _target_leg_request(
        gateway,
        _bridged(
            registration_endpoint_id="reg-1",
            b2bua_gateway_ip="10.0.0.5",
            b2bua_gateway_transport="udp",
        ),
    )
    assert body["to"] == "sip:+447001@10.0.0.5:5070;transport=udp"
    assert body["headers"] == {
        "X-Aplisay-PhoneRegistration": "reg-1",
        "X-Lk-RealIp": "10.0.0.5",
        "X-Lk-Transport": "udp",
    }
