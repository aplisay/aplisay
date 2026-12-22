#!/usr/bin/env python3
"""A stand-in for the Cloudflare API, to run the spike with no account.

It answers the calls `spike.py` makes, signs webhooks as Cloudflare does and
plays the phone caller with aiortc: a G.711 A-law track that keys "42" and
then plays back whatever is in the caller's mix, as a phone on loudspeaker
would. It proves the spike's own code. It says nothing about Cloudflare.

Where Cloudflare's reply is not documented, this invents one and says so:
the error for the adapter probe is made up.

  fake_sfu.py --call-after 3 --hangup-after 8 --calls 1
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import secrets
import time

import aiohttp
import numpy as np
from aiohttp import WSMsgType, web
from aiortc import RTCPeerConnection, RTCSessionDescription
from aiortc.mediastreams import MediaStreamError

import cfsfu
import tones
from rtc import PacedTrack, prefer_codec, resample, rtc_config, to_mono8k

log = logging.getLogger("fake")

class CallerTrack(PacedTrack):
    """The phone: what it keys first, then whatever its mix plays."""

    def __init__(self, first: np.ndarray) -> None:
        super().__init__()
        self._first = first

    def samples(self) -> np.ndarray:
        if not len(self._first):
            return self.queued()
        take, self._first = self._first[: tones.FRAME], self._first[tones.FRAME :]
        if not len(self._first):
            self.clear()  # the mix starts from now, not from the answer
        return np.concatenate([take, tones.silence(tones.FRAME - len(take))])


PENDING, CONNECTED, TERMINATED = (
    "SIP_CALL_STATUS_PENDING",
    "SIP_CALL_STATUS_CONNECTED",
    "SIP_CALL_STATUS_TERMINATED",
)


def now_ms() -> int:
    return round(time.time() * 1000)


def error(status: int, code: str, description: str) -> web.Response:
    return web.json_response({"errorCode": code, "errorDescription": description}, status=status)


class Fake:
    def __init__(self, args) -> None:
        self.args = args
        self.config: dict | None = None
        self.sessions: dict[str, dict] = {}
        self.calls: dict[str, dict] = {}
        self.adapters: dict[str, asyncio.Task] = {}
        self.tasks: set[asyncio.Task] = set()
        self.ended = 0
        self.done = asyncio.Event()
        self.http: aiohttp.ClientSession | None = None

    def app(self) -> web.Application:
        app = web.Application(middlewares=[self.auth])
        base = "/v1/apps/{app}"
        app.router.add_post(base + "/sessions/new", self.new_session)
        app.router.add_post(base + "/sessions/{sid}/tracks/new", self.new_tracks)
        app.router.add_put(base + "/sessions/{sid}/renegotiate", self.renegotiate)
        app.router.add_post(base + "/adapters/websocket/new", self.new_adapters)
        app.router.add_post(base + "/adapters/websocket/close", self.close_adapters)
        app.router.add_post(base + "/sip/configs", self.create_config)
        app.router.add_get(base + "/sip/configs", self.list_configs)
        app.router.add_patch(base + "/sip/configs/{cid}", self.update_config)
        app.router.add_delete(base + "/sip/configs/{cid}", self.delete_config)
        app.router.add_get(base + "/sip/calls/{call}", self.get_call)
        app.router.add_post(base + "/sip/calls/{call}/accept", self.accept)
        app.router.add_post(base + "/sip/calls/{call}/reject", self.reject)
        app.router.add_post(base + "/sip/calls/{call}/mix", self.mix)
        app.router.add_post(base + "/sip/calls/{call}/terminate", self.terminate)
        app.router.add_post("/_test/call", self.test_call)
        return app

    @web.middleware
    async def auth(self, request: web.Request, handler):
        if request.path.startswith("/v1/") and request.headers.get("Authorization") != f"Bearer {self.args.secret}":
            return error(401, "unauthorized", "stand-in: wrong app secret")
        return await handler(request)

    def spawn(self, coroutine) -> asyncio.Task:
        task = asyncio.create_task(coroutine)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task

    # --- Sessions and tracks --------------------------------------------------

    async def new_session(self, _request: web.Request) -> web.Response:
        sid = secrets.token_hex(16)
        self.sessions[sid] = {}
        return web.json_response({"sessionId": sid}, status=201)

    async def new_tracks(self, request: web.Request) -> web.Response:
        sid = request.match_info["sid"]
        body = await request.json()
        local = [t for t in body["tracks"] if t["location"] == "local"]
        if local:
            # The endpoint publishes: it offers, the stand-in answers.
            pc = self.sessions[sid]["pc"] = RTCPeerConnection(rtc_config(None))
            name = local[0]["trackName"]

            @pc.on("track")
            def on_track(track) -> None:
                self.spawn(self.read_published(sid, name, track))

            offer = body["sessionDescription"]
            await pc.setRemoteDescription(RTCSessionDescription(sdp=offer["sdp"], type="offer"))
            await pc.setLocalDescription(await pc.createAnswer())
            return web.json_response(
                {
                    "requiresImmediateRenegotiation": False,
                    "sessionDescription": {"type": "answer", "sdp": pc.localDescription.sdp},
                    "tracks": [{"mid": t["mid"], "trackName": t["trackName"]} for t in local],
                }
            )
        # The endpoint receives: the stand-in offers the caller's track.
        wanted = body["tracks"][0]
        call = self.call_of(wanted.get("sessionId"), wanted.get("trackName"))
        if call is None:
            return web.json_response(
                {"tracks": [{"errorCode": "fake_no_such_track", "errorDescription": "stand-in: no such publication"}]}
            )
        pc = self.sessions[sid]["pc"] = RTCPeerConnection(rtc_config(None))
        transceiver = pc.addTransceiver(call["track"], direction="sendonly")
        prefer_codec(transceiver, "audio/PCMA")
        await pc.setLocalDescription(await pc.createOffer())
        return web.json_response(
            {
                "requiresImmediateRenegotiation": True,
                "sessionDescription": {"type": "offer", "sdp": pc.localDescription.sdp},
                "tracks": [{"mid": transceiver.mid, **call["callsIngress"]}],
            }
        )

    async def renegotiate(self, request: web.Request) -> web.Response:
        answer = (await request.json())["sessionDescription"]
        pc = self.sessions[request.match_info["sid"]]["pc"]
        await pc.setRemoteDescription(RTCSessionDescription(sdp=answer["sdp"], type="answer"))
        return web.json_response({})

    async def read_published(self, sid: str, name: str, track) -> None:
        resampler = to_mono8k()
        heard, level_at = [], time.monotonic()
        try:
            while True:
                pcm = resample(resampler, await track.recv())
                self.to_callers(sid, name, pcm)
                heard.append(pcm)
                if time.monotonic() - level_at >= 2:
                    log.info("published track %s level %s dBFS", name, tones.level_dbfs(np.concatenate(heard)))
                    heard, level_at = [], time.monotonic()
        except MediaStreamError:
            pass

    def to_callers(self, sid: str, name: str, pcm: np.ndarray) -> None:
        """Play a publication to every caller whose mix holds it."""
        for call in self.calls.values():
            if call["status"] == CONNECTED and {"sessionId": sid, "trackName": name} in call["mix"]["inputs"]:
                call["track"].push(pcm)
                call["heardSamples"] += len(pcm)

    def call_of(self, sid: str | None, name: str | None) -> dict | None:
        for call in self.calls.values():
            if call["status"] == CONNECTED and call["callsIngress"] == {"sessionId": sid, "trackName": name}:
                return call
        return None

    # --- WebSocket adapters ---------------------------------------------------

    async def new_adapters(self, request: web.Request) -> web.Response:
        items = []
        for track in (await request.json())["tracks"]:
            if track["location"] == "remote":
                # Cloudflare's real error for this is not documented. This one is made up.
                items.append(
                    {
                        "trackName": track["trackName"],
                        "errorCode": "fake_pcm_needs_opus",
                        "errorDescription": "stand-in: PCM output requires an Opus track",
                    }
                )
                continue
            adapter, sid = secrets.token_hex(8), secrets.token_hex(16)
            self.adapters[adapter] = self.spawn(self.pull(track["endpoint"], sid, track["trackName"]))
            items.append(
                {"trackName": track["trackName"], "adapterId": adapter, "sessionId": sid, "endpoint": track["endpoint"]}
            )
        failed = all("errorCode" in item for item in items)
        return web.json_response({"tracks": items}, status=503 if failed else 200)

    async def pull(self, endpoint: str, sid: str, name: str) -> None:
        """Connect to the endpoint for audio, as the SFU does for an ingest adapter."""
        assert self.http is not None
        async with self.http.ws_connect(endpoint) as ws:
            async for message in ws:
                if message.type == WSMsgType.BINARY:
                    payload = cfsfu.decode_packet(message.data)
                    if payload:
                        self.to_callers(sid, name, tones.stereo48k_to_mono8k(payload))

    async def close_adapters(self, request: web.Request) -> web.Response:
        items = []
        for track in (await request.json())["tracks"]:
            task = self.adapters.pop(track["adapterId"], None)
            if task is not None:
                task.cancel()
            items.append({"adapterId": track["adapterId"]})
        return web.json_response({"tracks": items})

    # --- SIP configurations ---------------------------------------------------

    def shown_config(self) -> dict:
        assert self.config is not None
        shown = {k: v for k, v in self.config.items() if k not in ("password", "signingSecret")}
        shown["webhook"] = {"url": self.config["webhook"]["url"], "signingSecretConfigured": True}
        return shown

    async def create_config(self, request: web.Request) -> web.Response:
        body = await request.json()
        self.config = {
            "id": "fake" + secrets.token_hex(6),
            "appId": request.match_info["app"],
            "name": body["name"],
            "version": 1,
            "createdAtMs": now_ms(),
            "updatedAtMs": now_ms(),
            "username": "fakeuser",
            "sipUri": "sips:fakeuser@sip.rtc.live.cloudflare.com",
            "webhook": {"url": body["webhook"]["url"]},
            "signingSecret": body["webhook"]["signingSecret"],
        }
        return web.json_response({**self.shown_config(), "password": "fake-sip-password"}, status=201)

    async def list_configs(self, _request: web.Request) -> web.Response:
        configs = [self.shown_config()] if self.config else []
        return web.json_response({"configs": configs, "configCount": len(configs), "maxConfigsPerApp": 10})

    async def update_config(self, request: web.Request) -> web.Response:
        if self.config is None or self.config["id"] != request.match_info["cid"]:
            return error(404, "not_found", "stand-in: no such configuration")
        webhook = (await request.json())["webhook"]
        self.config["webhook"], self.config["signingSecret"] = {"url": webhook["url"]}, webhook["signingSecret"]
        self.config["version"] += 1
        return web.json_response(self.shown_config())

    async def delete_config(self, _request: web.Request) -> web.Response:
        self.config = None
        return web.Response(status=204)

    # --- SIP calls ------------------------------------------------------------

    def shown_call(self, call: dict) -> dict:
        shown = {
            "appId": call["appId"],
            "callId": call["callId"],
            "sipConfigId": call["sipConfigId"],
            "status": call["status"],
            "sipFrom": call["sipFrom"],
            "sipTo": call["sipTo"],
            "desiredMixConfig": call["mix"],
            "desiredMixRevision": str(call["revision"]),
        }
        # Call state holds its times as strings.
        for key in ("createdAtMs", "answeredAtMs", "connectedAtMs", "terminatedAtMs"):
            if call.get(key) is not None:
                shown[key] = str(call[key])
        for key in ("destination", "terminatedReason"):
            if call.get(key):
                shown[key] = call[key]
        if call["status"] == CONNECTED:
            shown["callsIngress"] = call["callsIngress"]
        return shown

    async def send_event(self, kind: str, call: dict, reason: str | None = None) -> None:
        event = {
            "id": f"{kind}:{call['callId']}",
            "type": kind,
            "createdAtMs": now_ms(),
            "appId": call["appId"],
            "sipConfigId": call["sipConfigId"],
            "callId": call["callId"],
        }
        if call.get("destination"):
            event["destination"] = call["destination"]
        if reason:
            event["reason"] = reason
        raw = json.dumps(event).encode()
        stamp = int(time.time())
        headers = {
            "Content-Type": "application/json",
            "Webhook-Id": event["id"],
            "Webhook-Timestamp": str(stamp),
            "Webhook-Signature": cfsfu.sign_webhook(event["id"], stamp, raw, call["signingSecret"]),
        }
        assert self.http is not None
        async with self.http.post(call["webhookUrl"], data=raw, headers=headers) as response:
            log.info("webhook %s -> %s", kind, response.status)

    async def place_call(self, destination: str | None) -> dict | None:
        if self.config is None:
            log.warning("no SIP configuration yet: run `spike.py setup` against this stand-in first")
            return None
        call_id = secrets.token_hex(16)
        call = self.calls[call_id] = {
            "appId": self.config["appId"],
            "callId": call_id,
            "sipConfigId": self.config["id"],
            "webhookUrl": self.config["webhook"]["url"],
            "signingSecret": self.config["signingSecret"],
            "status": PENDING,
            "sipFrom": "sip:+15550100@carrier.invalid",
            "sipTo": self.config["sipUri"],
            "destination": destination,
            "createdAtMs": now_ms(),
            "mix": {"inputs": []},
            "revision": 0,
            "heardSamples": 0,
        }
        log.info("placing call %s", call_id)
        self.spawn(self.send_event("sip.incoming_call", call))
        return call

    async def test_call(self, request: web.Request) -> web.Response:
        call = await self.place_call(request.query.get("destination"))
        return web.json_response({"callId": call["callId"]} if call else {}, status=200 if call else 409)

    async def get_call(self, request: web.Request) -> web.Response:
        call = self.calls.get(request.match_info["call"])
        return web.json_response(self.shown_call(call)) if call else error(404, "not_found", "stand-in")

    async def accept(self, request: web.Request) -> web.Response:
        call = self.calls.get(request.match_info["call"])
        if call is None:
            return error(404, "not_found", "stand-in")
        if call["status"] != PENDING:
            return error(409, "invalid_state", "Call state conflicts with this action")
        body = await request.json() if request.can_read_body else {}
        call["mix"] = body.get("initialMixConfig") or {"inputs": []}
        call["answeredAtMs"] = call["connectedAtMs"] = now_ms()
        call["status"] = CONNECTED
        call["callsIngress"] = {"sessionId": "caller" + call["callId"][:26], "trackName": "caller"}
        # The caller: half a second of silence, the keys 4 and 2, then the mix.
        call["track"] = CallerTrack(np.concatenate([tones.silence(4000), tones.dtmf("42"), tones.silence(2400)]))
        self.spawn(self.send_event("sip.call_connected", call))
        if self.args.hangup_after:
            self.spawn(self.hang_up_later(call))
        return web.json_response(self.shown_call(call))

    async def hang_up_later(self, call: dict) -> None:
        await asyncio.sleep(self.args.hangup_after)
        await self.end(call, "caller_bye")

    async def end(self, call: dict, reason: str) -> None:
        if call["status"] == TERMINATED:
            return
        call["status"], call["terminatedAtMs"], call["terminatedReason"] = TERMINATED, now_ms(), reason
        log.info(
            "call %s ended (%s); the caller heard %.1f s of the mix",
            call["callId"],
            reason,
            call["heardSamples"] / tones.RATE,
        )
        await self.send_event("sip.call_ended", call, reason)
        self.ended += 1
        if self.args.calls and self.ended >= self.args.calls:
            self.done.set()

    async def reject(self, request: web.Request) -> web.Response:
        call = self.calls.get(request.match_info["call"])
        if call is None:
            return error(404, "not_found", "stand-in")
        if call["status"] != PENDING:
            return error(409, "invalid_state", "Call state conflicts with this action")
        body = await request.json()
        if not 400 <= int(body.get("statusCode", 0)) <= 699 or not body.get("reason"):
            return error(400, "invalid_params", "stand-in: statusCode 400 to 699 and a reason")
        await self.end(call, "rejected")
        return web.json_response(self.shown_call(call))

    async def mix(self, request: web.Request) -> web.Response:
        call = self.calls.get(request.match_info["call"])
        if call is None or call["status"] != CONNECTED:
            return error(409, "invalid_state", "Call state conflicts with this action")
        body = await request.json()
        if not body.get("requestId"):
            return error(400, "invalid_params", "stand-in: requestId is required")
        call["mix"], call["revision"] = body["mixConfig"], call["revision"] + 1
        return web.json_response(self.shown_call(call))

    async def terminate(self, request: web.Request) -> web.Response:
        call = self.calls.get(request.match_info["call"])
        if call is None:
            return error(404, "not_found", "stand-in")
        await self.end(call, (await request.json()).get("reason", "terminated"))
        return web.json_response(self.shown_call(call))

    async def auto_call(self) -> None:
        """Place calls by itself, once a configuration exists."""
        placed = 0
        while not self.args.calls or placed < self.args.calls:
            await asyncio.sleep(self.args.call_after)
            busy = any(call["status"] != TERMINATED for call in self.calls.values())
            if self.config is not None and not busy and await self.place_call(self.args.destination):
                placed += 1


async def run(args) -> None:
    fake = Fake(args)
    fake.http = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10))
    runner = web.AppRunner(fake.app(), access_log=None)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", args.port).start()
    log.info("stand-in SFU at http://127.0.0.1:%s/v1/apps, app secret %r", args.port, args.secret)
    if args.call_after:
        fake.spawn(fake.auto_call())
    try:
        await fake.done.wait()
        await asyncio.sleep(1)
    finally:
        for task in list(fake.tasks):
            task.cancel()
        for session in fake.sessions.values():
            if session.get("pc") is not None:
                await session["pc"].close()
        await fake.http.close()
        await runner.cleanup()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--port", type=int, default=9777)
    parser.add_argument("--secret", default="fake-secret", help="the app secret the spike must send")
    parser.add_argument("--call-after", type=float, default=0, help="place a call every this many seconds")
    parser.add_argument("--hangup-after", type=float, default=0, help="the caller hangs up this long after the answer")
    parser.add_argument("--destination", default="442079460000", help="the ;destination= of placed calls")
    parser.add_argument("--calls", type=int, default=0, help="exit after this many calls have ended")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s fake: %(message)s", datefmt="%H:%M:%S")
    logging.getLogger("aiortc").setLevel(logging.WARNING)
    logging.getLogger("aioice").setLevel(logging.WARNING)
    try:
        asyncio.run(run(args))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
