# Outbound call authorisation

Every path that puts a call *out* of the platform — the originate API, a blind or
consultative `transfer`, a WebRTC bridge leg, an agent's last-resort
`fallback.number` — passes through one policy: **`lib/outbound-authorisation.js`**.

There is exactly one implementation. The workers do not carry their own copy: the
LiveKit and Pipecat workers call `POST /api/agent-db/outbound-authorisation` (an
internal, `x-shared-token` route) and treat any failure to reach it as a refusal.

## Why the agent's own filter cannot be the whole story

`agents.options.outboundCallFilter` is a **tenant-controlled** value. It is a good
tool for an agent author who wants to pin their agent to a handful of numbers, and
that is exactly how it is documented in [call-transfers.md](call-transfers.md).

It is not a control the *operator* can rely on, because the person who writes the
filter is the person we would be protecting ourselves from. An agent whose filter
is `^\+?\d+$` — or an agent with a narrow filter whose destination arrives from a
CRM field an attacker can write — can dial international premium-rate and
revenue-share ranges. When that call leaves on one of **our** carrier trunks, we
pay the carrier. That is the classic toll-fraud monetisation path, and it can run
up five figures in a day.

So the policy splits on one question: **whose minutes are at risk?**

## A destination is a phone number

Before either case, the destination must be a phone number: an optional `+` and
up to 20 digits, with spaces, `-`, `.` and brackets allowed between them. Anything
else, such as a `sip:` or `tel:` address, is refused with `invalid_destination`,
whatever trunk the leg would leave by and whatever the agent's filter says.

An allowed decision carries `dial`: the destination with the spaces, `-`, `.` and
brackets removed. The originate route sends that to the worker, and both workers
dial it on every transfer path and for `fallback.number`, never the text they were
given. The digits are not put in E.164 form, so a national number or a short
extension on a customer's own PBX is dialled as it was written. An API server that
returns no `dial` is older than the workers: the workers then clean the number by
the same rule (`lib/dial-number.js`, and its copy `pipecat_aplisay/dial_number.py`,
both tested against `tests/fixtures/dial-numbers.json`), and refuse it if it is not
a phone number.

## The two cases

### 1. Not our carrier — the agent's filter is authoritative

A leg that egresses a **registration B2BUA** (the customer's own PBX), a BYO
trunk, or any trunk not flagged `chargeable` costs us nothing. Behaviour here is
unchanged from before this policy existed:

* `options.outboundCallFilter` if the agent sets one;
* otherwise the historical default: a UK geographic, non-geographic or mobile
  number in any of the accepted dialled forms, without 070 and 076 but with
  07624 (`^(\+44|44|0)(?!70|76(?!24))[1237]\d{6,15}$`). See [Narrowings](#narrowings).

### Whose trunk it is

`Trunk.chargeable` says whose a trunk is. The trunk routes show it as `owner`.

| `chargeable` | `owner` | Meaning |
|---|---|---|
| `true` | `platform` | One of our carrier trunks: case 2 below |
| `false` | `customer` | A customer's own trunk, or a registration trunk: case 1 |
| `null` | `null` | Nobody has said |

Only an operator sets it: `tools/agent-admin.js add-trunk --trunk <id> --owner
platform|customer` makes a trunk and must be told whose it is,
`set-trunk-owner` changes it, and `unmarked-trunks` lists the trunks with no
owner. The trunk routes take `owner` too. `chargeable: false` on those routes
never marks a trunk as a customer's: on a platform trunk it clears the owner,
and on any other trunk it changes nothing.

A trunk with no owner gets case 1, as before, and an agent call on it logs a
warning that names the trunk, at most once a day for each trunk. A phone
system call out on it is refused with `trunk_not_marked`. An emergency call is
always placed.

Schema 86 lets the column hold `null`. The upgrade turns each `false` that is
not a registration trunk into `null`, because nobody said it was a customer's
own. Until the upgrade has run and the API server has restarted, `false` reads
as "not said", and `owner: customer` is refused with 503
`trunk_owner_not_ready`.

### 2. Our chargeable carrier trunk — the operator's policy is authoritative

A leg that egresses a trunk with `Trunk.chargeable = true` is carried at our cost
(this is the same flag that drives destination billing — see
[implementation/rate-cards-STATUS.md](implementation/rate-cards-STATUS.md)). The
destination must satisfy **all** of:

| # | Gate | Source |
|---|------|--------|
| a | `Trunk.outboundCallFilter`: the operator's allow-pattern, applied to the canonical `+E.164` destination. Unset ⇒ UK geographic/mobile without 070 and 076 but with 07624: `^\+44(?!70|76(?!24))[1237]\d{8,9}$` | operator (superAdmin) |
| b | **Rateable** — the destination longest-prefix-matches a prefix in the tariff named by the `destination` line of the rate card in force for this org/user | operator (rate cards + tariffs) |
| c | `options.outboundCallFilter`, when the agent sets one | tenant — **narrows only** |
| d | The organisation's outbound policy, for an organisation with the phone system. See below | the organisation's admin, within the brand's ceiling |

(c) can only ever remove destinations that (a) and (b) already permit. A wide-open
agent filter buys nothing on a chargeable trunk.

Gate (b) is deliberately the same resolution the costing engine performs at call
end (`costUsageRow` → per-user rate override, then the organisation's, then the
covering rate card, its `destination` line, the effective tariff, longest-prefix
match). **If we cannot price the call, we do not carry it** — which also means a
destination cannot be dialled before it has been added to the tariff deck.

## Which trunk a leg is judged on

An agent's call out, and the outside leg of an agent's transfer, is judged on the
trunk that carries it. That is the trunk the worker names to the SBC in the
`X-Aplisay-Trunk` header, and the SBC routes the leg by it:

* a call out (`originate`): the trunk of the number the call shows;
* a transfer from a phone call: the trunk the call itself is on;
* a transfer from a browser call: the trunk of the number the transfer shows.

The same trunk is recorded on the leg's call record (`outboundTrunkId`). The leg
is charged by destination only when that trunk is flagged `chargeable`. So the
trunk that is judged, the trunk that carries the leg and the trunk that is charged
are one trunk. A leg through a registration is case 1 and records no trunk.

The bridged part of a transfer has a call record of its own
(`telephony:bridged-call`). On both workers it holds the leg to the transfer
target: the number the leg shows as its caller number, the target as its called
number, and the trunk the leg is dialled on.

One leg records no trunk yet: on the Pipecat worker, the outside leg of a
transfer from a phone call. It is judged as above, but it has no destination
charge.

The outside leg of a phone system call is dialled by call control on the trunk
this policy answers. For that leg only, the trunk in `APLISAY_OUTBOUND_TRUNK_ID`,
when set, is tried before the trunk of the number shown, and the first of the two
flagged `chargeable` is used.

## The organisation's outbound policy

An organisation with the phone system capability has its own outbound policy
(`lib/outbound-policy.js`). It is gate (d), so it applies to every outside leg on
our chargeable trunks: phones, agent transfers and the originate API. It does not
apply on a trunk we do not pay for, or to an organisation without the phone system.
One limit reaches one more kind of leg. With `PBX_HELD_NUMBERS_STAY_INSIDE` set,
a phone system leg that stays inside the platform counts in `callsPerMinute`
([a number the platform holds](#a-number-the-platform-holds)).

| Part | Default |
|---|---|
| Destination classes, below | The first three open, the rest closed. A UK number in no class, such as 05, is refused |
| `callsInProgress`: outside calls in progress at once. Calls inside the organisation do not count | The ceiling |
| `callsPerMinute`: outside calls started in any 60 seconds. With `PBX_HELD_NUMBERS_STAY_INSIDE` set, a phone system call to a number the platform holds counts too | The ceiling |
| `spendPerDayMicros`, `spendPerMonthMicros`: what outside calls cost, in micros of a pound, by the local day and month. See "Spend" below: they do not yet move for phone system calls | The ceiling |
| `hours`: the days and times outside calls may be made, in a time zone | None: any time |

| Class | Numbers |
|---|---|
| `ukLandline` | 01, 02, 03, including Reading's 0118 |
| `ukMobile` | 07, without 070 and 076 |
| `freephone` | 0800, 0808 |
| `service` | 084, 087 |
| `premium` | 09, directory enquiries (the six digits 118xxx), 070 personal numbers, 076 pagers |
| `crownDependencies` | The area codes 01481 (Guernsey), 01534 (Jersey) and 01624 (Isle of Man), and the 07 blocks Ofcom lists as allocated to the islands' providers, which include the Isle of Man's 07624. The list is from Ofcom's number file of 18 November 2026, in `lib/outbound-policy.js` |
| `international` | Any number outside +44 |

**The ceiling.** Each brand has a ceiling, `outboundCeiling` on
`PUT /api/brands/{brandId}` (platform operator only). An organisation's admin or
owner sets the policy with `PUT /api/organisations/{id}/outbound-policy`, and a
value wider than the ceiling is refused with `above_ceiling`. A brand with no
ceiling, and each field a brand leaves out, takes the platform's: the three
default classes, 10 calls in progress, 10 calls a minute, £50 a day and £500 a
month. There is no "no ceiling". If a brand lowers its ceiling, the lower value
applies at once.

`GET /api/organisations/{id}/outbound-policy` shows the policy, the ceiling,
what applies (`effective`), what the limits count now (`usage`) and today's
refusals by code (`notices`). If a stored hours rule no longer checks, every
outside call is refused: `effective.hoursValid` is then false and
`effective.hours` shows the rule as stored.

**Is calling out blocked now?** `GET /api/organisations/{id}/outbound-policy/now`
says whether an outside call would be refused at this moment, whatever number
is dialled, and lists every reason that applies, for a banner. `notices` lists
today's refusals, which do not always mean calls are refused now.

```json
{ "blocked": true, "numbersStopped": true, "at": "2026-11-27T15:04:05.000Z",
  "reasons": [{ "code": "emergency_record_rejected", "message": "Phone system calls that show these numbers are refused until their emergency address record is corrected. 999 and 112 still go out.",
                "scope": "numbers", "state": "rejected", "numbers": ["442079460001"], "count": 1, "total": 3 },
              { "code": "daily_spend_limit", "message": "Today's spend on outside calls has reached its limit.", "scope": "all",
                "limit": "spendPerDayMicros", "value": 50000000, "current": 50120000, "until": "2026-11-28T00:00:00.000Z" }] }
```

Each reason has a `scope`. `all` means every outside call is refused.
`numbers` means only phone system calls that show the numbers the reason names
are refused. Calls that show the organisation's other numbers still go out, and
so do an agent's calls, which do not say which number they show. `blocked` is
true when a reason has scope `all`, and `numbersStopped` is true when a reason
has scope `numbers`. So a page should show the reasons whenever the list is not
empty, and use `blocked` to say whether any call can go out.

Whoever may read the policy (`organisation:read` on the organisation) gets the
whole answer. Anyone else of the organisation who has `phone:read`, such as a
member, gets only `blocked`, `numbersStopped` and `at`:

```json
{ "blocked": false, "numbersStopped": true, "at": "2026-11-27T15:04:05.000Z" }
```

That is enough for a page to say "outside calls are blocked" or "some of your
numbers cannot call out", with no reasons, numbers, counts or spend. Anyone of
another organisation without `organisation:read` there gets 403, as does a
reader with neither permission.

The reasons, in the order a call meets them: `organisation_deactivated` and
`charge_unpaid` (the phones make no calls but to 999 and 112),
`emergency_record_rejected` (scope `numbers`, below), `balance_empty`,
`destination_class` (only when the policy opens no class at all),
`outside_hours`, then each limit reached: `calls_in_progress_limit`,
`calls_per_minute_limit`, `daily_spend_limit` and `monthly_spend_limit`. A limit
reason has the policy field (`limit`), its value and what it counts now, and a
spend limit has `until`, the end of its day or month in the policy's time zone.
`outbound_policy_unavailable` means a count could not be read. A number of a
class the policy closes is refused too, and is not a reason here.

`emergency_record_rejected` is listed when any of the organisation's numbers
has an emergency address record in a state that stops calls out that show it
([below](#a-number-whose-emergency-address-record-was-rejected)). It has the `state`, the `numbers` in
that state (sorted, at most 20, as the phone number routes show them), `count`,
how many numbers are in that state, and `total`, how many numbers the
organisation has. With `count` and `total` a page can say "1 of your 3 numbers"
or "all your numbers". Each state that stops calls gives one reason. Today
that is `rejected` only.

When `count` equals `total`, no phone system call can go out to an outside
number, apart from 999 and 112. `blocked` is still false then, because an
agent's call does not say which number it shows, and still goes out.

The answer is worked out with the same counts and spend as a call, and writes
no decision. Each API server keeps an organisation's answer for 15 seconds, and
forgets it when the policy is changed through that server. So a change made
elsewhere, a top-up, a call that ends, or a change to a number's emergency
address record can take up to 15 seconds to show.

**What it counts.** For each organisation, the two counts and the write of the
decision are one step under a lock, so calls decided at the same moment cannot
all pass a limit. The decision takes its time from the database once it holds
the lock, so decisions are stamped in the order they were made, whichever API
server made them. A decision that waits more than a second for the lock is
refused with `outbound_policy_unavailable`. A refusal by destination class or
by hours is written without the lock, and the spend is read before it.

A call is in progress from the decision that allowed it. Until the call has a
row, the decision holds its place, for up to two minutes. A phone system leg
has a row once the network answers it. When call control reports that an
outside leg was not answered, was cancelled, or could not be dialled
(`leg_not_answered`, or `leg_skipped` with `dial_failed`), the place is given
back at once. So a call that rings five mobiles holds one place once one has
answered and the others have stopped ringing. A leg of an agent's call has no
such report: its place is held until its call row is written, or for the two
minutes. Decisions are matched to call rows by trunk and by the last nine
digits of the number, one row to one decision, so a quick redial of the same
number holds its own place.

After that the live call row, on a chargeable trunk, holds the place until the
call ends. A row older than four hours is not counted, so a call record left
open by a lost write does not hold a place for good. Calls a minute counts the
allowed decisions of the last 60 seconds, answered or not. A leg kept inside
the platform has an allowed decision too ([below](#a-number-the-platform-holds)), so it
counts here. It never holds a place among the calls in progress.

**Spend.** Spend is read through `lib/outbound-spend.js`. It counts the costed
usage rows of finished calls that carry a destination charge: an agent's leg
or a phone system leg out on a trunk flagged `chargeable`
([billing](billing-calls-from-usage.md#the-phone-system)). Monthly extension
charges, recording and transcription do not count. A call in progress is not
counted until it ends and is costed.

**An empty balance.** Once the schema 79 upgrade has run and the API server
has restarted, when the organisation's credit balance is at zero or below,
every outside call on a chargeable trunk is refused with `balance_empty`, its
agents' calls as well as its phones'. Calls in, calls between extensions and
emergency calls go on. An organisation whose balance is not tracked is never
refused for it.

**Phone system legs and the trunk.** A leg that call control places passes
this policy only on a trunk flagged `chargeable`, like any other leg. The one
exception is a leg that stays inside the platform: it names no trunk, and it
counts in the calls a minute. A leg on a trunk that is not marked as the
platform's or a customer's own ([whose trunk it is](#whose-trunk-it-is)) is
refused with `trunk_not_marked`. An emergency call never is.
`yarn doctor` lists such trunks, and the server logs them when it starts.

**The notice.** Each decision is written to `outbound_events`. The first refusal
by a limit on a day for an organisation sends one `outboundLimitReached` event
to the organisation's billing callback (`billingConfig.callbackUrl`), signed
with its `hashKey` over `hashKey|organisationId|outboundLimitReached|code|day`.
One notice a day covers every limit. If the send fails, it is tried again by
the first refusal by a limit after a minute, then after 2, 4 and 8 minutes, and
so on up to an hour between tries, until it is sent or the day ends. The front
end sends the email to the organisation's admins. Decisions are kept for 40
days.

**The callback without the balance events.** The same callback gets the
`balanceLow` and `balanceNegative` events. A billing service that bills an
organisation some other way, and does not want those events, sets
`billingConfig.balanceEvents` to `false` (`PATCH
/organisations/{organisationId}/billing`). The notice above is still sent. The
field is true when absent, a PATCH that leaves it out keeps the stored value,
and every read returns it. A client should read it back after a change: a
server older than the field drops it without an error.

**It fails closed.** If the policy cannot be read, or a count cannot be made, or
the decision cannot be written, or the decision cannot take the organisation's
lock within a second, the call is refused with `outbound_policy_unavailable`.

**Deploying it.** The policy needs the schema 77 upgrade
(`tools/agent-admin.js upgrade-db`) and then a restart of the API server, which
reads the schema at start. Until both are done, every outside call on our
chargeable trunks of an organisation with the phone system is refused with
`outbound_policy_not_ready`: its agents' calls as well as its phones'. The
policy route answers 503. Run the upgrade and the restart together with the
deploy.

## The number a call shows

Each call out names a number, and the organisation must hold that number. The rule is applied where the number is chosen.

- **A call an agent places.** `callerId` on `POST /listener/{id}/originate` is a number of the caller's organisation, a pool number assigned to one of its listeners, or the id of one of its registrations. Anything else is answered `404`, before the destination is judged. The number or registration must also be enabled for outbound calling (`outbound`), or the answer is `400`.
- **A phone system call.** Call control names a number on each outside leg (`presentNumber` on `POST /agent-db/pbx/outbound-authorisation`). The organisation must have a phone number row for that number, and the row must be on the trunk the leg leaves by or on a trunk flagged `chargeable`. Otherwise the leg is refused with `caller_id_not_owned`, before the destination is judged. The row must also be enabled for outbound calling (`outbound`), or the leg is refused with `caller_id_outbound_off`. A pool number is not the organisation's. For a leg placed from a line, the organisation is the line's own, whatever the request names.

Which trunk the row must be on, for a leg that leaves by a trunk:

- **A trunk flagged `chargeable`.** The number may be shown on any leg.
- **A registration trunk.** A leg that names the number leaves by that trunk, so the number is shown.
- **Any other trunk.** The number is shown only on a leg that leaves by that trunk. A leg leaves by the default trunk (`APLISAY_OUTBOUND_TRUNK_ID`) when one is set, so where the default is another trunk the leg is refused. With no default trunk the leg leaves by the number's own trunk.
- **No trunk.** The number is not shown.

Which number call control names for a leg:

- **A call a line places.** The number the line shows (`from.presentNumber` in the plan). The leg shows that number.
- **An outside leg of a ring step, such as a person's mobile.** The extension's own number (`fallbackPresentNumber` in the plan). The leg itself may show another number: a call in from outside shows its caller. This rule does not check that number.
- **The same leg, when the extension has no number to show.** For a call in from outside, the number the call came in on: the plan gives it as `fallbackPresentNumber`. The organisation holds that number, so the leg is judged as it is for an extension's own number, on the number's trunk and its `outbound` flag. An extension has a number to show when it has an outbound number or exactly one number routed to it, or when the organisation has a main number.
- **The same leg, when the plan gives no number of the organisation's.** A call from another extension came in on no number. For an extension with no number to show the plan then gives none, call control names none, and the leg is decided without this rule. A follow-up request (`kind: "extension"`) does not say which number a call came in on. For a call from outside to such an extension the plan then gives only the caller's number. Call control names that, and the leg is refused.

The `outbound` flag of the number's row is read on both kinds of leg, and only once the number is found to be the organisation's on a trunk it may be shown on. So while the flag of an extension's own number is off:

- a line of that extension cannot place a call to an outside number, apart from 999 and 112;
- an outside leg of a ring step for that extension, such as a person's mobile, is refused.

The flag is off on a number added with `POST /phone-endpoints` unless the request sets `outbound: true`. Turn it on with `PUT /phone-endpoints/{number}` and `outbound: true` ([phone endpoints](phone-endpoints-api.md#put-apiphone-endpointsidentifier)). Only the flag of the number's row is read, not the `outbound` flag of its trunk.

A leg that names no number is decided without this rule. So is a leg that stays inside the platform ([a number the platform holds](#a-number-the-platform-holds)). The workers do not name the number a transfer shows, so the rule is not applied to an agent's transfers. It is not applied to 999 or 112 either.

## A number whose emergency address record was rejected

A second rule comes before both cases above. A caller may say which number a leg will show (`presentNumber`). If that number is one of the organisation's own and the state of its [emergency address record](emergency-records.md) is `rejected`, the leg is refused with `emergency_record_rejected`, on any trunk. Calls go again as soon as the record is sent again.

Call control names the number on every outside leg of a phone system call. The workers do not, so an agent's calls are not covered. The rule is not applied to 999 or 112, so it is never the reason one is refused. Call control places those calls from the plan, without asking here. Asked about one all the same, the authorisation answers as it does without this rule: on a platform trunk it refuses the destination with `invalid_destination`.

## A number the platform holds

Off unless the deployment sets `PBX_HELD_NUMBERS_STAY_INSIDE`. With it off, nothing in this section applies.

With it on, a phone system call to a number this platform holds stays inside the platform. No leg is placed on a trunk. Asked about such a leg, the authorisation answers:

```json
{
  "allowed": false,
  "code": "destination_held",
  "chargeable": false,
  "trunkId": null,
  "destination": "+442079460123",
  "inside": { "number": "442079460123", "trunkId": "carrier-1" },
  "reason": "the platform holds 442079460123, so the call stays inside the platform"
}
```

`allowed: false` means that no trunk leg may be placed. `inside` says where the call goes instead: call control delivers it as a call in to that number on that trunk ([phone-system.md](phone-system.md#a-call-to-a-number-the-platform-holds)). A caller that does not know `inside` treats the answer as a refusal, so turn the setting on only when call control handles it. Call control must also send the hand-over count: see "What the limit does not stop" below.

Which numbers are held:

- A number on a trunk flagged `chargeable`, whichever organisation has it, and a pool number on such a trunk. Those are added with a carrier reservation or by an operator.
- A number of the calling organisation on a trunk that is not flagged `chargeable`. Such a number is added without proof, so it counts for that organisation's own calls only.
- Never a number on a registration trunk. Outside callers reach those through the customer's own phone system.
- Never a number answered by an agent on a runtime that call control cannot hand a call to: any but `pipecat`. The call goes out on a trunk, under the rules below for any outside call, and reaches the agent as a call in.
- A number that is on two chargeable trunks is not held, and a warning is logged: the platform cannot tell which row an outside caller would reach.

The number is compared in its full international form, so it matches however it was dialled. 999 and 112 are never looked up.

The rule comes after the rule on a rejected emergency address record. It comes before the trunk is chosen, so before [the rule on the number a leg names](#the-number-a-call-shows) and both cases above. A leg that stays inside is not judged on whose number it names, or on that number's `outbound` flag: it is never refused with `caller_id_not_owned` or `caller_id_outbound_off`, and the server does not check the number the holder's side is shown. The trunk's pattern and the pricing check are not applied to it either. Of the organisation's outbound policy it meets one limit, the calls a minute, described next. It holds no place among the organisation's outside calls in progress. Its usage is written at nothing ([billing](billing-calls-from-usage.md#the-phone-system)).

**The calls a minute limit.** A leg that stays inside has no carrier, no charge and no trunk rule to bound it. So each one counts as a call started by the organisation that places it, in the same count as its outside calls and against the same `callsPerMinute` ([the organisation's outbound policy](#the-organisations-outbound-policy)). An outside call and a leg that stays inside each use one of the organisation's calls a minute.

When the organisation has started that many in the last 60 seconds, the leg is refused with `calls_per_minute_limit`, as an outside call is. The answer has no `inside` object, so the call is not delivered:

```json
{
  "allowed": false,
  "code": "calls_per_minute_limit",
  "chargeable": false,
  "trunkId": null,
  "destination": "+442079460123",
  "limit": "callsPerMinute",
  "value": 10,
  "current": 10,
  "reason": "the organisation has started 10 outside calls in the last minute, its limit"
}
```

The count and the write of the decision are one step under the organisation's lock, as for an outside call, so legs asked for at the same moment cannot all pass. It fails closed in the same way: `outbound_policy_unavailable` when the count cannot be made or written, or the lock is not had within a second, and `outbound_policy_not_ready` without the schema 77 upgrade. The first refusal by the limit on a day sends the organisation's notice.

No other part of the policy is put to the leg: not the destination classes, the hours, the calls in progress, the spend or the empty balance. The leg is counted whatever trunk it would have left by with the setting off. So an organisation whose outside calls leave by a trunk that is not flagged `chargeable`, and are not counted, still has its legs that stay inside counted and held to `callsPerMinute`. An organisation without the phone system has no outbound policy, and its legs are not counted.

Each leg that stays inside is written to `outbound_events` for the organisation that places it: an allowed decision with the code `destination_held`, the destination and no trunk, marked as given back from the start. So it counts in `usage.callsLastMinute`, never holds a place among the calls in progress, and is never matched to a call record or to a leg that call control reports as not answered. It is not listed among the day's refusals (`notices`), and it holds nothing of the organisation that has the number. A leg refused at the limit is written and listed as any refusal by that limit. `GET /api/organisations/{id}/outbound-policy/now` reports the limit as reached whichever kind of leg filled it. Its message, and the `reason` of a refusal, say "outside calls" for both kinds.

**What the limit does not stop.** It is the server's backstop for a chain of hand-overs that call control's own count did not end ([phone-system.md](phone-system.md#a-call-to-a-number-the-platform-holds)), such as two numbers that forward to each other. It ends a chain only when one organisation in it places more legs in a minute than its limit. Each leg is counted for the organisation that places it, so a chain through two organisations uses each one's count for every second leg. A slower chain is not ended: one that hands over once every 20 seconds never reaches a limit of 3 or more. The limit is the organisation's own `callsPerMinute`, no wider than its brand's ceiling: 10 unless the brand sets another, and a brand may set up to 10,000. A wide ceiling makes the backstop weak. There is no fixed limit for legs that stay inside.

So turn the setting on only where call control sends the hand-over count (`hop`) on each hand-over. The count ends a chain however slow it is. This limit cuts a fast one only.

Only call control asks for this. The workers' route and the originate API answer as they do with the setting off, so an agent's transfer or call to a held number still goes out on a trunk.

## Narrowings

Changes that remove destinations an agent could dial before. Each is in the
tests (`tests/outbound-policy.test.mjs`).

| Since | What |
|---|---|
| The release with the organisation's outbound policy. It applies as soon as the code runs, with no upgrade | 070 (personal numbers) and 076 (pagers) are closed in both default filters, the agent default and the trunk default, for every brand. They are charged like premium numbers. The Isle of Man's mobiles, 07624, stay open. An agent or trunk filter that names them still opens them on a trunk we do not pay for, or on a trunk whose operator filter allows them |

## Refusal codes

The decision returns `{ allowed, code, reason, chargeable, trunkId, destination, dial }`.

| `code` | Meaning |
|--------|---------|
| `ok` | Permitted |
| `default_filter` | No agent filter; failed the historical UK default |
| `agent_filter` | Failed the agent's own `options.outboundCallFilter` |
| `trunk_filter` | Failed the egress trunk's operator allow-pattern |
| `not_rateable` | We hold no rate/tariff that prices this destination for this organisation |
| `invalid_destination` | Not a phone number, such as a `sip:` address ([a destination is a phone number](#a-destination-is-a-phone-number)), or not a dialable number on a chargeable trunk |
| `internal_extension_not_reachable` | The digits are the number of one of the organisation's phone system extensions, which only a phone system call can ring ([phone-system.md](phone-system.md)). Not checked until the database has the phone system schema |
| `caller_id_not_owned` | The leg names a number the organisation does not hold, or one on a trunk that is neither the trunk the leg leaves by nor flagged `chargeable` ([the number a call shows](#the-number-a-call-shows)). Only for a caller that names one, which call control does. Never given for 999 or 112 |
| `caller_id_outbound_off` | The leg names a number of the organisation that is not enabled for outbound calling: the `outbound` flag of its phone number row is off ([the number a call shows](#the-number-a-call-shows)). Only for a caller that names one, which call control does. Never given for 999 or 112 |
| `emergency_record_rejected` | The leg would show a number whose emergency address record was rejected ([emergency-records.md](emergency-records.md)). Only for a caller that names the number shown, which call control does. Never given for 999 or 112 |
| `destination_held` | The platform holds the destination, so no trunk leg is placed. `inside` names the number and its trunk, for call control to deliver the call. Only with `PBX_HELD_NUMBERS_STAY_INSIDE` set, and only for call control |
| `destination_class` | The organisation's outbound policy does not allow the destination's class. `destinationClass` names it, or is null for a UK number in no class |
| `outside_hours` | Outside the hours of the organisation's outbound policy |
| `calls_in_progress_limit`, `calls_per_minute_limit`, `daily_spend_limit`, `monthly_spend_limit` | A limit of the organisation's outbound policy is reached. `limit`, `value` and `current` say which and by how much. With `PBX_HELD_NUMBERS_STAY_INSIDE` set, `calls_per_minute_limit` is also the answer for a leg to a number the platform holds, in place of `destination_held` |
| `balance_empty` | The organisation's credit balance is at zero or below |
| `outbound_policy_unavailable` | The policy could not decide, or waited more than a second for the organisation's lock, so the call is refused |
| `outbound_policy_not_ready` | The database lacks the schema 77 upgrade |
| `trunk_not_marked` | Call control only. The leg would leave by a trunk that is not marked as the platform's or a customer's own ([whose trunk it is](#whose-trunk-it-is)). Never given for 999, 112 or the emergency stand-in |

The originate API returns these as a `400` with `error` and `code`. In a worker
the refusal surfaces to the model as the `transfer` tool's failure reason, so the
agent can tell the caller rather than silently stalling.

Before it judges the destination, the originate API refuses a call out from a
phone number with no trunk: a `400` with the code `caller_has_no_trunk`. A call
out leaves by the trunk of the number it shows, so such a number has no way out.
No decision is recorded and no call record is made.

## Configuring a trunk filter

`Trunk.outboundCallFilter` is superAdmin-only, on the existing trunk endpoints:

```bash
curl -X PATCH "$API/api/trunks/$TRUNK_ID" \
  -H 'content-type: application/json' \
  -d '{"outboundCallFilter": "^\\+44[1237]\\d{8,9}$"}'
```

Notes:

* it is matched against the **canonical `+E.164`** form, so there is one way to
  write it regardless of how the number was dialled (`07700…`, `447700…`,
  `+447700…` all normalise first);
* `null` (or an empty string) restores the UK geographic/mobile default — it never
  means "allow everything";
* patterns are capped at 512 characters and must compile; an unusable pattern is
  rejected at write time, and if one ever reaches the gate it is treated as *no
  match* (fail closed);
* it is ignored on a non-chargeable trunk, where case 1 applies.

## Failure modes

* **Platform unreachable from a worker** — the transfer is refused. The gate
  protects a cost we cannot undo, so "cannot decide" resolves to "no".
* **A chargeable trunk with no tariff coverage yet** — everything is refused with
  `not_rateable`. Load the tariff deck before enabling the trunk.
* **`APLISAY_OUTBOUND_TRUNK_ID` unset**: the outside leg of a phone system call
  is judged and dialled on the trunk of the number it shows. Only the API server
  reads this setting, and only for phone system legs. Agent calls do not use it.

## Where it is enforced

| Path | Enforcement |
|------|-------------|
| `POST /api/listener/{id}/originate` | in-process, all handlers |
| Call control, before every outside leg of a phone system call | `POST /api/agent-db/pbx/outbound-authorisation` |
| LiveKit worker `transfer` (blind, consultative, bridge) | `validateTransferArgs` → internal endpoint |
| Pipecat worker `transfer` (blind, consultative, WebRTC relay) | `_on_transfer` → `outbound_filter.py` → internal endpoint |
| LiveKit worker `fallback.number` | same gate as a tool-call transfer (`transferOnly` → `handleTransfer`) |
| Pipecat worker `fallback.number` | same gate as a tool-call transfer (`authorise_destination` before the blind transfer) |
| jambonz / native Ultravox | no outbound or transfer capability; nothing to gate |
