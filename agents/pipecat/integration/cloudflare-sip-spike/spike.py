#!/usr/bin/env python3
"""Two spikes against Cloudflare's SIP dial-in. README.md says how to run them.

  setup     make the SIP address, or move its webhook to a new public address
  twiml     print the TwiML that routes a Twilio number to that address
  sip       spike 1: answer calls from a script and measure the SIP side
  peer      spike 2: join each call with aiortc, hear the caller, speak back
  configs   list the app's SIP addresses
  teardown  delete the SIP address

Each finished call prints one line that starts RESULT, with what was measured.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import re
import secrets
import signal
import sys
import time
from xml.sax.saxutils import escape, quoteattr

import aiohttp
import numpy as np
from aiohttp import WSMsgType, web

import cfsfu
import tones

log = logging.getLogger("spike")

CONNECTED = "SIP_CALL_STATUS_CONNECTED"
TERMINATED = "SIP_CALL_STATUS_TERMINATED"
DESTINATION = re.compile(r"^[A-Za-z0-9._~-]{1,256}$")


class Line:
    """One phone line: the webhook, the adapter endpoints and the call in progress."""

    def __init__(self, args, state: dict, sfu: cfsfu.Sfu, stop: asyncio.Event, peer=None) -> None:
        self.args, self.state, self.sfu, self.stop, self.peer = args, state, sfu, stop, peer
        self.token = secrets.token_urlsafe(16)
        self.ws_base = re.sub(r"^http", "ws", state["publicUrl"])
        self.seen: set[str] = set()
        self.calls: dict[str, dict] = {}
        self.call_tasks: dict[str, asyncio.Task] = {}
        self.tasks: set[asyncio.Task] = set()
        self.active: str | None = None
        self.finished = 0
        self.tone: dict | None = None
        self.adapters: list[str] = []
        self.egress = {"connections": 0, "messages": 0, "bytes": 0}

    def app(self) -> web.Application:
        app = web.Application()
        app.router.add_post("/webhook", self.webhook)
        app.router.add_get("/adapter/egress/{token}", self.ws_egress)
        app.router.add_get("/adapter/ingest/{token}", self.ws_ingest)
        app.router.add_get("/healthz", lambda _request: web.Response(text="ok\n"))
        return app

    def spawn(self, coroutine) -> asyncio.Task:
        task = asyncio.create_task(coroutine)
        self.tasks.add(task)
        task.add_done_callback(self._reaped)
        return task

    def _reaped(self, task: asyncio.Task) -> None:
        self.tasks.discard(task)
        if not task.cancelled() and task.exception() is not None:
            log.error("a step failed: %r", task.exception())

    # --- The webhook ----------------------------------------------------------

    async def webhook(self, request: web.Request) -> web.Response:
        raw = await request.read()
        received = time.time()
        if not cfsfu.verify_webhook(request.headers, raw, self.state["signingSecret"]):
            log.warning("webhook: refused, the signature is missing, stale or wrong")
            return web.Response(status=401)
        try:
            event = json.loads(raw)
        except ValueError:
            return web.Response(status=400)
        if (
            event.get("id") != request.headers.get("Webhook-Id")
            or event.get("appId") != self.sfu.app_id
            or event.get("sipConfigId") != self.state["sipConfigId"]
            or not event.get("callId")
        ):
            log.warning("webhook: refused, it is for another app or address")
            return web.Response(status=400)
        if event["id"] in self.seen:
            log.info("webhook: %s delivered again", event["id"])
            return web.Response(status=204)
        self.seen.add(event["id"])
        # 204 says the event arrived. It does not answer the phone.
        self.spawn(self.on_event(event, received))
        return web.Response(status=204)

    async def on_event(self, event: dict, received: float) -> None:
        kind, call_id = event.get("type"), event["callId"]
        rec = self.calls.setdefault(call_id, {"callId": call_id, "events": []})
        created = event.get("createdAtMs")
        lag = round(received * 1000 - created) if isinstance(created, (int, float)) else None
        rec["events"].append({"type": kind, "createdAtMs": created, "lagMs": lag})
        log.info("webhook: %s for %s, %s ms after Cloudflare made it", kind, call_id, lag)
        if kind == "sip.incoming_call":
            await self.incoming(event, rec, received)
        elif kind == "sip.call_connected":
            pass
        elif kind == "sip.call_ended":
            rec["endedReason"] = event.get("reason")
            await self.finish(rec)
        else:
            # The documentation lists three event types. A fourth is news.
            rec.setdefault("unlistedEvents", []).append(event)
            log.warning("webhook: an event type the documentation does not list: %s", json.dumps(event))

    # --- One call -------------------------------------------------------------

    async def incoming(self, event: dict, rec: dict, received: float) -> None:
        args, call_id = self.args, rec["callId"]
        rec["destinationInWebhook"] = event.get("destination")
        if self.active is not None:
            rec["rejectedWith"] = 486
            await self.sfu.call(
                "POST", f"/sip/calls/{call_id}/reject", {"statusCode": 486, "reason": "Busy Here"}, allow_error=True
            )
            return
        self.active = call_id
        self.call_tasks[call_id] = asyncio.current_task()
        self.spawn(self.watch(rec))
        if not args.accept_first:
            # A real gateway needs the caller's number before it can answer.
            reply = await self.sfu.call("GET", f"/sip/calls/{call_id}")
            rec["stateLookupHttpMs"] = reply.ms
            self.note_state(rec, reply.data)
            log.info(
                "call: from %s to %s, destination %s", rec.get("sipFrom"), rec.get("sipTo"), rec.get("destination")
            )
        if args.reject:
            rec["rejectedWith"], rec["ending"] = args.reject, True
            reply = await self.sfu.call(
                "POST",
                f"/sip/calls/{call_id}/reject",
                {"statusCode": args.reject, "reason": "Rejected by the spike"},
                allow_error=True,
            )
            rec["rejectHttpStatus"], rec["rejectHttpMs"] = reply.status, reply.ms
            return
        if args.answer_delay:
            await asyncio.sleep(args.answer_delay)
        body = {"initialMixConfig": {"inputs": [self.peer.publication]}} if self.peer else {}
        reply = await self.sfu.call("POST", f"/sip/calls/{call_id}/accept", body, allow_error=True)
        if reply.status >= 400 and body:
            # Keep the call: answer in silence and report what the mix was refused for.
            rec["acceptWithMixRefused"] = {"httpStatus": reply.status, "reply": reply.data}
            log.warning("call: the answer with the agent's track was refused: %s", reply.data)
            reply = await self.sfu.call("POST", f"/sip/calls/{call_id}/accept", {}, allow_error=True)
        if reply.status >= 400:
            raise cfsfu.SfuError("POST", f"/sip/calls/{call_id}/accept", reply)
        accepted_at = time.monotonic()
        rec["acceptHttpMs"] = reply.ms
        rec["webhookToAcceptedMs"] = round((time.time() - received) * 1000)
        state = await self.until_connected(call_id, reply.data)
        self.note_state(rec, state)
        if state.get("status") != CONNECTED or not state.get("callsIngress"):
            log.warning("call: accepted and not connected: %s", state.get("terminatedReason") or state.get("status"))
            return
        log.info(
            "call: connected, %s ms from INVITE to answer by Cloudflare's clock", rec.get("inviteToAnswerMs")
        )
        ingress = state["callsIngress"]
        if self.peer:
            await self.peer.subscribe(ingress, rec, accepted_at)
        if getattr(args, "tone", False) and self.tone:
            reply = await self.sfu.call(
                "POST",
                f"/sip/calls/{call_id}/mix",
                {"requestId": f"tone-{secrets.token_hex(4)}", "mixConfig": {"inputs": [self.tone]}},
            )
            rec["mixHttpMs"] = reply.ms
            log.info(">>> The caller should now hear a steady tone.")
        if getattr(args, "probe_adapter", False):
            await self.probe(rec, ingress)
        if args.hangup_after:
            await asyncio.sleep(args.hangup_after)
            rec["ending"] = True
            reply = await self.sfu.call(
                "POST", f"/sip/calls/{call_id}/terminate", {"reason": "spike_hangup"}, allow_error=True
            )
            rec["terminateHttpStatus"], rec["terminateHttpMs"] = reply.status, reply.ms
            log.info(">>> The spike has ended the call. Is the phone still connected? Write it down.")

    async def until_connected(self, call_id: str, state: dict) -> dict:
        """Accept can answer before the call connects. The ACK may take 32 s."""
        deadline = time.monotonic() + 35
        while not (state.get("status") == CONNECTED and state.get("callsIngress")):
            if state.get("status") == TERMINATED or time.monotonic() > deadline:
                break
            await asyncio.sleep(0.25)
            state = (await self.sfu.call("GET", f"/sip/calls/{call_id}")).data
        return state

    def note_state(self, rec: dict, state: dict) -> None:
        for key in ("status", "sipFrom", "sipTo", "destination", "terminatedReason"):
            if key in state:
                rec[key] = state[key]
        for key in ("createdAtMs", "answeredAtMs", "connectedAtMs", "terminatedAtMs"):
            value = cfsfu.as_ms(state.get(key))
            if value is not None:
                rec[key] = value
        # Both ends of these are Cloudflare's clock, so ours does not matter.
        if "createdAtMs" in rec and "answeredAtMs" in rec:
            rec["inviteToAnswerMs"] = rec["answeredAtMs"] - rec["createdAtMs"]
        if "createdAtMs" in rec and "connectedAtMs" in rec:
            rec["inviteToConnectedMs"] = rec["connectedAtMs"] - rec["createdAtMs"]

    async def probe(self, rec: dict, ingress: dict) -> None:
        """Ask the adapter for the caller's audio as PCM. Documented to fail."""
        before = self.egress["messages"]
        reply = await self.sfu.call(
            "POST",
            "/adapters/websocket/new",
            {
                "tracks": [
                    {
                        "location": "remote",
                        **ingress,
                        "endpoint": f"{self.ws_base}/adapter/egress/{self.token}",
                        "outputCodec": "pcm",
                    }
                ]
            },
            allow_error=True,
        )
        items = reply.data.get("tracks") if isinstance(reply.data, dict) else None
        made = [item["adapterId"] for item in items or [] if item.get("adapterId")]
        self.adapters += made
        if made:
            await asyncio.sleep(3)
        heard = self.egress["messages"] - before
        # The endpoint holds this run's token. Keep it out of the result.
        shown = [{k: v for k, v in item.items() if k != "endpoint"} for item in items or []]
        rec["adapterProbe"] = {"httpStatus": reply.status, "tracks": shown or reply.data, "audioMessages": heard}
        if heard:
            log.warning(">>> The adapter delivered the caller's audio: the known issue looks fixed.")
        else:
            log.info("probe: no caller audio through the adapter (%s)", cfsfu.track_errors(reply.data) or reply.status)

    async def watch(self, rec: dict) -> None:
        """Notice a call that ended with no sip.call_ended delivered."""
        call_id = rec["callId"]
        while self.active == call_id and not rec.get("finished"):
            await asyncio.sleep(15)
            if self.active != call_id or rec.get("finished"):
                return
            reply = await self.sfu.call("GET", f"/sip/calls/{call_id}", allow_error=True)
            if reply.status == 200 and reply.data.get("status") == TERMINATED:
                await asyncio.sleep(5)
                if not rec.get("finished"):
                    rec["endedEventMissing"] = True
                    log.warning("call: it ended and no sip.call_ended arrived")
                    await self.finish(rec)

    async def finish(self, rec: dict) -> None:
        if rec.get("finished"):
            return
        rec["finished"] = True
        call_id = rec["callId"]
        task = self.call_tasks.pop(call_id, None)
        if task is not None and task is not asyncio.current_task():
            if rec.get("ending"):
                # The ended event can beat the reply to our own reject or terminate.
                await asyncio.wait([task], timeout=5)
            task.cancel()
        rec.pop("ending", None)
        reply = await self.sfu.call("GET", f"/sip/calls/{call_id}", allow_error=True)
        if reply.status == 200:
            self.note_state(rec, reply.data)
        if self.active == call_id:
            if self.peer:
                await self.peer.call_ended(rec)
            self.active = None
        print("RESULT " + json.dumps(rec, sort_keys=True), flush=True)
        self.finished += 1
        if self.args.calls and self.finished >= self.args.calls:
            self.stop.set()

    # --- The adapter's two endpoints -----------------------------------------

    async def ws_egress(self, request: web.Request) -> web.StreamResponse:
        """The SFU sends a track here. Only the probe asks it to."""
        if request.match_info["token"] != self.token:
            return web.Response(status=403)
        ws = web.WebSocketResponse(max_msg_size=4 * 1024 * 1024)
        await ws.prepare(request)
        self.egress["connections"] += 1
        async for message in ws:
            if message.type == WSMsgType.BINARY:
                self.egress["messages"] += 1
                self.egress["bytes"] += len(cfsfu.decode_packet(message.data) or b"")
        return ws

    async def ws_ingest(self, request: web.Request) -> web.StreamResponse:
        """The SFU takes audio from here: a 440 Hz tone as 48 kHz stereo PCM."""
        if request.match_info["token"] != self.token:
            return web.Response(status=403)
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        log.info("tone: the SFU has connected for the tone")
        drain = asyncio.create_task(_drain(ws))
        source, started, sent = tones.Tone(440, rate=48000), time.monotonic(), 0
        try:
            while not ws.closed:
                stereo = np.repeat(source.next(960), 2).astype("<i2")
                await ws.send_bytes(cfsfu.encode_packet(stereo.tobytes()))
                sent += 1
                await asyncio.sleep(max(0.0, started + sent * 0.02 - time.monotonic()))
        except (ConnectionError, RuntimeError):
            pass
        finally:
            drain.cancel()
        log.info("tone: the SFU has disconnected")
        return ws

    async def start_tone(self) -> None:
        """Publish the tone through the adapter, as a Durable Object would speak."""
        reply = await self.sfu.call(
            "POST",
            "/adapters/websocket/new",
            {
                "tracks": [
                    {
                        "location": "local",
                        "trackName": "spike-tone",
                        "endpoint": f"{self.ws_base}/adapter/ingest/{self.token}",
                        "inputCodec": "pcm",
                    }
                ]
            },
            allow_error=True,
        )
        errors = cfsfu.track_errors(reply.data)
        if reply.status >= 400 or errors:
            raise RuntimeError(f"the SFU did not take the tone: {errors or reply.data}")
        item = reply.data["tracks"][0]
        self.tone = {"sessionId": item["sessionId"], "trackName": item["trackName"]}
        self.adapters.append(item["adapterId"])

    async def shutdown(self) -> None:
        for task in list(self.tasks):
            task.cancel()
        if self.active is not None:
            await self.sfu.call(
                "POST", f"/sip/calls/{self.active}/terminate", {"reason": "spike_stopped"}, allow_error=True
            )
        if self.adapters:
            await self.sfu.call(
                "POST",
                "/adapters/websocket/close",
                {"tracks": [{"adapterId": adapter} for adapter in self.adapters]},
                allow_error=True,
            )
        if self.peer:
            await self.peer.close()


async def _drain(ws: web.WebSocketResponse) -> None:
    async for _message in ws:
        pass


# --- Commands -----------------------------------------------------------------


def open_sfu(args) -> cfsfu.Sfu:
    app_id, secret = os.environ.get("CF_SFU_APP_ID"), os.environ.get("CF_SFU_APP_SECRET")
    if not app_id or not secret:
        sys.exit("Set CF_SFU_APP_ID and CF_SFU_APP_SECRET to the SFU app's ID and secret.")
    return cfsfu.Sfu(app_id, secret, args.api_base)


def saved(args, sfu: cfsfu.Sfu) -> dict:
    state = cfsfu.load_state(cfsfu.state_path(args.state))
    if not state.get("sipConfigId") or state.get("appId") != sfu.app_id:
        sys.exit("No SIP address is saved for this app. Run `spike.py setup --public-url ...` first.")
    return state


async def serve(args) -> None:
    sfu = open_sfu(args)
    state = saved(args, sfu)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    peer = None
    if args.command == "peer":
        from peer import Peer  # aiortc is needed for this spike only

        peer = Peer(sfu, args)
    line = Line(args, state, sfu, stop, peer)
    runner = web.AppRunner(line.app(), access_log=None)
    await runner.setup()
    await web.TCPSite(runner, args.host, args.port).start()
    try:
        if peer:
            await peer.publish()
        if getattr(args, "tone", False):
            await line.start_tone()
        log.info("ready on port %s for webhooks at %s/webhook. Call the number.", args.port, state["publicUrl"])
        await stop.wait()
    finally:
        await line.shutdown()
        await runner.cleanup()
        await sfu.close()


async def setup(args) -> None:
    sfu = open_sfu(args)
    path = cfsfu.state_path(args.state)
    state = cfsfu.load_state(path)
    public = args.public_url.rstrip("/")
    if not public.startswith("https://") and args.api_base == cfsfu.CLOUDFLARE_API:
        sys.exit("Cloudflare needs an https:// address for the webhook.")
    secret = state.get("signingSecret") or secrets.token_hex(32)
    webhook = {"url": public + "/webhook", "signingSecret": secret}
    try:
        if state.get("sipConfigId") and state.get("appId") == sfu.app_id:
            await sfu.call("PATCH", f"/sip/configs/{state['sipConfigId']}", {"webhook": webhook})
            print(f"The SIP address {state['sipUri']} now sends its webhooks to {webhook['url']}")
        else:
            try:
                reply = await sfu.call("POST", "/sip/configs", {"name": args.name, "webhook": webhook})
            except TimeoutError:
                sys.exit("The request timed out and may have worked. Run `spike.py configs` before trying again.")
            state = {
                "appId": sfu.app_id,
                "sipConfigId": reply.data["id"],
                "username": reply.data["username"],
                "sipUri": reply.data["sipUri"],
                "sipPassword": reply.data["password"],
            }
            print(f"Made the SIP address {state['sipUri']}")
        state.update(publicUrl=public, signingSecret=secret)
        cfsfu.save_state(path, state)
        print(f"Saved to {path}, readable by you only. `spike.py twiml` prints the route for Twilio.")
    finally:
        await sfu.close()


async def configs(args) -> None:
    sfu = open_sfu(args)
    try:
        reply = await sfu.call("GET", "/sip/configs")
        print(json.dumps(reply.data, indent=2))
    finally:
        await sfu.close()


async def teardown(args) -> None:
    sfu = open_sfu(args)
    path = cfsfu.state_path(args.state)
    state = saved(args, sfu)
    try:
        await sfu.call("DELETE", f"/sip/configs/{state['sipConfigId']}")
        path.unlink(missing_ok=True)
        print(f"Deleted the SIP address {state['sipUri']} and {path}. Remove the route at the carrier too.")
    finally:
        await sfu.close()


def twiml(args) -> None:
    state = cfsfu.load_state(cfsfu.state_path(args.state))
    if not state.get("sipUri"):
        sys.exit("No SIP address is saved. Run `spike.py setup --public-url ...` first.")
    if args.destination and not DESTINATION.match(args.destination):
        sys.exit("A destination is 1 to 256 letters, digits or . _ ~ - and so no plus sign.")
    # Twilio writes TLS as sip: with ;transport=tls.
    address = state["sipUri"].replace("sips:", "sip:", 1)
    if args.destination:
        address += f";destination={args.destination}"
    address += ";transport=tls"
    print("This holds the SIP password. Keep it out of logs and tickets.", file=sys.stderr)
    print(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        "<Response>\n"
        '  <Dial answerOnBridge="true">\n'
        f"    <Sip username={quoteattr(state['username'])} password={quoteattr(state['sipPassword'])}>"
        f"{escape(address)}</Sip>\n"
        "  </Dial>\n"
        "</Response>"
    )


def parser() -> argparse.ArgumentParser:
    top = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    top.add_argument(
        "--api-base",
        default=os.environ.get("CF_SFU_API_BASE", cfsfu.CLOUDFLARE_API),
        help="the SFU API, or the stand-in's address for a dry run",
    )
    top.add_argument("--state", help=f"where the SIP address is saved (default {cfsfu.DEFAULT_STATE})")
    commands = top.add_subparsers(dest="command", required=True)

    one = commands.add_parser("setup", help="make the SIP address or move its webhook")
    one.add_argument("--public-url", required=True, help="the public address of this machine's port")
    one.add_argument("--name", default="Aplisay SIP spike")

    one = commands.add_parser("twiml", help="print the TwiML for a Twilio number")
    one.add_argument("--destination", help="a value for ;destination=, such as the called number without +")

    commands.add_parser("configs", help="list the app's SIP addresses")
    commands.add_parser("teardown", help="delete the SIP address")

    for name, text in (("sip", "spike 1: the SIP side"), ("peer", "spike 2: an aiortc peer")):
        one = commands.add_parser(name, help=text)
        one.add_argument("--host", default="127.0.0.1")
        one.add_argument("--port", type=int, default=8787)
        one.add_argument("--accept-first", action="store_true", help="answer before reading who is calling")
        one.add_argument("--answer-delay", type=float, default=0, help="seconds to let the phone ring")
        one.add_argument("--reject", type=int, metavar="CODE", help="decline every call with this SIP status")
        one.add_argument("--hangup-after", type=float, default=0, help="end the call this many seconds in")
        one.add_argument("--calls", type=int, default=0, help="stop after this many calls (default: run on)")
        if name == "sip":
            one.add_argument("--tone", action="store_true", help="play a tone to the caller through the adapter")
            one.add_argument("--probe-adapter", action="store_true", help="ask the adapter for the caller's audio")
        else:
            one.add_argument("--mode", choices=("echo", "tone", "ping"), default="echo")
            one.add_argument("--play", metavar="FILE", help="play this audio file to the caller, on a loop")
            one.add_argument("--publish-codec", choices=("any", "opus", "PCMA", "PCMU"), default="any")
            one.add_argument("--stun", default="stun:stun.cloudflare.com:3478", help="a STUN server, or none")
            one.add_argument("--record", metavar="DIR", help="keep the caller's audio as WAV files here")
    return top


def main() -> None:
    args = parser().parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")
    logging.getLogger("aiortc").setLevel(logging.WARNING)
    logging.getLogger("aioice").setLevel(logging.WARNING)
    if args.command == "twiml":
        twiml(args)
        return
    work = {"setup": setup, "configs": configs, "teardown": teardown, "sip": serve, "peer": serve}[args.command]
    try:
        asyncio.run(work(args))
    except (cfsfu.SfuError, RuntimeError) as failure:
        sys.exit(str(failure))
    except (aiohttp.ClientError, TimeoutError) as failure:
        # aiohttp's own timeout carries no text. Ours, for WebRTC, does.
        sys.exit(str(failure) if isinstance(failure, TimeoutError) and str(failure) else
                 f"No answer from the SFU API at {args.api_base}: {failure}")


if __name__ == "__main__":
    main()
