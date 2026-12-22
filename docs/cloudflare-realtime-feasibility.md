# Cloudflare Realtime as a runtime: feasibility

> Status: **evaluation, 22 December 2026**. Nothing here is implemented. No
> decision has been taken. Every statement about Cloudflare comes from its
> documentation and public source code as read on that date. Nothing was run
> against a Cloudflare account, so latency, audio quality and the behaviours
> marked "not verified" are unknown.

The question: can Cloudflare Realtime, the Cloudflare Agents SDK and the new
Cloudflare SIP support carry Aplisay agents, as a handler beside `livekit` and
`pipecat`? Which models could it offer, and how much of the two workers could
it replicate?

## 1. Answer

**Not as a phone runtime at parity, today.** Two narrower uses are workable.

- An agent in a Cloudflare Durable Object **cannot hear a phone caller** who
  arrives by Cloudflare's SIP dial-in. Cloudflare lists this as a known issue
  of the beta (section 3). It can speak to the caller.
- The SIP dial-in is **inbound only**. It has no dial-out, no transfer
  (REFER), no keypad (DTMF) events, no SRTP and no access to SIP headers.
  Transfers, originate, `send_dtmf`, hand-back by keypad and
  `aplisay.sipHeaders` cannot be built on it.
- The Agents SDK voice pipeline is a speech-to-text, language model,
  text-to-speech pipeline only. It runs no speech-to-speech model. OpenAI
  Realtime, GPT-Live, Gemini Live, Ultravox, Grok voice and ElevenLabs Agents
  would each be a port we write.

What is workable now:

| Route | What it is | Models | Phone features |
|---|---|---|---|
| **Gateway** (section 4.3) | Cloudflare SIP dial-in as a fifth SIP gateway of the Pipecat worker | Every `pipecat:` row | Inbound calls only. No transfer, DTMF, SRTP, headers or originate |
| **Native, browser first** (section 4.2) | A `cloudflare` handler whose worker is a Durable Object. Browser calls through the SFU. Phone calls through `sipbridge` | Pipeline rows only (section 5) | Whatever `sipbridge` gives, once ported |

The recommendation is in section 8 and the decisions it needs are in
section 9.

## 2. What Cloudflare ships

There is no single "SIP connector for agents". There are three products, and
joining them is left to the developer.

**Realtime SFU.** A WebRTC media server with an HTTPS API
(`rtc.live.cloudflare.com/v1/apps/{appId}`), authenticated by an app secret.
It carries Opus, G.711 A-law and G.711 µ-law audio. A subscriber receives a
track in the codec it was published in. Price: $0.05 per GB sent from Cloudflare, with the first
1,000 GB a month free.

**WebSocket media adapter** (generally available since 30 September 2026).
The SFU opens a WebSocket to a `wss://` address of yours and sends a track as
48 kHz stereo PCM, or takes PCM from you and publishes it as Opus. One adapter
carries one direction. A Worker or Durable Object has no WebRTC stack and no
UDP, so this adapter is the only way one can send or receive call audio.

**SIP dial-in** (beta, announced 16 December 2026). It belongs to the SFU. A
"SIP configuration" is a SIP address
(`sips:<username>@sip.rtc.live.cloudflare.com`), a digest password and a
signed webhook. The call flow:

1. The carrier sends an INVITE. Cloudflare posts `sip.incoming_call` to the
   webhook.
2. The backend answers with `POST /sip/calls/{callId}/accept`, or declines
   with `/reject` and a SIP status from 400 to 699. It has 30 seconds.
3. The accepted call gives `callsIngress`: the session and track that carry
   the caller's voice, as G.711.
4. `POST /sip/calls/{callId}/mix` sets which published tracks the caller
   hears, up to 32.
5. `POST /sip/calls/{callId}/terminate` ends the call.

**RealtimeKit**, the meetings product, also takes SIP dial-in. Its "agent
participant" receives transcripts and sends chat. It cannot send or receive
audio. Cloudflare marks that "Planned". It is no use for a speaking agent.

**Agents SDK voice** (`agents/voice`, beta). `withVoice(Agent)` turns a
Durable Object into a voice agent: continuous speech-to-text, then your
`onTurn()` code, then text-to-speech sentence by sentence. Audio arrives over
a WebSocket. A helper (`agents/voice/sfu`) puts a browser on the SFU in front
of it. Phone adapters exist for Twilio and Plivo media streams, and for Telnyx
through a browser. There is no adapter for Cloudflare's own SIP dial-in.

The "Realtime Agents" product of 2025 (`RealtimeAgent`) is no longer in the
documentation: its address redirects to the Realtime overview.

## 3. The SIP dial-in against our contract

[livekit-agent-architecture.md](livekit-agent-architecture.md) is the contract
a new runtime must meet. Against its SIP sections:

| Contract | Cloudflare SIP dial-in | Effect |
|---|---|---|
| Inbound from the SBC, keyed by `X-Aplisay-Trunk` and the called number (6.2) | The backend sees the `From` header, the `To` header and one optional `;destination=` parameter of the address. No other header | The trunk and called number must ride in `destination`, or one SIP configuration per trunk. `aplisay.sipHeaders` is empty |
| Inbound from a registration (6.3) | No REGISTER. "A phone that only supports SIP registration cannot connect directly" | Only if our B2BUA forwards the call, and then without its headers |
| Outbound (6.4, 6.5), `Handler.outbound` | "The SFU receives calls only. It does not provide phone numbers or dial out" | No originate API, no bridged transfer, no `fallback.number` |
| Transfer by REFER (6.8) | `REFER` is answered `405` | No blind or attended transfer |
| Consultative transfer (6.10) | Needs a second, outbound leg | Not possible |
| DTMF in and out | The SFU does not "expose keypad events to your backend". SIP `INFO` is answered `405` | No keypad input, no `send_dtmf`, no `bridgedTransferToAgent` |
| `hangup` (7.3) | `/terminate` exists. Known issue: "the phone can stay connected after your backend ends a call" | Unreliable until fixed |
| Busy on the concurrency limit (7.1) | `/reject` with any status from 400 to 699 | Fits well |
| SRTP | "SIP dial-in does not support Secure RTP (SRTP)". Audio is plain RTP | A carrier that requires SRTP cannot connect. The carrier leg is unencrypted |
| Codec | G.711 only, 8 kHz | As today on the phone side |

Other limits and known issues of the beta:

- Signalling must be TLS over TCP with digest authentication on the INVITE.
  Twilio Programmable Voice and Telnyx TeXML are the documented routes.
  Twilio Elastic SIP Trunking does not fit.
- Ten SIP configurations per SFU app by default.
- "Service updates can interrupt active calls. Affected callers must dial
  again to reconnect."
- **"The WebSocket adapter cannot convert a SIP caller's audio to PCM."** The
  adapter decodes Opus only, and a SIP caller publishes G.711. Cloudflare's
  advice is to subscribe over WebRTC and decode G.711 in the application.

The last point is the one that blocks the native route. The caller's voice
can reach only something that speaks WebRTC. A Durable Object does not.

## 4. Four ways to combine the parts

### 4.1 Native agent with Cloudflare SIP

A `cloudflare` handler. One Durable Object per call runs the agent. Calls
arrive by Cloudflare SIP.

Blocked for phone calls by the G.711 gap. A workaround is a relay with a
WebRTC stack that subscribes to the caller and passes PCM on. Cloudflare
Containers can run one: its cloud gaming blueprint runs a native WebRTC
publisher in a Container. That adds a per-call container and a hop, and still
leaves every limit in section 3.

### 4.2 Native agent, other ways in

The same Durable Object worker, fed by:

- **Browsers**, through the SFU and its WebSocket adapters. Browser audio is
  Opus, so the adapter works. This is what Cloudflare's own examples do.
- **`sipbridge`**. It already dials a WebSocket to the worker for each call,
  carries 16 kHz audio in Pipecat protobuf frames, puts the SIP headers on the
  WebSocket request and takes call control over REST
  ([sipbridge-integration.md](sipbridge-integration.md)). A Durable Object can
  be the other end. SIP stays ours, so transfers, DTMF and headers remain
  possible. The `sipbridge` REST port would have to be reachable from
  Cloudflare.
- **Cloudflare SIP**, later, if the G.711 gap is closed.

This is a third worker implementation. It is workable today and does not
depend on the SIP beta.

### 4.3 Cloudflare SIP as a gateway of the Pipecat worker

The Pipecat worker treats SIP termination as a swappable part
(`agents/pipecat/pipecat_aplisay/sip_gateway/`): `daily`, `freeswitch`,
`voiceblender` and `sipbridge` today. Cloudflare would be a fifth, shaped like
`daily`: a hosted SIP edge with documented gaps.

- The worker is the WebRTC peer. It subscribes to the caller's G.711 track and
  publishes the agent's track. `aiortc`, which the worker already carries for
  browser calls, speaks G.711 and Opus.
- A webhook route verifies the signature, finds the agent, reserves the
  concurrency slot and accepts or rejects the call.
- The agent stack above the gateway does not change, so every `pipecat:` model
  works.
- The gateway raises "not supported" for transfer, DTMF and originate, as
  `daily` does for consultative transfer.

The gain for a self-hoster: phone calls from a Twilio or Telnyx number with no
SIP gateway to run, no public IP address for media and no open UDP range. The
worker opens its media connection outwards. It still needs a public HTTPS
address for the webhook. [telephony-routes.md](self-hosting/telephony-routes.md)
lists a public IP address, host networking and open SIP and UDP ports as what
all three existing routes need.

This is not a new handler. It is the cheapest use of the new SIP support, and
it proves the SIP side for the native route.

### 4.4 Media relay to a provider

An SFU session can have a model provider as its WebRTC peer. Cloudflare has an
example that relays a track to OpenAI Realtime. The caller's track would go to
OpenAI and OpenAI's track into the caller's mix, with no media in our code and
tool calls on a side channel.

Not recommended. It serves one provider. Cloudflare marks its own example
"Legacy". Whether OpenAI's WebRTC endpoint accepts G.711 is not verified.
OpenAI already has its own SIP endpoint, which makes Cloudflare a detour.

## 5. Models

### 5.1 Native route

The pipeline runs in the Durable Object, so a stage can be anything a Worker
can reach over HTTPS or a WebSocket.

| Stage | Available without new code | Would need a provider class from us |
|---|---|---|
| Language model | Workers AI open models (`@cf/…`): Llama 3.3 70B, Llama 4 Scout, gpt-oss 120B and 20B, DeepSeek V4.1 Flash, GLM 5.3 and 4.7 Flash, Qwen 3.8, Gemma 4, Mistral Small 3.1, Granite 4.0, and PhoneLLM, which is tuned for voice agents. Hosted models through the same binding with Cloudflare billing or our own keys: `openai/…`, `anthropic/…`, `google/…` | None. Any provider with an AI SDK package |
| Speech-to-text | Deepgram Flux and Nova-3 on Workers AI. Deepgram direct. AssemblyAI. Telnyx | Others |
| Text-to-speech | Deepgram Aura-1 and Aura-2 (English, Spanish) on Workers AI. ElevenLabs. Telnyx | Cartesia, Neuphonic, Google, OpenAI, custom voices |
| Turn detection | By the speech-to-text model (Flux end-of-turn). `smart-turn-v2` is on Workers AI | Local Silero VAD is not available in a Worker |

So the rows we could offer first are **pipeline rows**:

- The language models we already list on Pipecat pipelines, through
  Cloudflare's catalogue or our own keys: `openai/gpt-6-luna`, the Gemini 4
  family, `claude-haiku-5-5`, `claude-fable-5-2`. The Grok rows are not
  verified in Cloudflare's catalogue.
- Open-weight models on Workers AI. No voice runtime of ours offers those
  today. Which of them call functions reliably is not verified.
- With Workers AI alone, a pipeline needs no provider key: Flux, an open
  model and Aura.

**Speech-to-speech rows are not available** without new work. `withVoice` has
no realtime model path and Workers AI has no speech-to-speech model. Each
provider (OpenAI Realtime, GPT-Live, Gemini Live, Ultravox, Grok voice,
ElevenLabs Agents) would be a WebSocket bridge we write and maintain. The
LiveKit plugins and Pipecat services give us those today.

Voices: the Deepgram and ElevenLabs catalogues in `lib/voices/` already cover
Aura and ElevenLabs.

### 5.2 Gateway route

Every row of `lib/models/pipecat.js`, realtime and pipeline, unchanged.

## 6. Functionality

"Today" means both workers unless a runtime is named. "Port" means the logic
is ours and would be written again for a Durable Object.

| Function | Today | Native route | Gateway route |
|---|---|---|---|
| Browser call (`join`) | Yes | Yes, SFU and adapters | Unchanged, Pipecat's own |
| Inbound phone call | Yes | By `sipbridge` or Twilio. By Cloudflare SIP only when the G.711 gap closes | Yes |
| Calls from a registration | Yes | By `sipbridge` | Only forwarded by our B2BUA, without headers |
| Originate | Yes | By `sipbridge` only | No |
| Transfer: REFER, bridged, consultative | Yes | By `sipbridge` only | No |
| Hand-back to an agent by keypad | Yes | By `sipbridge` only | No |
| DTMF in, `send_dtmf` | Yes | By `sipbridge` only | No |
| `aplisay.sipHeaders`, caller name | Yes | By `sipbridge` | No headers. Caller name not verified |
| SRTP | LiveKit, and Pipecat on `voiceblender` | Not on `sipbridge` | No |
| `hangup` | Yes | Yes | Yes, with the beta's known issue |
| Busy on the concurrency limit | Yes | Yes | Yes, `/reject` |
| REST functions, parameter sources, chaining, redaction | Yes | Port. `lib/function-handler.js` is plain JavaScript, but its imports must be made to bundle for Workers | Unchanged |
| MCP servers | Pipecat | Yes. The Agents SDK has an MCP client | Unchanged |
| `subagent`, `transfer_agent`, `delegate` | Yes | Port | Unchanged |
| Uninterruptible greeting | Yes | Port. `speak()` exists, the suppression does not | Unchanged |
| Barge-in | Yes | Yes, from the speech-to-text model's speech-start | Unchanged |
| Speech-to-speech models, external TTS on them | Yes | No (section 5.1) | Unchanged |
| Recording, encrypted, to GCS | Yes | Port. Ogg encoding in a Worker needs WebAssembly | Unchanged, the worker taps its own audio |
| Auxiliary and output STT | Yes | Possible later | Unchanged |
| Background audio, confidence tone | Yes | Port, mixed in the Durable Object | Unchanged |
| Usage, transaction logs, invocation logs, call hooks | Yes | Port, over the same `/api/agent-db` callbacks | Unchanged |
| `maxDuration`, longest call | Yes | Port, with Durable Object alarms | Unchanged |
| Fallback model and agent | Yes | Port | Unchanged |
| `fallback.number` | Yes | By `sipbridge` only | No |

For scale: the LiveKit worker is about 21,000 lines of TypeScript and the
Pipecat worker about 28,000 lines of Python. A native worker at parity is a
third of that kind. A first version would cover far less.

## 7. What a native handler changes here

Server side, the handler contract is met without changing the base class:

- `lib/handlers/cloudflare.js`: `name = 'cloudflare'`, `hasWebRTC = true`,
  `hasDynamicMetadata = true`, and the phone, transfer, DTMF and STT audit
  flags `false` until each exists. `join()` returns `{ cloudflare: {…} }`.
  `outbound()` exists and refuses.
- `lib/models/cloudflare.js`: the rows. `Handler.parseName` splits at the
  first `/`, so `cloudflare:workers-ai/@cf/meta/llama-4-scout-17b-16e-instruct`
  parses.
- `lib/handlers/index.js`: the import list and `HANDLER_NAMES`. For phone
  numbers also `TELEPHONY_HANDLER_NAMES` and the `handler` enum in
  `lib/database.js`, which is a schema step.
- `api/api-doc.yaml`: the handler enums, and the webhook route if the API
  server takes the SIP webhook.
- `config/env.schema.json`: the worker address and the dispatch and join
  secrets, then `yarn env:generate`.
- `agents/cloudflare/`: a TypeScript Worker deployed with `wrangler`.

Points that are new for us:

- **The worker runs only on Cloudflare.** The contract says a worker must be
  "containerised and capable of running anywhere" (2.2). A Durable Object
  worker is neither. That is a decision, not a detail.
- **The API server must be reachable from Cloudflare** over public HTTPS for
  the `/api/agent-db` callbacks, with `SHARED_API_TOKEN` held as a Worker
  secret.
- **Deploys.** After a deploy, an active Durable Object keeps its old code
  until `max_delay` passes, then resets. The default is 300 seconds and the
  most is 86,400. A call is one active object, so `max_delay` must exceed the
  longest call, or a deploy cuts calls off. Cloudflare calls the deferral
  best effort.
- **Where audio and inference run.** Signalling goes to the Cloudflare site
  nearest the carrier, not the caller. Where Workers AI runs an inference was
  not checked. Cloudflare states that Workers AI keeps no inputs or outputs
  after a request and trains on none. This matters for customers with location
  requirements.
- **Tests.** The suite refuses TCP connections to other machines, so the
  Cloudflare API and Workers AI need stand-ins, as the vendors have today.

## 8. Recommendation and plan

Do not start a full `cloudflare` handler for phone calls now. The SIP beta
cannot carry our phone features, and the one feature it would add, an agent in
a Durable Object answering a phone, does not work yet.

Each step below ends at a gate. Stop at any of them.

**Step 0. Two spikes, a few days each. Needs a Cloudflare account and a Twilio
or Telnyx number.**

- *SIP spike.* Route a number to an SFU app. Answer from a script. Measure the
  time from INVITE to answer and the audio delay. Check what `sipFrom` holds,
  that `;destination=` can carry the called number, whether hangup reaches the
  carrier, what happens to keypad presses, and that the adapter refuses the
  caller's track.
- *Worker spike.* Join a throwaway `aiortc` script to that call as a WebRTC
  peer: hear the caller, speak back.

The scripts for both are in
[agents/pipecat/integration/cloudflare-sip-spike](../agents/pipecat/integration/cloudflare-sip-spike/README.md),
with a results sheet. They have run against a local stand-in only.

Gate: the SIP side behaves as documented and the delay is acceptable.

**Step 1. The gateway route (section 4.3), if phone calls with no gateway to
run are worth having.** Roughly two to three weeks.

1. `sip_gateway/cloudflare_gateway.py`: an SFU API client, the `aiortc`
   session, accept, mix and terminate.
2. A webhook route: signature check, duplicate events, lookup, concurrency,
   accept or reject. On the worker, as `/daily/dialin` is, unless decision 9
   says otherwise.
3. Called number and trunk from `destination`. One SIP configuration per
   trunk.
4. The transfer, DTMF and originate builtins refuse on this gateway.
5. Tests with a stand-in for the SFU API. A page under `docs/self-hosting/`.
6. The environment variables in `config/env.schema.json`.

Gate: real calls on a test number for a week, counting dropped calls.

**Step 2. The native handler, browser first (section 4.2), if a runtime with
nothing to host is worth having.** Roughly four to six weeks for a first
version, far short of parity.

1. `agents/cloudflare/`: `withVoice` in a Durable Object, browser through the
   SFU, the Workers AI pipeline.
2. The handler and model classes of section 7. A browser client for the join
   credentials.
3. Function calling through `lib/function-handler.js`, the `/api/agent-db`
   callbacks, usage and transcripts.
4. `metadata`, `hangup`, `subagent`, `transfer_agent`, greeting,
   `maxDuration`.
5. Phone calls from `sipbridge` over its WebSocket.
6. Later, and each by its own decision: recording, speech-to-speech bridges,
   Cloudflare SIP when it can be heard.

The estimates are rough and were not tested against a prototype.

**Check Cloudflare again when any of these changes**, since each one moves
the answer in section 1:

- the WebSocket adapter decodes G.711, or the SIP leg offers Opus;
- keypad events reach the backend;
- dial-out or REFER arrives;
- SRTP arrives;
- SIP headers are passed to the backend;
- SIP dial-in leaves beta;
- the RealtimeKit agent participant can send and receive audio.

## 9. Decisions needed

1. **What is this for?** (a) Phone calls without running a SIP gateway.
   (b) An agent runtime with nothing to host. (c) Open models and speech on
   Workers AI. (d) Delay or cost. The answer picks the route: (a) is the
   gateway route, (b) and (c) are the native route. For (d) there is no
   evidence yet.
2. **Go, spike only, or wait?** Waiting costs nothing. The triggers are in
   section 8.
3. **Is an inbound-only phone line worth offering?** No transfer, no keypad,
   no originate, no SRTP. If yes, the API must refuse agents that use those
   functions on such a line.
4. **May a worker run only on Cloudflare?** That departs from contract 2.2 and
   from the rule that a self-hoster can run everything here.
5. **Is plain RTP between the carrier and Cloudflare acceptable**, and is
   Cloudflare's choice of site and region acceptable for our customers?
6. **Which carrier route?** Twilio or Telnyx numbers pointed at Cloudflare, or
   our own edge forwarding with TLS and digest authentication. The second is
   work outside this repository.
7. **Whose Cloudflare account and whose model bill?** Cloudflare's billing for
   hosted models, or our own provider keys.
8. **Are speech-to-speech models needed in a first native version?** Each one
   is a port. Without them the native route is pipeline only.
9. **Where does the SIP webhook land?** The API server, which holds the
   database, or the worker, which holds the call.
10. **Who keeps a third worker in step?** Every later feature would then be
    written three times, or marked unsupported on one runtime.

## 10. Sources

Read on 22 December 2026.

- Cloudflare Realtime documentation: [SIP dial-in](https://developers.cloudflare.com/realtime/sfu/features/sip/),
  [SIP API reference](https://developers.cloudflare.com/realtime/sfu/features/sip/api/),
  [SIP provider requirements](https://developers.cloudflare.com/realtime/sfu/features/sip/providers/),
  [SIP webhooks](https://developers.cloudflare.com/realtime/sfu/features/sip/webhooks/),
  [limits](https://developers.cloudflare.com/realtime/sfu/platform/limits/),
  [WebSocket adapter](https://developers.cloudflare.com/realtime/sfu/features/media-transport-adapters/websocket-adapter/),
  [pricing](https://developers.cloudflare.com/realtime/sfu/platform/pricing/),
  [changelog](https://developers.cloudflare.com/realtime/sfu/platform/changelog/),
  [RealtimeKit SIP dial-in](https://developers.cloudflare.com/realtime/realtimekit/sip-dial-in/),
  [agent participant capability matrix](https://developers.cloudflare.com/realtime/realtimekit/agents/capabilities/).
- Cloudflare Agents documentation: [Voice](https://developers.cloudflare.com/agents/agent-class/communication-channels/voice/).
- Workers AI: [documentation index](https://developers.cloudflare.com/workers-ai/llms.txt), for the model catalogue,
  and [data usage](https://developers.cloudflare.com/workers-ai/platform/data-usage/).
- Durable Objects: [code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/).
- Cloudflare blog, 2025: [Cloudflare is the best place to build realtime voice agents](https://blog.cloudflare.com/cloudflare-realtime-voice-ai/),
  for the earlier Realtime Agents product. Found by search, not read in full.
- Source: [cloudflare/agents](https://github.com/cloudflare/agents) at
  `e2cd017` (`packages/agents/src/voice/`, `voice-providers/`,
  `design/voice.md`, `design/rfc-workers-ai-gateway-merge.md`) and
  [cloudflare/realtime-examples](https://github.com/cloudflare/realtime-examples)
  at `128932a` (`sip-phone-room`, `pipecat-voice-agent`, `cloud-gaming`,
  `openai-webrtc-relay`).
- OpenAI: [Realtime API with WebRTC](https://developers.openai.com/api/docs/guides/realtime-webrtc),
  for section 4.4 only.
