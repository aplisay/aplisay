# Cloudflare SIP dial-in: two spikes

Throwaway scripts for step 0 of
[docs/cloudflare-realtime-feasibility.md](../../../../docs/cloudflare-realtime-feasibility.md).
They answer the questions that document could not: how Cloudflare's SIP
dial-in behaves on a real call, and whether the Pipecat worker's WebRTC
library can sit on such a call.

> Status, 22 December 2026: run against the stand-in in this directory only.
> **Never yet run against Cloudflare.** Expect to fix something on the first
> real call. The API shapes come from Cloudflare's published schema.

| Spike | Command | What it does |
|---|---|---|
| 1, the SIP side | `spike.py sip` | Answers calls from a script. Times the answer. Shows what Cloudflare tells the backend about a call. Tries the adapter on the caller's audio. Plays a tone through the adapter. Hangs up |
| 2, the worker side | `spike.py peer` | Joins each call with `aiortc`, at the version the worker locks. Hears the caller, speaks back, listens for keypad tones, measures the round trip |

Each finished call prints one line that starts `RESULT`, with everything
measured, as JSON.

## What you need

- A Cloudflare account and a Realtime SFU app: its app ID and app secret.
  Create one in the dashboard under **Realtime > Serverless SFU**, or with
  `npx cf realtime sfu apps create --name sip-spike`.
- A phone number at a carrier Cloudflare documents: Twilio Programmable Voice
  on a paid account, or Telnyx with TeXML. Twilio trial accounts and Twilio
  Elastic SIP Trunking do not work.
- A public HTTPS address for port 8787 of this machine, which must also carry
  WebSockets. `cloudflared tunnel --url http://localhost:8787` gives one with
  no set-up.
- `uv`, and for spike 2 a network that lets UDP out.
- A phone to call from.

The carrier charges for the calls. Cloudflare's free allowance covers the
rest.

## Set up

Run everything from `agents/pipecat`, so the scripts use the worker's locked
libraries:

```bash
cd agents/pipecat
alias spike='uv run --frozen -p 3.14 python integration/cloudflare-sip-spike/spike.py'
export CF_SFU_APP_ID=...        # the SFU app
export CF_SFU_APP_SECRET=...    # keep it out of your shell history
```

1. Start the tunnel and note its `https://` address.

   ```bash
   cloudflared tunnel --url http://localhost:8787
   ```

2. Make the SIP address. This saves the address, its password and the webhook
   signing secret in `~/.config/aplisay/cloudflare-sip-spike.json`, readable
   by you only.

   ```bash
   spike setup --public-url https://<your-tunnel>.trycloudflare.com
   ```

3. Route the number. For Twilio, paste what this prints into a TwiML Bin and
   set the number's **A call comes in** to that bin. It holds the SIP
   password.

   ```bash
   spike twiml --destination 442079460000
   ```

   `--destination` is optional. It tests whether a value can ride in the SIP
   address to the backend, which is how a gateway would learn the called
   number and trunk. Cloudflare's guides:
   [Twilio](https://developers.cloudflare.com/realtime/sfu/features/sip/twilio/),
   [Telnyx](https://developers.cloudflare.com/realtime/sfu/features/sip/telnyx/).

A quick tunnel gets a new address each time it starts. Run `spike setup`
again with the new address: it moves the webhook and keeps the SIP address
and password, so the carrier's route stays valid.

## Spike 1: the SIP side

Start one of these, call the number, and read the `RESULT` line.

```bash
spike sip                                # answer in silence, caller hangs up
spike sip --hangup-after 10              # the script ends the call: does the phone drop?
spike sip --answer-delay 10              # does the caller hear ringing until the answer?
spike sip --answer-delay 35              # no answer in 30 s: what does the caller get?
spike sip --reject 486                   # decline: what does the carrier report?
spike sip --tone                         # a tone to the caller through the WebSocket adapter
spike sip --probe-adapter                # ask the adapter for the caller's audio
spike sip --accept-first                 # answer before reading who is calling
```

`--tone` is how a Durable Object would speak. `--probe-adapter` is how it
would listen, and is the request Cloudflare documents as not working. If the
probe reports audio, the known issue is fixed and the answer in the
feasibility document changes.

## Spike 2: the worker side

```bash
spike peer                               # a beep, then the caller hears their own voice back
spike peer --mode ping                   # measure the round trip (see below)
spike peer --mode tone                   # a steady tone
spike peer --play greeting.wav           # any audio file, on a loop
spike peer --publish-codec PCMA          # publish G.711, not Opus
spike peer --record ./recordings         # keep the caller's audio as WAV
spike peer --hangup-after 20
```

The script publishes its track before any call, so answering does not wait
for WebRTC. On a call it accepts with that track as what the caller hears,
then subscribes to the caller's track.

**Round trip.** `--mode ping` sends a 60 ms tone every two seconds and times
its return in the caller's audio. A handset returns nothing. Put the phone on
loudspeaker in a quiet room, so its microphone picks the tone up. The number
then includes the phone's own delay.

At least 80 ms of any reading is the script's own: `aiortc` holds four
packets, 80 ms, in its receive buffer before it plays any. The worker uses the
same library and would add the same. Against the stand-in on one machine,
with two such buffers in the path, the round trip reads 175 ms publishing
G.711 and 200 ms publishing Opus.

**Keypad.** Press keys during a call. Cloudflare says it passes no keypad
events to the backend. The script looks for the tones in the audio and
reports them as `dtmfInAudio`. Whether they are there depends on the carrier.

## Results sheet

| # | Question | Where the answer is | Answer |
|---|---|---|---|
| 1 | Does the carrier's call reach the backend at all? | `webhook: sip.incoming_call` in the log | |
| 2 | How long from INVITE to answer? | `inviteToAnswerMs`, by Cloudflare's clock. Its parts: `stateLookupHttpMs`, `acceptHttpMs`, `webhookToAcceptedMs` | |
| 3 | How late do webhooks arrive? | `events[].lagMs`. Needs this machine's clock to be right | |
| 4 | What is in `sipFrom`? The number's format, a display name? | `sipFrom` | |
| 5 | What is in `sipTo`? The dialled number or the Cloudflare user name? | `sipTo` | |
| 6 | Does `;destination=` arrive, in the webhook and in the call state? | `destinationInWebhook`, `destination` | |
| 7 | Can the carrier fill `destination` per call? The value may not hold `+` | Edit the TwiML by hand, for example with `{{To}}`, and call | |
| 8 | Does the caller hear ringing until the answer? | `--answer-delay 10`, by ear | |
| 9 | What happens with no answer in 30 seconds? | `--answer-delay 35`: `terminatedReason`, and by ear | |
| 10 | What does a decline look like at the carrier? | `--reject 486`: `rejectHttpStatus`, and the carrier's call log | |
| 11 | Does ending the call from the backend drop the phone? | `--hangup-after 10`: `terminateHttpStatus`, and by ear | |
| 12 | Does `sip.call_ended` always arrive when the caller hangs up? | `endedReason`. `endedEventMissing` appears if it did not | |
| 13 | Does the adapter refuse the caller's audio? | `sip --probe-adapter`: `adapterProbe` | |
| 14 | Can the adapter speak to the caller? | `sip --tone`, by ear. `mixHttpMs` | |
| 15 | Does `aiortc` connect to the SFU, publish and subscribe? | `peer`: the log lines `publishing as` and `receiving the caller as` | |
| 16 | Which codec is the caller's track? Is `telephone-event` offered? | `callerTrackOffered`, `callerTrackOffersTelephoneEvent` | |
| 17 | How long from the answer to the caller's first audio? | `acceptToSubscribedMs`, `acceptToFirstAudioMs` | |
| 18 | How does it sound in each direction? | `peer`, by ear. `--record` | |
| 19 | What is the round trip delay? | `peer --mode ping`: `pingRoundTripMs` | |
| 20 | Do keypad presses reach the backend in any form? | `dtmfInAudio`, `unlistedEvents` | |
| 21 | Loss and jitter? | `receiverStats`, `publisherStats`. `roundTripTime` is the network's, to the SFU | |
| 22 | Does publishing G.711 change delay or quality? | `peer --publish-codec PCMA` against the default | |
| 23 | Does a long call stay up? | Leave one up for ten minutes | |

The gate in the feasibility document: the SIP side behaves as documented, and
the delay is acceptable.

## Dry run, with no Cloudflare account

`fake_sfu.py` stands in for the Cloudflare API and plays the caller. It keys
"42", then plays back whatever is in its mix. It proves these scripts, not
Cloudflare. Its error for the adapter probe is made up, because Cloudflare
does not document the real one.

```bash
# terminal 1
uv run --frozen -p 3.14 python integration/cloudflare-sip-spike/fake_sfu.py --call-after 3 --hangup-after 9

# terminal 2
export CF_SFU_APP_ID=fakeapp CF_SFU_APP_SECRET=fake-secret
export CF_SFU_API_BASE=http://127.0.0.1:9777/v1/apps
export CF_SIP_SPIKE_STATE=/tmp/cloudflare-sip-spike-dry-run.json
spike setup --public-url http://127.0.0.1:8787
spike peer --stun none --mode ping --calls 1
```

`curl -X POST 'http://127.0.0.1:9777/_test/call?destination=test'` places a
call by hand.

## Clean up

```bash
spike teardown        # deletes the SIP address and the saved file
```

Then remove the route at the carrier, delete the SFU app if it was made for
this, and delete any recordings.

## Things to know

- The saved file holds the SIP password and the signing secret. `spike twiml`
  prints the password. `RESULT` lines hold the caller's number. Recordings
  hold a voice. Treat all four accordingly.
- Do not point a number that real callers use at this.
- One call at a time. A second call is declined with 486, which also shows a
  decline working.
- `events[].lagMs` compares Cloudflare's clock with this machine's.
  `inviteToAnswerMs` uses Cloudflare's clock at both ends and does not depend
  on ours.
- Audio between the carrier and Cloudflare is not encrypted. That is a limit
  of the beta.

## Files

| File | What |
|---|---|
| `spike.py` | The commands, the webhook, the call flow |
| `peer.py` | Spike 2: the two `aiortc` connections and what they play and hear |
| `cfsfu.py` | The API client, the webhook signature, the adapter's packet format |
| `rtc.py` | `aiortc` helpers shared with the stand-in |
| `tones.py` | Tones, and the detectors for keypad tones and the ping |
| `fake_sfu.py` | The stand-in |
