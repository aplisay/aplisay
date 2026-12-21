"""Calls that call control keeps while this worker's agent talks on them.

Pinned here:

  - ``POST /dispatch`` with ``kind: "prepare"`` makes a session ready and
    sends the engine nothing; a repeat of one ``prepareId`` gets the first
    answer; the refusals;
  - the session built for such a call is the kept one, whose actions are
    requests to call control;
  - those requests: a seq one more than the last, sent again with the same
    seq after a 503, the next address tried when one does not lead, and a
    refusal raised.
"""

from __future__ import annotations

import asyncio
import types

import httpx
import pytest

from pipecat_aplisay import api_client, http_client, worker
from pipecat_aplisay.sip_gateway import kept_session
from pipecat_aplisay.sip_gateway.base import GatewaySessionParams, InboundCallContext, TransferRequest
from pipecat_aplisay.sip_gateway.kept_session import (
    CallctlActionError,
    CallctlActions,
    KeptCall,
    KeptGatewaySession,
)
from pipecat_aplisay.sip_gateway.voiceblender_gateway import INBOUND_DISPATCH, VoiceblenderSipGateway

TOKEN = "test-dispatch-token"
AUTH = {"authorization": f"Bearer {TOKEN}"}
INSTANCE = {"id": "inst-1", "metadata": {}, "Agent": {"id": "agent-1", "organisationId": "org-1", "userId": "u", "modelName": "m"}}
RINGING = {"from": "+441234", "to": "+445678", "sip_headers": {"X-Aplisay-Trunk": "tk-1"}}


def _prepare(**over):
    body = {
        "kind": "prepare", "prepareId": "pr-1", "purpose": "answer", "callId": "cc-1",
        "organisationId": "org-1", "instanceId": "inst-1", "agentId": "agent-1",
        "legId": "leg-1", "ringing": RINGING, "callStartedAt": "2026-12-20T10:00:00Z", "attachWithinMs": 10000,
    }
    body.update(over)
    return body


class _Rig:
    def __init__(self, monkeypatch, *, callctl=True, mode=INBOUND_DISPATCH):
        monkeypatch.setenv("PIPECAT_DISPATCH_TOKEN", TOKEN)
        monkeypatch.setenv("VOICEBLENDER_INBOUND", mode)
        if callctl:
            monkeypatch.setenv("PIPECAT_CALLCTL_URL", "http://callctl.test:8090")
            monkeypatch.setenv("PIPECAT_CALLCTL_TOKEN", "worker-token")
        else:
            monkeypatch.delenv("PIPECAT_CALLCTL_URL", raising=False)
        self.gateway = VoiceblenderSipGateway()
        self.engine: list = []
        self.instance = INSTANCE
        self.lookups = 0

        async def call_api(method, path, body, *, raise_on_error=True):
            self.engine.append((method, path))

        async def read_leg(leg_id):
            self.engine.append(("GET", leg_id))

        async def get_instance(instance_id):
            self.lookups += 1
            if isinstance(self.instance, Exception):
                raise self.instance
            return self.instance

        monkeypatch.setattr(self.gateway, "_call_api", call_api)
        monkeypatch.setattr(self.gateway, "read_leg", read_leg)
        monkeypatch.setattr(api_client, "get_instance_by_id", get_instance)
        state = worker.app.state
        monkeypatch.setattr(state, "sip_gateway", self.gateway, raising=False)
        monkeypatch.setattr(state, "live_calls", {}, raising=False)
        monkeypatch.setattr(state, "tasks", set(), raising=False)
        monkeypatch.setattr(state, "draining", False, raising=False)

    def post(self, body):
        async def run():
            transport = httpx.ASGITransport(app=worker.app, client=("127.0.0.1", 5555))
            async with httpx.AsyncClient(transport=transport, base_url="http://worker") as http:
                return await http.post("/dispatch", json=body, headers=AUTH)

        return asyncio.run(run())


def test_a_prepare_makes_a_session_ready_and_sends_the_engine_nothing(monkeypatch):
    rig = _Rig(monkeypatch)
    response = rig.post(_prepare())
    assert response.status_code == 200
    body = response.json()
    assert body["accepted"] is True
    session_id = body["sessionId"]
    assert body["socketUrl"] == f"{rig.gateway.worker_ws_base}/voiceblender/agent/{session_id}"
    assert len(body["actionKey"]) >= 32
    assert rig.engine == []

    pending = rig.gateway.pending_attaches[session_id]
    assert pending.leg_id == "leg-1" and pending.agent is INSTANCE["Agent"]
    assert pending.kept is not None
    assert (pending.kept.call_id, pending.kept.session_id, pending.kept.action_key) == ("cc-1", session_id, body["actionKey"])
    ctx = pending.inbound_ctx
    assert ctx.raw["kept"] is pending.kept
    assert (ctx.caller_id, ctx.called_id, ctx.call_control_id) == ("+441234", "+445678", "cc-1")

    # The same prepareId: the same answer, and no second session.
    again = rig.post(_prepare())
    assert again.json() == body
    assert len(rig.gateway.pending_attaches) == 1
    assert rig.lookups == 1


@pytest.mark.parametrize(
    "setup, status, reason",
    [
        (lambda rig: setattr(rig, "instance", api_client.ApiRequestError(404, {}, "gone")), 404, "instance_not_found"),
        (lambda rig: setattr(rig, "instance", api_client.ApiRequestError(500, {}, "down")), 503, "instance_lookup_failed"),
        (lambda rig: setattr(rig, "instance", {"id": "inst-1"}), 404, "agent_not_found"),
        (lambda rig: setattr(worker.app.state, "draining", True), 503, "stopping"),
    ],
)
def test_the_refusals(monkeypatch, setup, status, reason):
    rig = _Rig(monkeypatch)
    setup(rig)
    response = rig.post(_prepare())
    assert (response.status_code, response.json()) == (status, {"accepted": False, "reason": reason})
    assert rig.gateway.pending_attaches == {}
    assert rig.engine == []


def test_an_agent_of_another_organisation_is_refused(monkeypatch):
    rig = _Rig(monkeypatch)
    response = rig.post(_prepare(organisationId="org-2"))
    assert response.json() == {"accepted": False, "reason": "instance_not_in_organisation"}


def test_without_call_control_set_a_prepare_is_refused(monkeypatch):
    rig = _Rig(monkeypatch, callctl=False)
    assert rig.post(_prepare()).json() == {"accepted": False, "reason": "callctl_not_configured"}
    assert rig.lookups == 0


def test_a_prepare_needs_its_ids(monkeypatch):
    rig = _Rig(monkeypatch)
    assert rig.post(_prepare(prepareId="")).status_code == 400


def test_the_session_of_a_kept_call_is_the_kept_one(monkeypatch):
    gateway = VoiceblenderSipGateway()
    kept = KeptCall(call_id="cc-1", session_id="vb-1")
    transport = object()
    ctx = InboundCallContext(session_id="vb-1", called_id="+445678", caller_id="+441234", raw={"transport": transport, "leg_id": "leg-1", "kept": kept})
    session = asyncio.run(gateway.setup_inbound(ctx, GatewaySessionParams(session_id="vb-1")))
    assert isinstance(session, KeptGatewaySession)
    assert session.kept is kept and session.leg_id == "leg-1" and session.keeps_call
    assert gateway._leg_to_session["leg-1"] == "vb-1"


# ---- the requests to call control --------------------------------------


class _Callctl:
    """Call control's action route at two addresses. ``answers`` is a list of
    (address, status, body) taken in order; afterwards every request is done."""

    def __init__(self, monkeypatch, answers=()):
        self.answers = list(answers)
        self.seen: list = []

        def handler(request: httpx.Request) -> httpx.Response:
            import json

            body = json.loads(request.content)
            self.seen.append((request.url.host, request.headers.get("authorization"), request.headers.get("host"), body))
            if self.answers:
                host, status, answer = self.answers[0]
                if host in (None, request.url.host):
                    self.answers.pop(0)
                    return httpx.Response(status, json=answer)
            return httpx.Response(200, json={"done": True})

        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

        async def get_client(key="default", *, base_url=""):
            return client

        monkeypatch.setattr(http_client, "get_client", get_client)
        monkeypatch.setattr(kept_session, "_BACKOFF_FIRST_SECS", 0.001)
        self.actions = CallctlActions("http://callctl.test:8090", "worker-token")

        async def addresses():
            return ["http://10.0.0.1:8090", "http://10.0.0.2:8090"]

        monkeypatch.setattr(self.actions, "_addresses", addresses)


def test_each_action_has_the_next_seq_and_the_sessions_key(monkeypatch):
    cc = _Callctl(monkeypatch)
    kept = KeptCall(call_id="cc-1", session_id="vb-1")

    async def run():
        await cc.actions.act(kept, "dtmf", digits="12#")
        await cc.actions.act(kept, "hangup", reason="bye")

    asyncio.run(run())
    first, second = cc.seen[0][3], cc.seen[1][3]
    assert first == {"id": "vb-1-1", "seq": 1, "sessionId": "vb-1", "actionKey": kept.action_key, "callId": "cc-1", "action": "dtmf", "digits": "12#"}
    assert (second["seq"], second["action"], second["reason"]) == (2, "hangup", "bye")
    assert cc.seen[0][1] == "Bearer worker-token"
    assert cc.seen[0][2] == "callctl.test:8090"
    assert kept.seq == 2


def test_a_copy_that_does_not_lead_sends_the_action_to_the_next_address(monkeypatch):
    cc = _Callctl(monkeypatch, [("10.0.0.1", 503, {"code": "not_leading"})])
    kept = KeptCall(call_id="cc-1", session_id="vb-1")
    asyncio.run(cc.actions.act(kept, "dtmf", digits="5"))
    assert [(host, body["seq"]) for host, _, _, body in cc.seen] == [("10.0.0.1", 1), ("10.0.0.2", 1)]


def test_an_action_not_done_in_time_is_sent_again_with_the_same_seq(monkeypatch):
    unavailable = (None, 503, {"code": "unavailable"})
    cc = _Callctl(monkeypatch, [unavailable, unavailable, unavailable])
    kept = KeptCall(call_id="cc-1", session_id="vb-1")
    asyncio.run(cc.actions.act(kept, "dtmf", digits="5"))
    assert {body["seq"] for _, _, _, body in cc.seen} == {1}
    assert len(cc.seen) == 4
    assert kept.seq == 1


def test_a_refusal_is_raised_and_the_seq_is_not_used(monkeypatch):
    cc = _Callctl(monkeypatch, [(None, 409, {"code": "wrong_state", "error": "no"})])
    kept = KeptCall(call_id="cc-1", session_id="vb-1")
    with pytest.raises(CallctlActionError) as raised:
        asyncio.run(cc.actions.act(kept, "dtmf", digits="5"))
    assert (raised.value.status, raised.value.code) == (409, "wrong_state")
    assert kept.seq == 0
    assert len(cc.seen) == 1


def test_call_control_out_of_reach_fails_after_the_retry_time(monkeypatch):
    monkeypatch.setattr(kept_session, "ACTION_RETRY_SECS", 0.05)
    cc = _Callctl(monkeypatch, [(None, 503, {"code": "not_leading"})] * 1000)
    kept = KeptCall(call_id="cc-1", session_id="vb-1")
    with pytest.raises(CallctlActionError) as raised:
        asyncio.run(cc.actions.act(kept, "dtmf", digits="5"))
    assert raised.value.code == "not_leading"


def test_the_kept_session_sends_its_actions(monkeypatch):
    cc = _Callctl(monkeypatch, [(None, 404, {"code": "no_such_call"})])
    kept = KeptCall(call_id="cc-1", session_id="vb-1")
    session = KeptGatewaySession(transport=object(), session_id="vb-1", leg_id="leg-1", kept=kept, actions=cc.actions)

    async def run():
        # A call that is already over: the hangup is not an error.
        await session.shutdown()
        await session.send_dtmf("9")
        await session.transfer(TransferRequest(destination="ext:200", operation="blind"))
        # A consult needs the gateway, to make its session on.
        with pytest.raises(RuntimeError):
            await session.transfer(TransferRequest(destination="ext:200", operation="consultative"))

    asyncio.run(run())
    actions = [(body["action"], body.get("target")) for _, _, _, body in cc.seen]
    assert actions == [("hangup", None), ("dtmf", None), ("transfer", "ext:200")]
    # The refused hangup did not use its seq.
    assert [body["seq"] for _, _, _, body in cc.seen] == [1, 1, 2]


def test_the_agent_row_of_a_kept_call_is_a_child_of_call_controls_row(monkeypatch):
    from pipecat_aplisay.call_session import setup_inbound_call

    captured: dict = {}

    async def create_call(payload):
        captured.clear()
        captured.update(payload)
        return types.SimpleNamespace(id="call-1", metadata=payload.get("metadata"))

    async def start_call(call):
        return None

    class _Gateway:
        name = "voiceblender"

        def __init__(self, keeps):
            self.keeps = keeps

        async def setup_inbound(self, inbound, params):
            return types.SimpleNamespace(transport=None, session_id="s", keeps_call=self.keeps)

    monkeypatch.setattr(api_client, "create_call", create_call)
    monkeypatch.setattr(api_client, "start_call", start_call)
    ctx = InboundCallContext(session_id="s", called_id="t", caller_id="f", call_control_id="cc-1")
    asyncio.run(setup_inbound_call(_Gateway(True), ctx, instance=INSTANCE, agent=INSTANCE["Agent"]))
    assert captured["parentId"] == "cc-1"
    assert captured["metadata"]["aplisay"]["callControlId"] == "cc-1"
    # A call handed over is the agent's own: no parent.
    asyncio.run(setup_inbound_call(_Gateway(False), ctx, instance=INSTANCE, agent=INSTANCE["Agent"]))
    assert "parentId" not in captured


def test_an_agent_row_whose_parent_is_not_written_yet_is_written_on_its_own(monkeypatch):
    from pipecat_aplisay.call_session import setup_inbound_call

    tries: list = []

    async def create_call(payload):
        tries.append(dict(payload))
        if "parentId" in payload:
            raise api_client.ApiRequestError(500, {}, "the parent row is not there")
        return types.SimpleNamespace(id="call-1", metadata=payload.get("metadata"))

    async def start_call(call):
        return None

    class _Gateway:
        name = "voiceblender"

        async def setup_inbound(self, inbound, params):
            return types.SimpleNamespace(transport=None, session_id="s", keeps_call=True)

    monkeypatch.setattr(api_client, "create_call", create_call)
    monkeypatch.setattr(api_client, "start_call", start_call)
    ctx = InboundCallContext(session_id="s", called_id="t", caller_id="f", call_control_id="cc-1")
    asyncio.run(setup_inbound_call(_Gateway(), ctx, instance=INSTANCE, agent=INSTANCE["Agent"]))
    assert [("parentId" in t) for t in tries] == [True, False]
    assert tries[1]["metadata"]["aplisay"]["callControlId"] == "cc-1"


# ---- transfers on a kept call ---------------------------------------------


class _KeptGateway:
    """A kept session that notes the transfers it is asked for."""

    transport = None
    keeps_call = True

    def __init__(self) -> None:
        self.kept = KeptCall(call_id="cc-1", session_id="vb-7")
        self.requests: list = []

    async def transfer(self, req) -> None:
        self.requests.append(req)

    async def shutdown(self) -> None:  # pragma: no cover
        return None


def _kept_call_session():
    from pipecat_aplisay.call_session import CallSession

    call = api_client.CallRecord(
        id="call-1", userId="u", organisationId="org-1", instanceId="inst-1", agentId="agent-1", persisted=False,
    )
    return CallSession(
        session_id="vb-7", agent={**INSTANCE["Agent"], "options": {}}, instance={"streamLog": False},
        sip_gateway=None, gateway_session=_KeptGateway(), call=call,  # type: ignore[arg-type]
    )


def test_a_kept_calls_transfer_asks_nothing_first_and_waits_for_call_control(monkeypatch):
    async def must_not_be_asked(**_kwargs):  # pragma: no cover
        raise AssertionError("a kept call's transfer is judged by call control")

    monkeypatch.setattr(api_client, "authorise_outbound_destination", must_not_be_asked)
    session = _kept_call_session()
    result = asyncio.run(session._on_transfer({"number": "ext:200"}))
    assert result["status"] == "OK"
    (request,) = session.gateway_session.requests
    assert request.destination == "ext:200"
    # Not "talking": only call control knows whether the target answered.
    assert session.transfer_state.state == "dialling"


def test_call_control_events_move_the_transfer_state(monkeypatch):
    rig = _Rig(monkeypatch)
    session = _kept_call_session()
    worker.app.state.live_calls[session.call.id] = session

    def send(events, session_id="vb-7"):
        async def run():
            transport = httpx.ASGITransport(app=worker.app, client=("127.0.0.1", 5555))
            async with httpx.AsyncClient(transport=transport, base_url="http://worker") as http:
                return await http.post("/callctl/v1/events", json={"sessionId": session_id, "events": events}, headers=AUTH)

        return asyncio.run(run())

    assert send([{"id": "e1", "type": "transfer.ringing"}]).status_code == 200
    assert session.transfer_state.state == "dialling"
    send([{"id": "e2", "type": "transfer.failed", "reason": "no_answer"}])
    assert session.transfer_state.state == "failed"
    assert "no_answer" in session.transfer_state.description
    send([{"id": "e3", "type": "transfer.answered"}])
    assert session.transfer_state.state == "talking"
    # A repeat of an event already taken changes nothing.
    send([{"id": "e2", "type": "transfer.failed", "reason": "no_answer"}])
    assert session.transfer_state.state == "talking"
    # A session this worker does not have: taken, so it is not sent again.
    assert send([{"id": "e4", "type": "transfer.failed"}], session_id="vb-gone").status_code == 200
    assert send([{"id": "e5"}], session_id=None).status_code in (400, 422)
    del rig



# ---- consult and hand-back on a kept call --------------------------------


def test_a_kept_consult_makes_its_session_and_completes_or_cancels_through_call_control(monkeypatch):
    cc = _Callctl(monkeypatch, [(None, 202, {"accepted": True, "consultId": "co-1"})])
    gateway = VoiceblenderSipGateway()
    kept = KeptCall(call_id="cc-1", session_id="vb-1")
    session = KeptGatewaySession(
        transport=object(), session_id="vb-1", leg_id="leg-1", kept=kept, actions=cc.actions, gateway=gateway,
        handback={"keys": ["*1"], "gapMs": 1500},
    )

    async def run():
        await session.transfer(TransferRequest(destination="ext:200", operation="consultative", transfer_prompt_template="t"))
        consult_body = cc.seen[0][3]
        assert consult_body["action"] == "consult" and consult_body["target"] == "ext:200"
        assert consult_body["handback"] == {"keys": ["*1"], "gapMs": 1500}
        socket_session = consult_body["socketUrl"].rsplit("/", 1)[1]
        assert consult_body["socketUrl"] == f"{gateway.worker_ws_base}/voiceblender/agent/{socket_session}"
        pending = gateway.pending_attaches[socket_session]
        consult = pending.inbound_ctx.raw["kept_consult"]
        assert consult.consult_id == "co-1" and gateway.consult_payload(socket_session) is not None

        # The consult agent's session, as the socket's set-up builds it.
        ctx = InboundCallContext(session_id=socket_session, called_id="ext:200", caller_id=None,
                                 raw={"transport": object(), "leg_id": "", "kept_consult": consult})
        consult_gw = await gateway.setup_inbound(ctx, GatewaySessionParams(session_id=socket_session))
        assert isinstance(consult_gw, kept_session.KeptConsultGatewaySession)

        # Accepted: complete. The consult session's end then sends nothing.
        await session.bridge_with(consult_gw)
        await consult_gw.shutdown()
        # A second consult, refused by its agent: cancel.
        cc.answers.append((None, 202, {"accepted": True, "consultId": "co-2"}))
        await session.transfer(TransferRequest(destination="ext:201", operation="consultative"))
        second = session.consult
        refused_gw = kept_session.KeptConsultGatewaySession(transport=object(), session_id="c2", leg_id="", consult=second)
        await refused_gw.shutdown()

    asyncio.run(run())
    actions = [(body["action"], body.get("consultId")) for _, _, _, body in cc.seen]
    assert actions == [("consult", None), ("complete", "co-1"), ("consult", None), ("cancel", "co-2")]


@pytest.mark.parametrize(
    "transfer_caller_id, call_caller, record_caller",
    [
        (None, "+441234", "+441234"),
        # Call control's consult action takes no caller number, so an
        # override is not what the consult leg shows.
        ("+449999", "+441234", "+441234"),
        (None, None, "unknown"),
    ],
)
def test_a_kept_consults_call_record_has_the_calls_caller(monkeypatch, transfer_caller_id, call_caller, record_caller):
    from pipecat_aplisay.call_session import CallSession, setup_consult_call

    cc = _Callctl(monkeypatch, [(None, 202, {"accepted": True, "consultId": "co-1"})])
    gateway = VoiceblenderSipGateway()
    kept = KeptCall(call_id="cc-1", session_id="vb-7")
    parent = CallSession(
        session_id="vb-7", agent={**INSTANCE["Agent"], "options": {}}, instance=INSTANCE, sip_gateway=gateway,
        gateway_session=KeptGatewaySession(
            transport=object(), session_id="vb-7", leg_id="leg-1", kept=kept, actions=cc.actions, gateway=gateway,
        ),
        call=api_client.CallRecord(
            id="call-1", userId="u", organisationId="org-1", instanceId="inst-1", agentId="agent-1", persisted=False,
        ),
        origin_caller_id=call_caller,
    )
    posted: dict = {}

    async def create_call(payload):
        posted.update(payload)
        return api_client.CallRecord(
            id="call-2", userId="u", organisationId="org-1", instanceId="inst-1", agentId="agent-1", persisted=False,
        )

    async def start_call(call):
        return None

    monkeypatch.setattr(api_client, "create_call", create_call)
    monkeypatch.setattr(api_client, "start_call", start_call)

    async def run():
        args = {"number": "ext:200", "operation": "consultative"}
        if transfer_caller_id:
            args["callerId"] = transfer_caller_id
        assert (await parent._on_transfer(args))["status"] == "OK"
        socket_session = cc.seen[0][3]["socketUrl"].rsplit("/", 1)[1]
        pending = gateway.pending_attaches[socket_session]
        # The socket's handler adds the transport before the consult agent's set-up.
        pending.inbound_ctx.raw["transport"] = object()
        await setup_consult_call(
            gateway, pending.inbound_ctx, instance=INSTANCE, transfer_agent={**INSTANCE["Agent"], "options": {}},
            parent=parent,
        )

    asyncio.run(run())
    assert posted["callerId"] == record_caller
    assert posted["metadata"]["aplisay"]["callerId"] == record_caller
    assert posted["calledId"] == "ext:200"
    assert posted["parentId"] == "call-1"


def test_a_hand_back_prepare_brings_the_agent_the_key_names(monkeypatch):
    from pipecat_aplisay import bridged_transfer
    from pipecat_aplisay.bridged_transfer import BtaContext, BtaTarget

    rig = _Rig(monkeypatch)
    target = BtaTarget(key="*1", agent_id="agent-2", include_history=True, summary_agent_id=None)
    bta = BtaContext(
        targets={"*1": target}, agent=INSTANCE["Agent"], instance=INSTANCE, parent_call_id="call-1",
        organisation_id="org-1", user_id="u", instance_id="inst-1", caller_id="+441234", called_id="+445678", transcript="",
    )
    rig.gateway.kept_handbacks["vb-1"] = bta
    asked = []

    async def prepare_takeover(ctx, tgt, *, platform, session_id):
        asked.append((ctx, tgt, session_id))
        return bridged_transfer.TakeoverPayload(agent={}, instance={}, call=types.SimpleNamespace(id="call-2", metadata={}), extra={})

    monkeypatch.setattr(bridged_transfer, "prepare_takeover", prepare_takeover)
    response = rig.post(_prepare(purpose="handback", previousSessionId="vb-1", key="*1", prepareId="pr-h"))
    body = response.json()
    assert response.status_code == 200 and body["accepted"] is True
    (ctx, tgt, session_id), = asked
    assert ctx is bta and tgt is target and session_id == body["sessionId"]
    takeover = rig.gateway.takeover_payload(session_id)
    assert takeover.extra["leg_id"] == "leg-1"
    assert takeover.extra["kept"].action_key == body["actionKey"] and takeover.extra["kept"].call_id == "cc-1"

    # A key this worker kept nothing for, or a session it never had.
    assert rig.post(_prepare(purpose="handback", previousSessionId="vb-1", key="#9", prepareId="pr-x")).json() == {
        "accepted": False, "reason": "handback_unknown"}
    assert rig.post(_prepare(purpose="handback", previousSessionId="vb-9", key="*1", prepareId="pr-y")).status_code == 404


def test_the_extension_status_builtin_asks_for_its_own_calls_organisation(monkeypatch):
    asked = []

    async def extension_status(*, call_id, extension):
        asked.append((call_id, extension))
        return {"status": "busy", "kind": "personal", "number": "100", "name": "Rob"}

    monkeypatch.setattr(api_client, "extension_status", extension_status)
    session = _kept_call_session()
    result = asyncio.run(session._on_extension_status({"extension": " 100 "}))
    assert result["status"] == "busy" and asked == [("call-1", "100")]
    assert asyncio.run(session._on_extension_status({"extension": ""})) == {"status": "not_found"}

    async def down(**_kwargs):
        raise RuntimeError("no API")

    monkeypatch.setattr(api_client, "extension_status", down)
    assert asyncio.run(session._on_extension_status({"extension": "100"})) == {"status": "unknown", "reason": "not_reachable"}


def test_a_prepare_carries_call_controls_end_time(monkeypatch):
    from datetime import datetime, timezone

    rig = _Rig(monkeypatch)
    body = rig.post(_prepare(endsAt="2026-12-20T14:00:00.000Z")).json()
    want = datetime(2026, 12, 20, 14, 0, tzinfo=timezone.utc).timestamp()
    assert rig.gateway.pending_attaches[body["sessionId"]].kept.deadline == want
    body = rig.post(_prepare(prepareId="pr-2")).json()
    assert rig.gateway.pending_attaches[body["sessionId"]].kept.deadline is None


def test_an_end_time_that_is_not_a_time_leaves_the_workers_own_limit():
    from pipecat_aplisay.sip_gateway.kept_session import deadline_from

    assert deadline_from("soon") is None
    assert deadline_from("") is None and deadline_from(None) is None


def test_a_kept_session_takes_call_controls_end_time_as_its_deadline():
    from types import SimpleNamespace

    from pipecat_aplisay.call_session import CallSession

    gateway_session = SimpleNamespace(kept=KeptCall(call_id="cc-1", session_id="vb-1", deadline=1234.5), call_deadline=None)
    session = SimpleNamespace(call_deadline=None, parent_session=None, gateway_session=gateway_session)
    CallSession._start_call_clock(session)
    assert session.call_deadline == 1234.5 and gateway_session.call_deadline == 1234.5


def test_the_first_agent_is_silent_for_the_whole_consult(monkeypatch):
    from types import SimpleNamespace

    from pipecat.frames.frames import OutputAudioRawFrame, OutputTransportMessageFrame

    from pipecat_aplisay.serializers import DtmfProtobufFrameSerializer

    serializer = DtmfProtobufFrameSerializer()
    transport = SimpleNamespace(_params=SimpleNamespace(serializer=serializer))
    cc = _Callctl(monkeypatch, [(None, 202, {"accepted": True, "consultId": "co-1"})])
    gateway = VoiceblenderSipGateway()
    session = KeptGatewaySession(
        transport=transport, session_id="vb-1", leg_id="leg-1",
        kept=KeptCall(call_id="cc-1", session_id="vb-1"), actions=cc.actions, gateway=gateway,
    )
    audio = OutputAudioRawFrame(audio=b"\x00\x01" * 160, sample_rate=16000, num_channels=1)

    async def run():
        assert await serializer.serialize(audio)
        await session.transfer(TransferRequest(destination="ext:200", operation="consultative"))
        assert serializer.output_muted
        assert await serializer.serialize(audio) == []
        # Only audio is held back.
        assert await serializer.serialize(OutputTransportMessageFrame(message={"type": "x"})) != []

    asyncio.run(run())

    # The consult's end, as call control says it, lets the agent talk again.
    worker._unmute(SimpleNamespace(gateway_session=session))
    assert not serializer.output_muted


def test_a_failed_or_cancelled_consult_unmutes_the_first_agent(monkeypatch):
    rig = _Rig(monkeypatch)
    session = _kept_call_session()
    muted = []
    session.gateway_session.mute_output = muted.append
    worker.app.state.live_calls[session.call.id] = session

    def send(events):
        async def run():
            transport = httpx.ASGITransport(app=worker.app, client=("127.0.0.1", 5555))
            async with httpx.AsyncClient(transport=transport, base_url="http://worker") as http:
                return await http.post("/callctl/v1/events", json={"sessionId": "vb-7", "events": events}, headers=AUTH)

        return asyncio.run(run())

    send([{"id": "c1", "type": "consult.failed", "reason": "no_answer"}])
    send([{"id": "c2", "type": "consult.cancelled", "reason": "cancelled"}])
    assert muted == [False, False]
    del rig


def test_a_kept_session_that_cannot_run_leaves_the_call(monkeypatch):
    cc = _Callctl(monkeypatch, [(None, 200, {"done": True})])
    kept = KeptCall(call_id="cc-1", session_id="vb-1")
    session = KeptGatewaySession(transport=object(), session_id="vb-1", leg_id="leg-1", kept=kept, actions=cc.actions)

    class _Failing:
        gateway_session = session
        agent = {"prompt": ""}
        call = api_client.CallRecord(id="call-1", userId="u", organisationId="org-1", instanceId="inst-1", agentId="agent-1", persisted=False)

        async def run(self, *, system_prompt):
            raise RuntimeError("the model would not start")

    async def no_end(*_a, **_k):
        return None

    monkeypatch.setattr(api_client, "end_call", no_end)
    monkeypatch.setattr(worker.app.state, "live_calls", {}, raising=False)
    asyncio.run(worker._run_session(worker.app, _Failing(), "k"))
    assert [body["action"] for _, _, _, body in cc.seen] == ["leave"]
    assert cc.seen[0][3]["reason"] == "start_failed"
    # Its end then asks call control for nothing more.
    asyncio.run(session.shutdown())
    assert len(cc.seen) == 1
