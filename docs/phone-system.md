# The phone system: directory, phones and lines

This page describes the part of the API that lets desk phones register to the platform and ring for people. It is under development. It is off for every organisation until an operator switches it on.

## What is here today

- **The directory.** People, teams and services, and their extensions. Every organisation has one.
- **Phones.** Desk phones, browser phones and outside numbers such as mobiles, and the people each one rings for.
- **Lines.** The keys of a desk phone, worked out by the platform. Each line has its own SIP account.
- **Number routing.** A number can ring an extension in place of an agent.
- **A simulated call.** Where a call to a number or an extension would go at a given time, with no call placed. See [Simulating a call](#simulating-a-call).
- **Internal routes for call control.** A separate service decides what each call does by asking this API. For a call that belongs to an agent, the answer names the agent.
- **Emergency address records.** The state of the address the carrier holds for each number, kept for the service that sends it. An organisation's own users read the records of its numbers and choose which address each should hold. See [emergency-records.md](emergency-records.md).

Not here yet: the service that carries the calls, phone provisioning, queues, agents inside phone system calls, and charging.

## The two switches

| Switch | Where | What it does |
|---|---|---|
| The `phoneSystem` capability | `PUT /organisations/{id}/capabilities` with `{ "capabilities": ["phoneSystem"] }`. Needs `organisation:setCapabilities`: a platform operator for any organisation, or a brand's service key for the organisations of its brand. A new organisation starts with its brand's defaults (see below) | Switches the phone system on for one organisation. Without it every phone system request answers 403 with code `phone_system_disabled` |
| `PBX_RELEASE` | An environment variable of the API server | Which extension types and phone kinds the deployment accepts. Unset means `1`: types `connection` and `ring_all`, phones `deskphone` and `external`. `1c` adds types `hunt` and `forward`, opening hours, and where a call goes (see [Hunt groups, forwards and opening hours](#hunt-groups-forwards-and-opening-hours)). `2` adds type `agent`, agents as destinations and whether people are free. `2b` adds phones of kind `browser` (see [Browser phones](#browser-phones)). `2c` adds phones of kind `app` (see [App phones](#app-phones)). `3` adds do-not-ring rules on phones (see [Do-not-ring rules](#do-not-ring-rules)), the choice of extensions an outside number rings for (see [What an outside number rings for](#what-an-outside-number-rings-for)), music on hold between people, and transfers from people's phones (see [a person's transfer](#a-persons-transfer)). `GET /me` gives what is accepted, in `phoneSystemRelease` |

A second capability, `phoneRedirect`, lets an organisation's desk phones be bound in the vendor's redirect service (see [phone-provisioning.md](phone-provisioning.md)). Only a platform operator gives or takes it.

Taking the capability away deletes nothing. Calls are refused and the routes answer 403 until it is given back.

An organisation without the capability still has the directory, and extensions of type `connection`: numbers on its own phone system, reached through one of its connections.

The phone system needs the schema 72 and 73 database upgrades (`tools/agent-admin.js upgrade-db`, see [upgrading](self-hosting/upgrading.md)). Until they have run, the API server starts with the phone system off for everyone: the directory, phone, phone system settings and capabilities routes answer 503 with code `phone_system_not_ready`, as do the call control routes for extensions, lines and call events. Calls to agents, numbers and connections work as before. The outbound refusal of extension digits and the daily purge of removed rows do nothing until then. Restart the API server after the upgrade.

The organisation's outbound policy also needs the schema 77 upgrade and then a restart of the API server. Until both are done, the outside calls of an organisation with the phone system are refused on the platform's own trunks with `outbound_policy_not_ready`, its agents' calls as well as its phones'. The policy, its limits and the brand's ceiling are in [outbound call authorisation](outbound-call-authorisation.md#the-organisations-outbound-policy).

Billing for the phone system needs the schema 79 upgrade and then a restart of the API server. Until both are done nothing is charged, phone system calls write no usage, and an empty balance stops nothing. Charging starts on the day the upgrade ran, and no earlier day is charged. An extension's first charge is made by the write that adds it, so one that is added and then removed is charged its part month. Each trunk that phone system calls leave by must be marked as the platform's or a customer's own; a call out on a trunk that is not marked is refused with `trunk_not_marked`, and `yarn doctor` lists those trunks ([whose trunk it is](outbound-call-authorisation.md#whose-trunk-it-is)). The rate card's `extension` line and the trunk flags go in before the upgrade: the order is in [billing](billing-calls-from-usage.md#the-phone-system).

Emergency address records need the schema 81 upgrade and then a restart of the API server. Until both are done the `/emergency-records` and `/emergency-addresses` routes answer 503 `emergency_records_not_ready`. See [emergency-records.md](emergency-records.md).

The transcript of a call with no agent needs the schema 82 upgrade and then a restart of the API server. Until both are done `POST /agent-db/pbx/calls/{callId}/transcript` answers 503 `phone_system_not_ready` and stores nothing. Until then an extension's `params.transcribe` cannot be switched on either: a write that sets it to true answers 503 `phone_system_not_ready`, and no plan asks for a transcript.

`GET /me` returns `organisation.capabilities`, so a front end can decide which pages to show without another request.

### Brands

A brand is a label on an organisation that says which front end its customers use. A platform operator creates a brand and sets the capabilities a new organisation of that brand starts with:

```shell
curl -s -X PUT -H "$H" -H 'Content-Type: application/json' $API/brands/acme \
  -d '{"name":"Acme","defaultCapabilities":["phoneSystem"]}'
```

A change to the defaults applies to organisations created afterwards. It does not touch existing ones.

`scripts/provision-brand-service.mjs --brand acme` mints a service key for that brand. The key may create organisations, which take its brand and the brand's defaults, list and read the organisations of its brand, and set their capabilities. It reaches no organisation of another brand. An organisation's brand is fixed once set. A platform operator may give a brand to an organisation that has none, with `PATCH /organisations/{id}`.

An organisation with no brand works as before. Brands need the schema 74 database upgrade (`tools/agent-admin.js upgrade-db`, see [upgrading](self-hosting/upgrading.md)). Until it has run, the API server starts with brands off: the brand routes, and a `brand` field on the organisation routes, answer 503 `brands_not_ready`. Restart the API server after the upgrade.

The owner of an organisation may read and change its phone system settings (`/organisations/{id}/phone-system`), for its own organisation only. It cannot change the organisation's status.

## How it fits together

An admin sets three things:

1. Which extensions a person belongs to. A person's own extension is the one on their directory entry. A team's or service's extension is shared, and people are added to it as members.
2. Which phones ring for a person (`/phones/{id}/people`).
3. What type each extension is, with its settings.

Everything else is worked out. For each desk phone the platform takes the people it rings for, puts each person's own extension first, then their shared extensions in each person's key order, and gives each one a key. If there are more extensions than the phone has lines, the last key becomes an overflow line that takes calls for all the rest.

A desk phone rings for at most one person fewer than it has lines, and a one-line phone for one. More is refused with `phone_too_small`.

A browser phone or an app phone rings for one person at most, since it rings and makes calls as that person. A second person is refused with 400 `phone_one_person`, when the phone is added and when its people are changed. A device that several people share gets a directory person of its own. A phone saved with several people before this rule keeps them and works as it did: it rings for each of them, on the first person's page or handsets. The next change of its people must leave one. A removed person is not restored onto such a phone once it rings for someone else (409 `phone_one_person`, with the phone's id in `detail.phoneId`): remove the other person or the phone first. An outside number rings for exactly one person (`external_one_person`).

A line is known by its phone and its extension. While that pair lasts, the line keeps its SIP account and its line number, even when its key moves. Lines are read-only: `GET /phones/{id}/lines`. `GET /phones/{id}/changes` records why a phone's keys changed.

## Hunt groups, forwards and opening hours

From `PBX_RELEASE=1c`.

| Type | What a call does |
|---|---|
| `ring_all` | Every phone of every member rings at once, for `params.ringSeconds` |
| `hunt` | The members are rung one after another, in their order (`huntOrder.set`). Each member's phones ring together, for `params.stepSeconds` (5 to 90, default 20). A group saved with a longer step keeps it, and its next change of settings is refused until the step is lowered. `params.order` is `fixed` (default), `round_robin` (start after the member who last answered a call to this extension) or `longest_idle` (start with the member whose last call ended longest ago) |
| `forward` | No phone rings. The call goes to the outside number `forwardTo`. A forward extension has no members and takes no key on any phone |

Both orders are worked out when the call comes in, from the phone system's own call records of the last 14 days, however many calls the rest of the organisation makes. They need the schema 90 database upgrade: until it has run, the members ring in their order. Round robin counts a member who took a call to this extension; a mobile that answered and got no key press did not. Longest idle takes the end of each member's last call, in or out, on any of their phones. A member on a call now goes last, a member with no call in that time goes first, and members level with each other keep their order. If the records cannot be read, the members ring in their order.

A member who is on do not disturb is not rung: by [the status they set](#a-persons-status), or because [their mobile is on its own](#what-a-mobile-says-of-itself). The group goes straight on to the next member. If that is everyone, the call goes to the group's `noAnswer`.

Three settings say where a call goes in place of ringing. Each is a destination: another extension of the organisation (`{ "kind": "extension", "extensionId": "…" }`) or an outside number (`{ "kind": "external", "number": "+44…" }`). From `PBX_RELEASE=2` it can also be an agent (`{ "kind": "agent", "instanceId": "…" }`); before that an agent is refused with `destination_not_available`.

A write may name the agent itself, `{ "kind": "agent", "agentId": "…" }`, in place of one of its instances. The server uses an instance of the agent that an extension names already, else one with a number or a registration, else it makes one with neither, and stores that instance's id. An extension of type `agent` takes `agentId` in place of `instanceId` in the same way. `GET /listener` gives such an instance the kind `extension`. An instance made for a browser call is not used, because it goes when the call's test ends.

| Setting | When |
|---|---|
| `params.outOfHours` | Outside `params.openingHours`. Applied first |
| `params.before` | Before any phone rings |
| `params.noAnswer` | When the last phone stops ringing unanswered, or no phone could be rung. Not set means the call is released |

A call that `outOfHours` or `before` sends to an outside number ends there if that number does not answer: the extension's phones do not ring, and its `noAnswer` is not used. The plan says `noAnswer: { "kind": "release" }`. A `forward` extension's own `noAnswer` is used when its `forwardTo` does not answer.

`params.openingHours` is `{ "timezone": "Europe/London", "windows": [{ "days": [1, 2, 3, 4, 5], "from": "09:00", "to": "17:30" }] }`. Day 1 is Monday. The times are wall-clock times in the zone, so a window keeps its hours when the clocks change. A window whose `to` is not after its `from` runs past midnight and belongs to the day it starts on. Not set means always open. Outside the hours with no `outOfHours`, the call rings as usual.

`openingHours.closed` lists dates, such as bank holidays, as `"2026-12-25"`, up to 100 of them, from 2000 to 2100. Null or an empty list means none. On a closed date, in the schedule's zone, the extension is out of hours all day: a window that starts on that date does not open, and one that started the day before ends at midnight. There is no built-in calendar: the dates are the ones you list.

A window from `00:00` to `00:00` is open all day. So "always open, except on these dates" is one window of every day from `00:00` to `00:00` with the dates in `closed`, as the web app sends it.

An extension cannot name itself as a destination, and an extension that another names cannot be deleted (`extension_is_destination`). A call that is sent on more than 5 times is refused with `too_many_hops`. A leg to an outside number, for a `forward` or a destination, passes the outbound authorisation when it is placed, as a mobile's leg does: the organisation's limits apply to it.

A write is refused when it changes where calls go and:

| Code | Why |
|---|---|
| 409 `destination_loop` | The extensions it names, and the ones they name in turn, come back to this one. `detail.extensions` lists the numbers on the way round |
| 400 `destination_is_ours` | `forwardTo`, or an outside destination, is one of the organisation's own numbers. Name the extension that number rings instead: a call sent out to it would come back in as a new call |
| 409 `forward_not_allowed` | The outbound rules could never let a leg to that number out: its destination class is closed by the organisation's outbound policy or the brand, or no trunk the organisation's numbers use takes it. `detail.destinationClass` names the class. Limits, hours and the balance are left to the call |
| 400 `agent_not_found` | An agent destination, or the `instanceId` of an extension of type `agent`, is not an agent instance of this organisation, or its agent has been deleted |
| 400 `runtime_not_supported` | That agent runs on a runtime other than `pipecat`. `detail.runtime` names it. Only a Pipecat agent can take phone system calls |
| 400 `agent_required` | An extension of type `agent` names no agent |

These checks apply only to the setting the write changes, so one held from before does not block another edit (an agent extension whose instance has since been deleted still takes other edits), and a loop already stored through other settings does not refuse a write that adds none. In a batch, each op is checked against the ops before it. The loop check counts every destination setting, whatever the hours: two extensions whose `outOfHours` name each other are refused even if their hours never overlap. With `PBX_HELD_NUMBERS_STAY_INSIDE` set, a number the platform holds for another organisation is not refused with `forward_not_allowed`: a call to it stays inside the platform.

## Do-not-ring rules

A rule stops one phone ringing for some or all of its extensions, always or at set days and hours. The phone still makes calls, and its keys do not change. A phone of any kind can have rules: a desk phone, a browser phone, or an outside number such as a home phone.

| Route | What it does |
|---|---|
| `GET /phones/{phoneId}/rules` | The phone's rules, oldest first |
| `POST /phones/{phoneId}/rules` | Adds a rule. Answers 201 with `{ rule }` |
| `PATCH /phones/{phoneId}/rules/{ruleId}` | Changes the fields sent |
| `DELETE /phones/{phoneId}/rules/{ruleId}` | Removes the rule. Answers `{ deleted }` with its id |

The writes need `PBX_RELEASE=3` or later, and answer 409 `feature_not_available` before it. A phone takes at most 20 rules (409 `too_many_rules`).

A rule has:

- `appliesTo`: `all`; `owned`, the own extensions of the people the phone rings for; `shared`, every other extension it rings for; or `extensions`, the ones listed in `extensionIds`, which must be extensions of the organisation. A call on the overflow line counts as owned or shared by the extension it is for.
- `schedule`: `{ "always": true }`, the default, or days and hours in a time zone, in the same form as opening hours: `{ "timezone": "Europe/London", "windows": [{ "days": [1, 2, 3, 4, 5], "from": "18:00", "to": "08:00" }] }`. Day 1 is Monday. A window whose `to` is not after its `from` runs past midnight and belongs to the day it starts on. `closed` dates are refused, since they would make the phone ring on those dates.
- `enabled`: true or false. A rule switched off is kept and does nothing.

A refusal is 400 `invalid_rule`, with `field` naming the field at fault.

Each call works the rules out when it starts. A phone a rule stops is left out of the ring plan, with `do_not_ring` as the reason in its `skipped` list, and the call record says so. Whether people are free counts a person whose phones all have a rule in force as `do_not_disturb`.

```shell
# Rob's home phone does not ring for shared extensions on weekday evenings
curl -X POST "$API/phones/$HOME_PHONE/rules" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{ "appliesTo": "shared", "schedule": { "timezone": "Europe/London", "windows": [{ "days": [1,2,3,4,5], "from": "18:00", "to": "08:00" }] } }'
```

## What an outside number rings for

An outside number, such as a mobile or a home phone, rings for one person. `ringsFor` says for which of their extensions. Set it with `POST /phones` or `PATCH /phones/{phoneId}`:

- `"owned"`, the default: the person's own extension.
- A list of up to 50 extension ids: exactly those extensions. The person's own extension rings the phone only if it is in the list. Each must be one the person owns or is a member of, and of a type that rings phones.

```shell
# A mobile that rings for the person's own extension and for Sales
curl -X PATCH "$API/phones/$MOBILE" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d "{ \"ringsFor\": [\"$OWN_EXTENSION_ID\", \"$SALES_EXTENSION_ID\"] }"
```

`ringDelay`, `shows` and `keyToAnswer` are settings of the phone, and apply to every extension it rings for. Do-not-ring rules apply after `ringsFor`. When `ringsFor` stops the phone ringing for a call, the plan's `skipped` list has the phone with the reason `mobile_not_for_shared`.

When the person leaves an extension in the list, or the extension or the person is removed, the extension is taken off the list in the same write. It does not come back if the person joins the extension again. If that leaves the list empty, the phone rings for no calls until `ringsFor` is set again.

A list needs `PBX_RELEASE=3` or later, and answers 409 `feature_not_available` before it. It also needs the schema 91 upgrade and then a restart of the API server. Until both are done a list is refused with 503 `rings_for_not_ready`, and every outside number shows `"owned"`.

| Code | Why |
|---|---|
| 400 `invalid_rings_for` | Not `"owned"` or a list of 1 to 50 extension ids |
| 400 `rings_for_extension_not_found` | An id is not an extension of the organisation |
| 400 `rings_for_not_ringing` | An extension in the list does not ring phones, such as one through a connection |
| 400 `rings_for_not_member` | The person does not own an extension in the list and is not a member of it |
| 400 `rings_for_external_only` | The phone is not an outside number |

## Changing several things at once

`POST /directory/batch` applies a list of changes in one go: all of them, or none. Each op is one of `entry.create`, `entry.update`, `entry.delete`, `entry.restore`, `extension.create`, `extension.update`, `extension.delete`, `extension.restore`, `member.add`, `member.remove`, `keyOrder.set`, `huntOrder.set` and `number.route`. An op may name the row it creates with `ref`, and a later op may use `"$name"` in place of that row's id:

```json
{
  "actor": "import",
  "ops": [
    { "op": "entry.create", "ref": "dan", "entry": { "kind": "person", "name": "Dan Price" } },
    { "op": "extension.create", "extension": { "number": "106", "type": "ring_all", "entryId": "$dan" } },
    { "op": "member.add", "extensionId": "<id of Sales>", "entryId": "$dan" }
  ]
}
```

`{ "op": "number.route", "number": "+442079460810", "extensionId": "…" }` points one of the organisation's numbers at an extension, or at nothing with `extensionId: null`. With `agentId` in place of `extensionId` the number rings that agent, on the Pipecat or LiveKit runtime, through an instance made for it. A number attached to an agent is refused with `number_in_use` unless the op has `"replace": true`. The op also needs the permission to change numbers, and for an agent the permission to deploy it.

A batch holds at most 500 ops. When one is refused nothing is changed, and the answer is 400 `batch_failed` with a result for each op up to and including the refused one. A batch takes `?dryRun=true` like any other write.

## Removing and restoring

Removing an entry or an extension keeps it for 30 days. `POST /directory/entries/{id}/restore` brings an entry back with the extension removed with it, and with its memberships and phones. `POST /directory/extensions/{id}/restore` brings back an extension on its own. A restore is refused when the extension's number has been taken since. After 30 days the server purges removed rows for good.

`GET /directory/extensions/next-number` gives the first free number from 200 up, of the usual length or of the length of `?near=`: from 20 for two digits, from 2000 for four. When every number from there up is taken, it gives the first free one below. It never gives one of the reserved numbers below.

## Numbers an extension cannot use

An extension cannot be or begin with 999, 112 or 911. It cannot be a UK short code either, so that someone who dials 111 for medical help never reaches a colleague. The short codes are 100, 101, 105, 111, 116, 118, 119, 123, 141, 155, 159, 195, 1470 to 1479, 1571 and 18000 to 18009, and every six-digit number that begins with 116 or 118. A short code is reserved only as it is: 101 is reserved, 1010 is not. The list comes from Ofcom's National Telephone Numbering Plan. It lives in `lib/pbx/reserved-numbers.js`.

A write that would put an extension on one of them is refused with 400 `extension_number_reserved`. An extension of type `connection` is exempt: its digits are dialled on the organisation's own phone system.

An extension that was already on a short code before it was reserved keeps working. Edits of its other fields save as before. Only a change of its number, or of its type from `connection`, is checked. To list such extensions, run `tools/agent-admin.js reserved-extensions`. It reads and changes nothing.

`GET /directory/extensions/{id}/rings-now` shows what a call to an extension would ring now, phone by phone, with each phone that is not registered marked offline. Whether a phone is in a call is not known there.

## The directory for agents

`GET /directory/lookup?query=` and `GET /directory/resolve?query=` (or `?contact_id=`) answer the agent tools `directory_lookup` and `directory_resolve`. They need `directory:lookup`. A lookup never shows a person's numbers or anyone's email. A resolve gives the numbers of its one match for the transfer step, and saved agents hide them from the model by name. With the phone system on, an entry whose extension is one of ours and who has no direct number gets the number that extension shows as `direct`, so an agent that cannot ring the extension rings that number.

The knowledge service has its own key, minted by `scripts/provision-knowledge-service.mjs`. It reads any organisation's directory when it names it with `?organisationId=`. It writes only through `POST /directory/batch` with `"actor": "crawl"`, and then only `entry.create`, `entry.update` and `extension.create` of type `connection`.

An agent that is not in a phone system call cannot ring one of our extensions. The outbound authorisation refuses digits that are the number of a live extension of the organisation, of any type but `connection`, with the code `internal_extension_not_reachable`. The agent then tries its next target.

### Whether people are free

From `PBX_RELEASE=2`, with the organisation's `busyStatusVisible` on (`PUT /organisations/{id}/phone-system`):

- `GET /directory/extensions/{id}/status`: for a personal extension `status` is `free`, `busy`, `do_not_disturb` (every phone is set not to ring, or the person is on do not disturb) or `unreachable` (no phone of the owner is connected; an app phone counts as connected, since it rings by push); for a shared one `members` counts them, and `queue` is null. A personal one also has `mobileDoNotDisturb` or `mobileOnAnotherCall`, true, when [the person's mobile says so](#what-a-mobile-says-of-itself). `unknown` with a `reason` for an extension through a connection, one that does not ring phones (an agent, a forward), or an organisation that hides busy status.
- The directory lookup adds `availability` to a match whose entry has an extension of the phone system: `{ status }` for a person, with the two mobile fields when they are true, `{ members: { free, busy, unreachable } }` for a team or service. It is left out if it is not worked out within 500 ms.
- The agent builtin `extension_status` (Pipecat agents) asks `POST /agent-db/extension-status` with its call's id and an extension number or name. The organisation is the call's. A name that fits more than one extension answers `ambiguous` with up to five `candidates`; none, `not_found`.

Busy is a phone or a person on a live phone system call, from the rows call control writes. A ringing phone is not busy: its person may still answer, or someone else may take the call, so free means only that nobody is known to be busy. The answer names no caller and no number but the extension's own.

## Dry runs

Every write that can change a phone's keys takes `?dryRun=true`. It checks the request, changes nothing, and returns an `effect` document: each phone affected, its keys before and after, and a one-line summary. The real write returns the same document.

## Simulating a call

`POST /directory/simulate` says where a call would go at a given time: each step of it, who would ring and in what order, why a phone would not, and what follows when nobody answers. It places no call. It is for a screen that shows a call on a map of the directory, so that the screen does not work a ring plan out itself.

Each step is one plan, worked out by the code that answers call control for a real call (see [Internal routes for call control](#internal-routes-for-call-control)): the ring plan, the order of a hunt group, and the members a hunt group leaves out. The route adds only what call control does between two plans. When nobody answers and the plan's `noAnswer` names another extension, it asks again for that extension with one more hop. It does not ask again for [an agent's transfer](#an-agents-transfer), as call control does not.

It needs `directory:read` and the `phoneSystem` capability, and answers 403 `phone_system_disabled` without it, as the other phone system routes do. `GET /me` has `phoneSystemRelease.callSimulation`, true, on a server that has the route.

| Field | Meaning |
|---|---|
| `to` | One of the organisation's numbers in E.164, or the number of an extension. Needed |
| `at` | The moment of the call, as a date and time. Default now |
| `from` | Who calls: see [who calls](#who-calls). Default a caller from outside whose number is not known |
| `live` | Whether to use what is true only now: see [what is true only now](#what-is-true-only-now). Default true when `at` is left out, false when it is given |
| `changes` | Directory changes that are not saved: see [trying changes that are not saved](#trying-changes-that-are-not-saved) |

```shell
# A call from outside to Sales, on a Wednesday evening
curl -s -X POST "$API/directory/simulate" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"to":"200","at":"2026-11-11T19:30:00Z","from":{"number":"+447700900123"}}'
```

Sales is a hunt group of Rob and Priya that sends an unanswered call to Support. The answer, with Priya's step and the second plan cut short:

```json
{
  "to": "200",
  "at": "2026-11-11T19:30:00.000Z",
  "from": { "kind": "outside", "number": "+447700900123" },
  "live": { "on": false, "used": [] },
  "steps": [
    {
      "step": 1,
      "hop": 0,
      "asked": { "kind": "extension", "extensionId": "…", "number": "200", "name": "Sales" },
      "action": "ring",
      "target": { "kind": "extension", "extensionId": "…", "number": "200", "name": "Sales", "type": "hunt", "personal": false },
      "hours": { "open": true, "set": false, "timezone": "Europe/London" },
      "ring": {
        "strategy": "hunt",
        "order": "fixed",
        "ringSeconds": 30,
        "steps": [
          {
            "step": 1, "afterSeconds": 0, "seconds": 15,
            "people": [{ "entryId": "…", "name": "Rob Parkinson" }],
            "phones": [{ "entryId": "…", "name": "Rob Parkinson", "phoneId": "…", "label": "Rob desk", "kind": "deskphone", "key": 2, "lineNumber": 100202, "afterSeconds": 0 }]
          },
          { "step": 2, "afterSeconds": 15, "seconds": 15, "people": [{ "entryId": "…", "name": "Priya" }], "phones": ["…"] }
        ]
      },
      "notRung": [
        { "entryId": "…", "name": "Rob Parkinson", "phoneId": "…", "label": "Rob home", "kind": "deskphone", "reason": "do_not_ring" }
      ],
      "noAnswer": { "kind": "extension", "extensionId": "…", "number": "210", "name": "Support" }
    },
    {
      "step": 2,
      "hop": 1,
      "asked": { "kind": "extension", "extensionId": "…", "number": "210", "name": "Support", "after": "no_answer" },
      "action": "ring",
      "target": { "kind": "extension", "extensionId": "…", "number": "210", "name": "Support", "type": "ring_all", "personal": false },
      "ring": { "strategy": "ring_all", "order": "fixed", "ringSeconds": 30, "steps": ["…"] },
      "noAnswer": { "kind": "release" }
    }
  ],
  "hops": 1,
  "maxHops": 5,
  "end": "ended"
}
```

### The steps

| Field | Meaning |
|---|---|
| `asked` | What the plan was asked for. `kind` is `number` (a call in to a number), `extension`, `dialled` (digits dialled on a line) or `agentTarget` (an agent's transfer). A step that follows an unanswered one has `after: "no_answer"` |
| `hop` | How many times the call had been sent on when the plan was asked for |
| `action` | What the plan does, in the words of [the plan](#internal-routes-for-call-control): `ring`; `agent`, an agent takes the call; `forward` or `outside`, it is sent to an outside number; `connection`, it is sent to the organisation's own phone system; `emergency`; or `refuse`, with the plan's `reason` |
| `target` | The extension the plan is for. It differs from `asked` when the extension asked for sent the call on to another |
| `redirects` | The extensions that sent the call on before it reached `target`, in order, each with `reason`: `out_of_hours` or `before` |
| `hours` | `open`: whether the target is open at `at`. `set`: whether it has opening hours at all. An extension with none is always open |
| `because` | `out_of_hours` or `before`, when that setting of the target sent the call to the agent or the outside number of this step |
| `ring` | The plan's `strategy` and `order`, and its `steps` in the order they ring. Each step has when it starts (`afterSeconds`, from the start of this plan), how long it rings (`seconds`), its `people`, and its `phones` in the plan's order. A phone has its person, its `label` and `kind`, its `key` and `lineNumber` or its outside `number`, and its own `afterSeconds`: an outside number can start later than its step |
| `notRung` | The phones the plan leaves out, each with the plan's `reason`: `do_not_disturb`, `mobile_do_not_disturb`, `do_not_ring` (a [do-not-ring rule](#do-not-ring-rules)), `mobile_not_for_shared`, `no_line` or `caller_phone` |
| `noAnswer` | For `ring` and `forward`: what follows when nobody answers. `release`, the call ends; `extension`, the next step; `external`, an outside number; or `agent`. For [an agent's transfer](#an-agents-transfer) it is always `agent_continues` |

A `ring_all` has one step in `ring.steps`. A hunt has one for each member. A hunt in `round_robin` or `longest_idle` order has `orderedBy`: `calls` when the steps are in the order the call records give, `members` when they are in the members' own order because the records were not used.

The simulation ends at the first step that does not send an unanswered call to another extension. `end` is then `ended`. A call that is sent on more than 5 times is refused by the plan, as a real one is: the last step is that refusal, `too_many_hops`, and `end` is `hop_limit`. `hops` is how many times the call was sent on after nobody answered. The extensions in `redirects` count towards the limit too, so a plan can reach it on its own.

A number that an agent listens on gives one step, `action: "agent"`. When the agent runs on another runtime than Pipecat, its own runtime answers the number and call control is never asked, so the step has `agent.ownRuntime: true` in place of the refusal `runtime_not_supported` that [the plan](#a-call-that-belongs-to-an-agent) holds for such an agent. An extension that sends its calls to such an agent is refused, as a real call to it is.

An emergency number as `to` gets the plan an emergency call from a phone gets: `action: "emergency"`. Nothing is dialled, as for every other `to`. An agent's transfer to one is refused, as the plan refuses it.

### Who calls

| `from` | The call |
|---|---|
| `{ "kind": "outside", "number": "+44…" }` | A caller from outside. `to` is one of the organisation's numbers, or an extension's number for a call that has reached that extension. The caller's number is optional, and only changes what an outside leg would show |
| `{ "kind": "extension", "number": "100", "phoneId": "…" }` | A person who dials `to` on a phone of theirs. `to` is then any digits a phone can dial: an extension, an outside number, 999. The call is made on the extension's own line on that phone, and that phone does not ring for it. With no `phoneId` it is the phone whose line has the lowest line number. `extensionId` may name the extension in place of `number`. Refused with 400 `caller_not_found` when there is no such extension, and `caller_has_no_line` when no phone has a line of its own for it |
| `{ "kind": "agent", "agentId": "…", "number": "+44…" }` | An agent that transfers the call it is on to `to`, as the `agentTarget` request of call control. `to` may also be `ext:<number>` or `line:<number>`. `number` is the caller the agent transfers. `instanceId` may name one deployment of the agent in place of `agentId`. An emergency number or a short code is refused with `target_not_allowed`, as for a real transfer. See [an agent's transfer](#an-agents-transfer) |

A number the organisation does not hold is answered with a step that refuses it, `number_not_found`, whoever holds it.

### An agent's transfer

With `from.kind: "agent"` the answer is what happens when the agent transfers the call it is on to `to`. A consult rings its target in the same way. The answer has one step, the plan of the transfer.

- The target rings as its plan says: every phone of a `ring_all`, or the members of a hunt group one after another. What the target's opening hours or its `before` setting decide is decided before it rings, as for any call, and the step has `redirects` or `because` for it.
- When nobody answers, the transfer fails and the agent goes on with the caller. Call control does not follow the target's own `noAnswer` for a transfer. So the step has `noAnswer: { "kind": "agent_continues" }` whatever the target's setting is, and no step with `after: "no_answer"` comes after it. `hops` is 0.
- A transfer to an agent extension, to an outside number or to a connection, and one that is refused, is one step with no `noAnswer`.

```shell
# The front desk agent transfers its caller to Sales, which sends its own unanswered calls to Support
curl -s -X POST "$API/directory/simulate" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"to":"200","at":"2026-11-11T12:00:00Z","from":{"kind":"agent","agentId":"'$AGENT_ID'","number":"+447700900123"}}'
```

The one step rings Sales as a call from outside does, and ends with `"noAnswer": { "kind": "agent_continues" }`. Support does not ring.

### What is true only now

A plan uses four things that are true only at the moment of the call. With `live` true the simulation uses them as they are now, and `live.used` in the answer names the ones it read:

| Fact | What it changes |
|---|---|
| `status` | A person [on do not disturb](#a-persons-status) is not rung. A status with an end is not applied to a call after that end |
| `mobiles` | A hunt group leaves out a member [whose mobile is on its own do not disturb](#what-a-mobile-says-of-itself). Named only when the presence store answered for a member's handset |
| `huntOrder` | The order of a hunt group in `round_robin` or `longest_idle` order, from call records |
| `connected` | Each desk phone's line has `connected`: whether it is registered now. It changes no step. Left out for a phone that does not register here |

With `live` false none of them is read: nobody is on do not disturb, a hunt group rings in its members' own order, and no phone says whether it is connected. A request that also gives `at` then always gets the same answer over the same directory. `live` is false by default when `at` is given, since what is true now says nothing of another time. `"live": true` with `at` applies what is known now to that time all the same: a status is in force unless it ends before `at`, and a hunt group's order comes from the call records from 14 days before `at` onwards.

Whether a phone is on a call is known only to call control, here as in every plan: a busy phone is shown as one that rings.

### Trying changes that are not saved

`changes` is a list of directory changes in the form of the `ops` of [`POST /directory/batch`](#changing-several-things-at-once). They are tried first, as that route's dry run tries them, the call is simulated over the directory as they would leave it, and they are always rolled back. A phone that a change would give a line to rings, with `lineNumber` null. The answer has `draft.results`, one for each change. The id of a row that a change made is in this answer only: use `draft.results` to tell which change it belongs to.

Sending `changes` needs `directory:update`, and whatever the batch route needs for the same ops: a `number.route` needs the permission to change numbers. A user who may only read the directory is refused with 403. When a change is refused the answer is 400 `batch_failed`, with a result for each change up to and including the refused one, and no steps.

### What it does not do

- It writes nothing: no call record, no usage, no status, and no change of any phone. It sends nothing to call control or to a phone.
- It never asks the outbound rules, because asking them writes the decision and counts it against the organisation's limits. A step that sends the call to an outside number has `outside.authorised: "not_asked"`, and the simulation ends there. So an agent's transfer to an outside number is shown as that number, not as the rules' answer.
- A call that a phone dials to one of the organisation's own numbers is shown as a call out, as its plan is. Simulate the call in to that number to see where it goes.
- It does not say what an agent does with a call. A step that hands the call to an agent ends the simulation. To follow a transfer the agent would make, ask again with `from.kind: "agent"`.
- It follows `noAnswer` after phones ring and after the number of a `forward` extension, the two cases this page gives for it. A `connection` step ends the simulation. It follows no `noAnswer` for an agent's transfer.
- It does not apply the limit call control has on how long a transfer's target rings in all. That limit is a setting of call control, and this server does not hold it. So every step of the transfer's plan is shown, also one that a real transfer would not reach.

## A short example

```shell
API=http://localhost:4000/api
H="Authorization: Bearer $KEY"

# A person with their own extension, and a team they belong to
curl -s -H "$H" -H 'Content-Type: application/json' $API/directory/entries \
  -d '{"kind":"person","name":"Ada Byron","extension":"201","extensionType":"ring_all"}'
curl -s -H "$H" -H 'Content-Type: application/json' $API/directory/entries \
  -d '{"kind":"team","name":"Sales","extension":"200","extensionType":"ring_all"}'
curl -s -H "$H" -H 'Content-Type: application/json' \
  $API/directory/extensions/$SALES_EXTENSION_ID/members -d "{\"entryId\":\"$ADA_ENTRY_ID\"}"

# A desk phone that rings for her. It gets two lines: 100 and Sales.
curl -s -H "$H" -H 'Content-Type: application/json' $API/phones \
  -d "{\"kind\":\"deskphone\",\"mac\":\"000413aabbcc\",\"model\":\"D717\",\"label\":\"Ada desk\",\"people\":[\"$ADA_ENTRY_ID\"]}"

# A number that rings Sales
curl -s -X PUT -H "$H" -H 'Content-Type: application/json' \
  $API/phone-endpoints/442079460810 -d "{\"extensionId\":\"$SALES_EXTENSION_ID\"}"
```

The platform keeps only a digest hash of a line's SIP password. The password is never stored, and no route shows it or the hash.

A Snom desk phone fetches its lines from the provisioning service: see [phone-provisioning.md](phone-provisioning.md).

To set a phone up by hand, `POST /phones/{phoneId}/lines/{lineId}/password-reset` gives the line a new password and returns it once. It needs `phone:provision` and the setting `PBX_LINE_PASSWORD_RESET=true`, and each reset is written to the audit log. The old password stops working at once. With the setting off (the default) the route answers 403 `line_password_reset_disabled`.

After an upgrade from a version that stored line passwords, `tools/agent-admin.js upgrade-db` empties them (schema 75). A stored password that cannot be opened (the upgrade ran without the right `CREDENTIALS_KEY`) is emptied too when the line has its hash, which is all a phone needs.

## Settings

| Variable | Use |
|---|---|
| `PBX_RELEASE` | See above |
| `PBX_REGISTRAR_DOMAIN` | The host name desk phones register to. It is the digest realm of every line's SIP account, so it cannot change once lines exist. Unset means `REGSERVER_REGISTRAR` |
| `PBX_LINE_PASSWORD_RESET` | `true` lets an admin reset a line's SIP password and read the new one once. Unset means off |
| `PROV_PUBLIC_URL` | The https address desk phones fetch their settings from. See [phone-provisioning.md](phone-provisioning.md) for the other `PROV_*` settings |
| `CALLCTL_SHARED_TOKEN` | The token call control sends as `x-callctl-token` |
| `APPEDGE_SHARED_TOKEN` | The token appedge sends as `x-appedge-token`. See [Browser phones](#browser-phones). Unset means its routes are closed |
| `PBX_SHORT_CODES` | The UK short codes a desk phone may call, such as `101,111`. See [Short codes](#short-codes). Unset means off |
| `PBX_SHORT_CODE_TRUNK` | The trunk every short code goes out on. Unset means the trunk of the number the line shows |
| `PBX_EMERGENCY_STAND_IN` | Digits that get the plan for 999. See [The emergency stand-in](#the-emergency-stand-in). Unset means off |
| `PRESENCE_STORE_URL` | Where call control writes who is on a call. See [The presence store](#the-presence-store). Unset means the call records are read |
| `SIPEDGE_LOCKOUT_TOKEN` | The token the SIP edge sends as `x-sipedge-token`. See [Line alarms](#line-alarms). Unset means the route is closed |
| `PBX_LOCKOUT_KEEP_DAYS` | Days an alarm row is kept. Default 90 |
| `APPEDGE_PUBLIC_URL` | The https address browser phones connect to. See [Browser phones](#browser-phones). Unset means no browser phone token is given |
| `BROWSER_PHONE_TOKEN_SECRET` | The key browser phone tokens are signed with, at least 32 bytes. Unset means no browser phone token is given or accepted |

## The presence store

Busy status and the order of a hunt group (`round_robin`, `longest_idle`) are read from the call records. That needs nothing more than the database, and is right for most installs. [What a mobile says of itself](#what-a-mobile-says-of-itself) is not in the call records, so it is known only with a store.

With many phones, call control can write who is on a call to a Valkey or Redis server beside it, and the API server reads that. Set `PRESENCE_STORE_URL` on the API server to turn it on. The server must be reachable from the API server, and call control must be set to write to it.

- **It is then the only source.** No call record is read for these two things.
- **`unknown` when it cannot say.** Call control marks the store as ready while it keeps it in step. If the mark is missing, or there is no answer in 100 ms, `status` is `unknown` with `reason` `presence_not_known`, a directory lookup leaves `availability` out, and a hunt group rings its members in their order. A store that has just started is empty, and is never read as everyone being free.
- **Who is on a call** differs in one way: a mobile that must press a key to answer counts from the key, not from when the network answers.
- **The history is short.** When a new store starts, `longest_idle` and `round_robin` begin again with no calls.
- The API server only reads it. Give it a user that may do no more. It needs `MULTI`, `EXEC`, `GET`, `HGET`, `SMISMEMBER`, `ZMSCORE` and `CLIENT SETNAME`.

## Line alarms

The SIP edge (sipedge) and the provisioning service see things about a desk phone line that a person should know. Each is kept as a row against its line, phone and organisation.

| Kind | From | When |
|---|---|---|
| `account_locked` | The SIP edge | Five wrong passwords for a line from one address in a minute |
| `binding_contested` | The SIP edge | The line's registration goes back and forth between the same two addresses: two things hold the line's credential. One change of address is never one |
| `wrong_device` | The provisioning service | A fetch of a phone's settings with a certificate that names another phone, or that is not the certificate the phone first fetched with |

The edge also reports addresses it cooled or banned (`source_cooling`, `source_banned`, `ban_withheld`, `feed_listed`). They are kept, and name no line.

**The alarm.** Each of the three kinds above, on a desk phone line or phone, sends one `phoneLineAlarm` event a day for each kind and line (or phone, for `wrong_device`), and at most five of a kind a day for the organisation, to the organisation's billing callback (`billingConfig.callbackUrl`). The front end sends the email to the organisation's admins and to the operator. The event is signed with the callback's `hashKey`: HMAC-SHA256 over `hashKey|organisationId|phoneLineAlarm|kind|subject|day`, where `subject` is the line's account id, or the device id for `wrong_device`, and `day` is the UTC day. Its fields:

| Field | |
|---|---|
| `event` | `phoneLineAlarm` |
| `organisationId`, `kind`, `subject`, `day`, `hash` | As above |
| `phoneId`, `lineId`, `deviceId` | What the row names. `lineId` is null for `wrong_device` |
| `address` | Where it came from. For `binding_contested`, the newest of the two addresses |
| `otherAddress` | For `binding_contested`, the other address. Otherwise null |
| `occurredAt`, `at` | When it happened, and when the event was sent |
| `phoneLabel` | The phone's label as `GET /phones/{id}` gives it, read when the event is sent, up to 100 characters. Null when the phone is gone or the read fails. Not signed |
| `lineLabel` | The line as a person sees it: the extension's number and name, such as `201 Reception`, or `Other`. Read when the event is sent, up to 100 characters. Null for `wrong_device`, when the line or phone is gone, or when the read fails. Not signed |
| `lastToday` | True on the organisation's fifth alarm of this kind today: more are kept and not sent until tomorrow. False on the others. A retry keeps the value of its first send |

The limit of five is for each organisation and kind, over all its lines, so an office whose every line trips at once sends five emails, not one for each line. The decision takes a lock for the organisation, kind and day, so two reports at once still send at most five, and only one marked last. The server logs a warning once when an organisation reaches it.

If the send fails it is tried again after a minute, then 2, 4 and 8 minutes, up to an hour between tries, until it is sent or the day ends: by the next row of the same kind and line, or by the sweep below. The server also logs `phone alarm: raised` at warning level, for the operator's log alerts.

**Where a line is registered from.** A line in `GET /phones`, `GET /phones/{id}` and `GET /phones/{id}/lines` has `registeredFrom`: the address and port the line's registration came from, what the phone said it is, and since when. An address is personal data, so it is shown only to those who may manage phones (`phone:update`). Others see null.

**Cutting a line off.** Wipe the phone (`POST /phones/{phoneId}/wipe`): every line of it gets a new credential nobody holds, and the phone must be provisioned again.

**Keeping the rows.** Rows are kept `PBX_LOCKOUT_KEEP_DAYS` days. `POST /api/agent-db/phone-alarms` (internal, `x-shared-token`) does one slice: it turns `wrong_device` fetches of the last two days into rows and alarms, raises the alarm of any row whose alarm was never decided (the server stopped, or the decision failed, after the row was kept), tries failed alarms again, and deletes rows past their time, at most `limit` (200) of each. A row the once-a-day rule or the limit of five left out is decided, and never raised later. It answers `done: false` while there is more: call it again. Run it every few minutes. Erasing a call does not touch these rows: they name lines, not calls.

**Deploying it.** Schema 85 (`tools/agent-admin.js upgrade-db`), which also adds a partial index on `device_fetch_logs` for the sweep, then a restart. Until then the route answers 503 and the edge keeps its rows. Then set `SIPEDGE_LOCKOUT_TOKEN` here and the same token, with `SIPEDGE_LOCKOUT_URL` pointing at the route, in sipedge's settings.

## Browser phones

From `PBX_RELEASE=2b`. A browser phone (`kind: "browser"`) is a web page that rings and makes calls as one person, and takes one person. Its lines are worked out as a desk phone's are, from that person's extensions, and they have no SIP account. The page holds a socket to a separate service, appedge. appedge checks the page's token with this server and passes the calls on to call control.

**The token.** The web app's server asks `POST /phones/{phoneId}/browser-token` with the signed-in user's own credentials. It needs `phone:read`.

```json
{
  "token": "bp1.eyJwaG9uZSI6Ij...",
  "expires": 1797532161997,
  "device": "0b9a3c51-4c1e-4f0e-9d7a-3b8f6a1d2e4c",
  "server": "https://phone.example.net",
  "person": { "id": "6f1d2c3b-4a5e-4f60-8b7c-9d0e1f2a3b4c", "name": "Priya Nair" },
  "organisation": { "name": "Example Ltd" }
}
```

- Only the phone's person gets a token: the first person the phone rings for, when that entry is linked to the caller's login. The token rings and makes calls as that person, so an admin does not get one for another person's phone (403 `not_your_phone`).
- The token lasts an hour. `expires` is in ms since 1970. Ask again for a new one.
- `device` is the phone id. A browser phone is one device.
- `server` is `APPEDGE_PUBLIC_URL`, the https address the page connects to.
- Refusals: 404 for a phone that is not in the caller's organisation or was removed, 409 `not_a_browser_phone`, 409 `phone_kind_not_available` before `2b`, 403 `phone_system_disabled`, 403 `organisation_deactivated`, and 503 `browser_phones_not_configured` when `APPEDGE_PUBLIC_URL` or `BROWSER_PHONE_TOKEN_SECRET` is not set, or the secret is shorter than 32 bytes.
- The form is `bp1.<claims>.<mac>`. The claims are base64url JSON: the phone, the organisation, the person, the user, the expiry and a random nonce. Anyone who holds the token can read them. The mac is base64url HMAC-SHA256 over `bp1.<claims>`, with `BROWSER_PHONE_TOKEN_SECRET`. A new secret ends every token in use. This server never logs a token: treat it as a password.

**Calls from a browser phone.** A browser phone's line has no SIP username, so call control names it by its line id and its phone id: `fromLine` and `fromPhone`, given together, in place of `fromEndpoint`. `resolve` takes them for kinds `dialled` and `extension`, and `outbound-authorisation` takes them as it takes `fromEndpoint`. The line id comes from the page, so the line must be on that phone, and the phone must be a browser or app phone that is not removed. Otherwise the line is not known: `dialled` is refused with `line_not_found`, `outbound-authorisation` answers `{ "allowed": false, "code": "line_not_found" }`, and `extension` leaves the caller's line out. When both forms come, `fromEndpoint` is used.

## App phones

From `PBX_RELEASE=2c`. An app phone (`kind: "app"`) rings the handsets paired to it, and each of them makes calls as the phone's person. It takes one person. Its lines are worked out as a browser phone's are, and have no SIP account. A handset holds a socket to appedge, as a browser phone does, and gets a push when it rings with the app closed. The app phones need the database upgrade of schema 87; before it, their routes answer 503 `app_phones_not_ready`.

**Adding the phone.** Anyone who may add phones (`phone:create`) adds an app phone for a person with `POST /phones`, and may remove it. A person who may only read phones (`phone:read`, a member) may add one for themself, with their own credentials: `{ "kind": "app", "label": "…" }`. `people` is left out, or holds their own person: the directory entry linked to their login. Nothing else of the body is used. There is no setting for each organisation.

- 403 `not_your_phone` when `people` names anyone else, or the login is linked to no person.
- 409 `app_phone_exists` when the person already has an app phone, whoever added it. `detail.phoneId` is its id: pair the handset to that one.
- A member cannot change or remove the phone, only its handsets. Other kinds of phone still need `phone:create`.

**Pairing a handset.** The person signs in to the web app and chooses "Add my mobile". The web app's server looks for the person's app phone (`GET /phones?kind=app&entryId=…`) and adds one when there is none. Then it asks `POST /phones/{phoneId}/pairing-code` with the signed-in user's own credentials. It needs `phone:read`.

```json
{
  "code": "482913",
  "expires": 1797532161997,
  "server": "https://phone.example.net",
  "phone": "0b9a3c51-4c1e-4f0e-9d7a-3b8f6a1d2e4c",
  "person": { "id": "6f1d2c3b-4a5e-4f60-8b7c-9d0e1f2a3b4c", "name": "Priya Nair" },
  "organisation": { "name": "Example Ltd" }
}
```

- The web app shows the link `<scheme>://pair?server=<server>&code=<code>`, both parts URL-encoded, as a QR code. The scheme is the app's own (`aplisay`).
- The code is six digits, so that it can also be typed on the handset. It works once, for two minutes, and no two codes that work at the same time have the same digits. 503 `no_pairing_code` when no free code was found: try again.
- **Wrong codes are limited.** The API server counts them in the database, so the limit is the same however many copies of it and of appedge run. After 5 wrong codes from one address in 15 minutes, every code from that address is refused with 429 `pairing_locked`, also the right one, until fewer than 5 are left in the 15 minutes. After 60 wrong codes in a minute from all addresses together, every code is refused with 429 `pairing_paused` for up to a minute. A 429 has a `Retry-After` header and the same seconds as `detail.retryAfter`. A right code is never counted, and a refused request is not a try. An IPv6 address is counted by its /64. A request with no address counts towards the limit for all addresses only. The rows hold the address and are deleted after an hour. The count needs the schema 92 upgrade and then a restart of the API server: before both, nothing is counted here. Each copy of appedge also keeps its own limits, in memory.
- Only the phone's own person gets a code, as for a browser phone token (403 `not_your_phone`).
- Refusals: 404 for a phone that is not in the caller's organisation or was removed, 409 `not_an_app_phone`, 409 `phone_kind_not_available` before `2c`, 403 `phone_system_disabled`, 403 `organisation_deactivated`, and 503 `app_phones_not_configured` when `APPEDGE_PUBLIC_URL` is not set.

The app sends the code to appedge, which swaps it here (`POST /agent-db/pbx/app/pair`) for a device token, a hint token and a push key. The handset keeps them; this server keeps only a hash of each token. The device token gets the handset short access tokens from appedge. The hint token lets it report, with the app closed, that the phone is on another call. The push key seals the caller's name and number in a push, so Apple and Google cannot read them.

**The handsets of a phone.** `GET /phones/{phoneId}/devices` lists them: `{ "devices": [{ "id", "name", "platform", "pairedAt", "lastCheckedAt", "canRing" }] }`. It needs `phone:read`. `canRing` is true once the handset has given a push token. `DELETE /phones/{phoneId}/devices/{deviceId}` removes one: it stops ringing at once and can only come back by pairing again. The phone's own person may remove a handset with `phone:read`; anyone else needs `phone:update`.

A handset also stops for good when its phone is removed, when the phone rings first for someone other than the person it was paired for, or when that person's entry is linked to another login than the one that paired it. A handset stops while its person has no active login, or the organisation loses the phone system or is deactivated, and works again when that changes.

## A person's status

A person sets their status on a phone client: `available`, `away` or `dnd` (do not disturb), with an optional end. Do not disturb stops all their phones ringing, from the next call, and stops an agent's transfer to one line of a phone that rings for nobody else ([the routes for call control](#internal-routes-for-call-control)). Away changes only what others see: the people list of a phone client shows it. A status with an end is `available` once the end has passed; nothing is written then, and clients are not told. It is kept apart from the directory, so a change does not touch what call control's list of lines is worked out from. It needs the database upgrade of schema 88; before it every person is `available`, and setting a status answers 503 `person_status_not_ready`.

### What a mobile says of itself

The app on a handset says when the phone's own do not disturb would keep our ring quiet, and when the phone is on another call. It says so at each ring, and while it runs also when that changes. It is a hint, and not the person's status: a call to the person rings all their phones as before.

- **An agent** is told by `mobileDoNotDisturb` and `mobileOnAnotherCall` ([Whether people are free](#whether-people-are-free)).
- **Colleagues** are told in the people list of a phone client: by `mobileDnd`, and by the status `on_another_call`. That status is shown only for a person whose own status is `available`.
- **A hunt group** does not ring a member whose mobile is on do not disturb, on any of their phones, so that the caller does not wait for a phone that makes no sound. The plan lists each phone in `skipped` with the reason `mobile_do_not_disturb`, and `members` counts the person in `doNotDisturb`. A phone they share with another member still rings in that member's step. Another call changes nothing in a group.
- **A `ring_all` group** rings every member as before, since a silent phone keeps no one else waiting.
- **Do not disturb needs every handset** paired for the person to say so, as any other one still rings aloud. A handset that cannot tell counts as one that does not say so. Another call needs one.
- **It runs out.** Do not disturb is believed for 2 hours and another call for 10 minutes, unless the handset says it again. The app repeats it while it is so, but a phone may hold that back while the app is closed, so what is known between rings can be old. A hunt group that leaves a person out does not ring their handset either, so it can go on leaving them out for up to 2 hours after they turn do not disturb off, if the handset does not say so.
- **It needs the presence store** ([The presence store](#the-presence-store)). Without one, or when the store cannot say, the fields are left out. They are left out too when the organisation hides busy status. A hunt group still leaves the member out then.

## What appedge asks

appedge asks this server about a device under `/api/agent-db/pbx/app`, with `x-appedge-token` (`APPEDGE_SHARED_TOKEN`). That token opens nothing else. A refusal is a status with `{ "error", "code" }`. A device is an app handset, or a browser phone, whose device id is its phone id.

| Route | Use |
|---|---|
| `POST /agent-db/pbx/app/pair` | The body is `{ "code", "name", "platform", "address" }`: the pairing code (six digits), the handset's name (cut to 60 characters), `ios` or `android`, and its network address, for the record and for the count of wrong codes. The answer is `{ "paired": { "device", "deviceToken", "hintToken", "pushKey", "person": { "id", "name" }, "organisation": { "name" } }, "device": DeviceInfo }`. The tokens and the key are given once. 404 `bad_code` for a code that is not known, was used, has run out, or whose phone may no longer be used. 429 `pairing_locked` or `pairing_paused` after too many wrong codes, with `Retry-After` ([pairing a handset](#app-phones)) |
| `POST /agent-db/pbx/app/check-device` | The body is `{ "token" }`: a device token (`dt1.`) or a browser phone token (`bp1.`). The answer is the device, `DeviceInfo`: `{ "device", "phone", "person", "organisation", "brand", "kind", "platform" }`. `kind` is `app` or `browser`, and `platform` is `ios`, `android` or `browser`. For a browser phone, `device` and `phone` are the phone id. `person` is the directory entry id of the device's person, and `brand` the organisation's brand, left out when it has none. 401 `unknown_token` for a token that is not ours, a hint token among them, and `expired` for a browser phone token that has run out |
| `POST /agent-db/pbx/app/check-hint` | The body is `{ "token" }`, a hint token (`ht1.`). The answer is `DeviceInfo`. 401 `unknown_token` for anything else, a device token among them |
| `GET /agent-db/pbx/app/devices/{id}/profile` | What the client is told when it connects: `{ "person": { "id", "name" }, "lines": [{ "id", "label", "number", "extension" }], "status": { "set", "until" }, "emergency": { "numbers": ["999", "112"], "test" } }`. The lines are in key order, as on any phone: the person's own extension, then shared ones, then the overflow line. `number` is the number the line shows on a call out, and `extension` the line's extension. Each is left out when there is none. `status` is the person's own, with `until` when it ends. `test` is `PBX_EMERGENCY_STAND_IN`, left out when it is not set |
| `PUT /agent-db/pbx/app/devices/{id}/status` | The body is `{ "status": { "set", "until" } }`: `available`, `away` or `dnd`, and when it ends, in ms, from now to 400 days ahead. `until` is left out, or ignored for `available`, for no end. The answer is `{ "status" }`, the status in force now. 400 `bad_request` for anything else |
| `GET /agent-db/pbx/app/devices/{id}/people` | The directory of the device's organisation: `{ "people": [{ "id", "name", "extension", "status", "mobileDnd" }] }`, the people and teams that have an extension, by name, at most 500. `status` is a person's own: `available`, `away` or `dnd`, or `on_another_call` for one who is `available` and [whose mobile is on another call](#what-a-mobile-says-of-itself). `mobileDnd` is true when [their mobile is on its own do not disturb](#what-a-mobile-says-of-itself), and left out otherwise. `q` keeps those whose name holds it, or whose extension starts with it |
| `PUT /agent-db/pbx/app/devices/{id}/push` | The body is `{ "push": { "type", "token", "sandbox" } }`: `apns` or `fcm`, the token, and `sandbox` for Apple's test service. It replaces the one before. 204. 400 `no_push` for a browser phone |
| `POST /agent-db/pbx/app/devices/{id}/push/drop` | The body is `{ "token" }`, a push token that Apple or Google said is dead. It is dropped only if it is still the device's token, so a late report about an old token never drops a new one. 204 |
| `GET /agent-db/pbx/app/phones/{id}/devices` | The devices to push a ring to: `{ "devices": [{ ...DeviceInfo, "push", "pushKey" }] }`. `pushKey` is 32 bytes as base64. `push` is left out until the device gives one. A removed device is left out, and a phone that may not be used has none. On the ring path |
| `GET /agent-db/pbx/app/devices/{id}/recent` | The person's own calls, newest first, 50 a page: `{ "calls": [{ "id", "direction", "line", "other": { "name", "number" }, "at", "seconds", "missed" }], "more" }`. `before` is the `at` of the last call of the page before, in ms. "Own" is the rule of [who sees calls](#who-sees-calls), for the device's person, whatever their role. `missed` is a call in that ended with nobody answering. `seconds` is 0 for a call not answered |
| `POST /agent-db/pbx/app/changes` | The change feed, below. The body is `{ "after", "waitMs" }` |

Every route that names a device answers 404 `no_device` for an id that is no device, and 403 `removed` for a device that was removed; whose phone was removed, is no longer of its kind, or rings first for another person than the one it was paired for; whose person is gone, has no login, or whose login is not active; whose organisation lost the phone system or is deactivated; and on a server before `2b` for a browser phone, or `2c` for an app phone. `check-device` also answers 403 `removed` when a browser phone now rings for another person than the one its token was made for. appedge asks for the profile each time a client connects.

### The change feed

appedge holds a request open to `POST /agent-db/pbx/app/changes` for what it must act on at once. Each change is one of:

| Change | Written when |
|---|---|
| `{ "kind": "device_removed", "device" }` | A handset is removed, or stops for good after a directory write. Also a browser phone, by its phone id, when it is removed or rings first for someone else |
| `{ "kind": "person_removed", "person" }` | The person's entry loses its login, or is linked to another login (a first login is not a removal); their login is no longer active or moves to another organisation; their organisation loses the phone system or is deactivated. Only people a browser or app phone rings for first, but for a login that stops |
| `{ "kind": "lines", "person" }` | After any directory write that changes something: for each person a browser or app phone rings for first. appedge then asks for their profile again |
| `{ "kind": "status", "person", "status" }` | The person sets their status. `status` is the one in force |

It is read by cursor, not claimed: every copy of appedge sees every change. `after: ""` answers at once with the cursor for now and no changes. With a cursor, the answer is the changes after it as soon as there are any, at most 500 and in the order they were written, or an empty list after `waitMs` (at most 30000). Use `next` as the following `after`. A cursor lasts a day; one that is older, or not ours, gets 400 `bad_cursor`, and appedge starts again from now. Changes are kept two days. A change made while appedge was down is still caught: every client says hello again, which asks for its profile. The feed needs the database upgrade of schema 89; before it, it answers 503 `app_changes_not_ready`, and nothing is written.

**Testing appedge against this server.** appedge's contract test runs against a real API server on a test database. `tools/app-test-fixture.mjs new-code` makes a pairing code for a person with an app phone, the first time making an organisation, the person and the phone; `remove-device <id>` removes a handset. It refuses a database whose name does not hold `test`.

## Internal routes for call control

These are under `/api/agent-db/pbx`. They take `x-callctl-token` only. The workers' `x-shared-token` does not open them, and the call control token opens nothing else. With `CALLCTL_SHARED_TOKEN` unset they are closed.

| Route | Use |
|---|---|
| `POST /agent-db/pbx/resolve` | What should this call do? The body is `{ callId, request }`. `request.kind` is `number` (a call in on a trunk: `calledNumber`, `trunkId`, `callerId`), `registration` (a call in from a registration: `registrationId`, `calledNumber`, `callerId`), `dialled` (digits from a line: `fromEndpoint`, or `fromLine` and `fromPhone` for a browser phone, and `digits`), `extension` or `line` (follow-ups about a call in progress), `agentTarget` (where a transfer goes for an agent on a call that call control keeps: `organisationId`, `instanceId`, `target`, `callerId`, `calledNumber`, `hop`), or `transfer` (where a person sends the call they are on, from their phone: see [a person's transfer](#a-persons-transfer)) |
| `POST /agent-db/pbx/outbound-authorisation` | May this leg to an outside number be placed? The same policy the agent workers use. The caller must fail closed |
| `POST /agent-db/pbx/calls` | Record a call, or an answered leg of one (`parentId`). The caller chooses the id, so a write sent twice is one row |
| `POST /agent-db/pbx/calls/{callId}/events` | Things that happened on a call and are not rows of their own, such as a phone that rang and was not answered. An outside leg that was not answered or not dialled gives back its place in the organisation's calls in progress ([outbound call authorisation](outbound-call-authorisation.md#the-organisations-outbound-policy)) |
| `POST /agent-db/pbx/calls/{callId}/end` | The call or leg has ended. It writes the call's usage. Any end may carry `transcribedMs`. A second end of the call itself, sent once its recording is stored, carries `recordedMs` ([billing](billing-calls-from-usage.md#the-phone-system)) |
| `PUT /agent-db/pbx/calls/{callId}/recording` | The call's recording is finished and in the recording store. See [the recording of a call](#the-recording-of-a-call) |
| `POST /agent-db/pbx/calls/{callId}/transcript` | What the parties of a call said. See [the transcript of a call](#the-transcript-of-a-call) |
| `GET /agent-db/pbx/lines` | Every desk phone and browser phone line with the number it shows. See [the list of lines](#the-list-of-lines) |
| `POST /agent-db/pbx/resync/claim` | Which desk phones should be told to fetch their settings? The request may be held open. See [phone provisioning](phone-provisioning.md#telling-a-phone-that-its-settings-changed) |

`POST /agent-db/pbx/lockouts` is under the same path but takes the SIP edge's `x-sipedge-token` only, and that token opens nothing else. See [Line alarms](#line-alarms).

The routes under `/agent-db/pbx/app` are under the same path too, but take appedge's `x-appedge-token` only. That token opens nothing else, and the call control token does not open them. See [Browser phones](#browser-phones).

`resolve` always answers 200 with a plan for a request it could decide. `action` is one of:

| `action` | Meaning |
|---|---|
| `ring` | Ring the legs of `ring.steps`, in order. A leg names a line of a phone (`lineId`, `lineNumber`, `key`, the SIP `endpoint`, and what to `display`) or an outside number. When the last step ends unanswered, do what `noAnswer` says: `{ "kind": "release" }`; `{ "kind": "extension", "extensionId", "number" }`, then ask again with `request.kind: "extension"` and `hop` one more; or `{ "kind": "external", "number", "presentNumber", "fallbackPresentNumber", "outside": true }`, one outside leg as for `forward` |
| `outside` | A call from a line to an outside number. `outside.presentNumber` is the number to show. For `agentTarget`, an agent's transfer to an outside number, already judged by the outbound rules: `outside.number` to dial, `outside.presentNumber` the caller's number, `outside.fallbackPresentNumber` the number the call came in on (the one the rules were asked about, shown if the carrier refuses the caller's), and `outside.trunkId` |
| `emergency` | A 999 or 112 call. Always answered, whatever the organisation's switches and whatever the state of the number's [emergency address record](emergency-records.md). `emergency.presentNumber` is the number to show and `emergency.addressState` is the state of its record |
| `connection` | Send the digits to the organisation's own phone system |
| `agent` | Hand the call to an agent. `agent` names it: `instanceId`, `agentId` and `runtime`. For a call that goes straight to an agent (see below), and from `PBX_RELEASE=2` for an extension of type `agent` and for an agent named in `outOfHours` or `before`. An agent named in `noAnswer` comes in the `noAnswer` block, as `{ "kind": "agent", "instanceId", "agentId", "runtime", … }` with the same fields. `keep` is true when call control keeps the call while the agent talks on it, in place of handing it to the worker: from `PBX_RELEASE=2`, for an organisation with the phone system on, and never for a call from a registration. `recording` says whether the agent's own settings ask for the call to be recorded (the instance's `recording.enabled`, else the agent's `options.recording.enabled`), and `recordingKeyed` whether they name a key of their own. The key itself is never in a plan |
| `forward` | One outside leg to `forward.number`. As for an outside leg of a ring step, `forward.presentNumber` is the number to show (the caller's for a call in from outside, else the extension's) and `forward.fallbackPresentNumber` is the extension's own: call control asks the outbound authorisation about that one, and shows it if the carrier refuses the caller's. Given for an extension of type `forward`, and for an outside number named in `outOfHours` or `before` |
| `refuse` | The call cannot be routed. `reason` says why, for example `number_not_routed`, `phone_system_disabled`, `charge_unpaid` (a monthly charge unpaid for 30 days; emergency calls still go out), or `organisation_deactivated` (see below) |

**An agent's transfer target (`agentTarget`).** `target` is the value the agent's transfer builtin worked out, from a static setting or from metadata, never from the model. `ext:<number>` rings that extension of the organisation, of any type. `line:<number>` rings that one line, unless everyone its phone rings for is on do not disturb: then it is refused with `do_not_disturb`. Call control gives the agent that reason as it gives the reason of a transfer nobody answers (`transfer.failed`, or `consult.failed` for a consult), and the agent keeps the caller. Digits that are the number of a live extension (any type but `connection`) ring it too. Any other digits are an outside number, judged by the organisation's outbound policy and by the agent's own `outboundCallFilter`, which can only narrow it. 999, 112, the emergency stand-in and short codes are refused with `target_not_allowed`, whichever form they come in. Other refusals: `agent_not_available` (the instance is not the organisation's, or its agent is gone), `phone_system_disabled`, `extension_not_found`, `line_not_found`, `invalid_target`, `too_many_hops`, `target_held_inside` (a number the platform holds, with `PBX_HELD_NUMBERS_STAY_INSIDE` set: not yet followed for a transfer), and the outbound rules' own code, with their decision in `authorisation`.

From `PBX_RELEASE=3`, a plan with `action` `ring`, `forward` or `outside` also says what call control does on the call it makes: `holdMusic: true`, the other party hears music while one party holds, and `phoneTransfers: true`, a person may transfer the call from their phone. Neither is on an emergency call, a call to an agent, or a refusal.

The plan applies what the directory knows: members, phones, lines, do-not-ring rules, and the extensions an outside number rings for. It does not know whether a phone is busy or connected. Call control filters the legs by that.

An outside leg of a ring step, such as a person's mobile, has two numbers. `presentNumber` is the number to show: the caller's for a call in from outside, unless the phone is set to show the extension's. `fallbackPresentNumber` is the extension's own number: call control asks the outbound authorisation about that one, and shows it if the carrier refuses the caller's. An extension with no number to show has no number of its own. For a call that came in on a number (`kind: "number"`), the plan then gives the number the call came in on, in both places where it would give the extension's. For any other call to such an extension, `fallbackPresentNumber` is null.

A request with `kind: "extension"` asks again for a call that call control already holds, after an extension's `noAnswer` named another extension. It names the organisation and the extension, with `callerId`, `hop`, and two fields that keep the caller as the first plan had it: `calledNumber`, the number a call from outside came in on, and `fromEndpoint`, the line a call from a phone was dialled on (`fromLine` and `fromPhone` for a browser phone). With the line, the plan's `caller` and `from` are those of that line, its phone does not ring, and an outside leg shows the extension's number. A line of another organisation is ignored.

**Who is calling.** `caller` has the caller's `number` and `display`, and `internal`, true for a call from a line. For a call from a line, `display` is the label of that line's key: a person's own line has the number in it, and every label is cut to the length of the phone's keys. So `caller.name` gives the whole name of the person or team, with no number. A leg's `display` has the same two: `caller`, the label, and `callerName`, the name. A phone that shows a name and a number apart, such as a browser phone or the app, takes `callerName`. An outside caller has no name.

Every plan for digits dialled on a line has a `from` block: the line, its phone, the extension it calls as, and `from.presentNumber`, the number that line shows on a call out. It is there for an internal call too, so call control can keep it for an emergency call it has to place with no plan. It is null when the line has no number to show.

A call out that would show a number the organisation does not hold, or holds on a trunk the leg may not show it on, is refused by the outbound authorisation with `caller_id_not_owned`, not by the plan ([the number a call shows](outbound-call-authorisation.md#the-number-a-call-shows)). One that would show a number that is not enabled for outbound calling (the `outbound` flag of the phone endpoint) is refused there with `caller_id_outbound_off`: that covers a call a line places and an outside leg of a ring step, such as a person's mobile. One that would show a number whose emergency address record was rejected is refused there too, with `emergency_record_rejected`. One that would leave by a trunk that is not marked as the platform's or a customer's own is refused there with `trunk_not_marked`. An emergency plan is never refused for any of these. A call that stays inside the platform is never refused with `caller_id_not_owned` or `caller_id_outbound_off` ([a call to a number the platform holds](#a-call-to-a-number-the-platform-holds)).

A phone never rings for a call it places. When a line dials an extension that its own phone rings for, such as a team its user belongs to, the plan leaves that phone out and lists it in `skipped` with the reason `caller_phone`. The user's other phones still ring.

A person on do not disturb (see [a person's status](#a-persons-status)) is rung on no phone: the plan lists each of their phones in `skipped` with the reason `do_not_disturb`. A phone they share with someone else still rings for that other person's calls. A transfer to one line by its number, an agent's `line:<number>` target or `request.kind: "line"`, is refused with the reason `do_not_disturb` when every person the phone rings for is on do not disturb. The refusal carries `target` and lists each of those people in `skipped`. A phone that also rings for someone who is not on do not disturb still rings. The phone's [do-not-ring rules](#do-not-ring-rules) are not applied to such a transfer, since the line was named. In a hunt group, a member whose [mobile is on its own do not disturb](#what-a-mobile-says-of-itself) is left out in the same way, with the reason `mobile_do_not_disturb`. The steps of members with no phone to ring come last.

A refusal of digits dialled on a known line has the same `caller` and `from` as any other plan for that line, with `from.presentNumber`, the number the line shows on a call out. That holds for `organisation_deactivated`, `phone_system_disabled` and `charge_unpaid` as well as for `invalid_number` and `no_caller_id`. Call control keeps the number from every plan, so an emergency call it must place with no plan still shows it.

### A deactivated organisation

When an organisation is deactivated (`DELETE /organisations/{id}`, or `status` set to `deactivated`), its phones take no calls. `resolve` refuses with `organisation_deactivated` every call the phone system would carry for it: calls out, calls between extensions, calls in to the numbers of its extensions, and the follow-ups about a call in progress. 999 and 112 still go out. A call to a number an agent listens on is not a phone system call, and is answered as before. `rings-now` shows that calls are not put through.

A call from one of its registrations to an agent (`registration`) is refused too, with `organisation_deactivated` and no `organisationId`.

Only `deactivated` does this. A `suspended` or `provisional` organisation's phones work as before.

The lines stay registered and the phones still fetch their settings, so an emergency call can still be made. Call control answers a refused call with SIP 480, as it does for `charge_unpaid`. It records the call, at no charge.

### The emergency stand-in

`PBX_EMERGENCY_STAND_IN` names digits that a desk phone dials to test the emergency route without dialling 999 or 112. Call control has a setting of its own with the same digits, and sends the call to a test number of the operator's choosing, in every other way as it would send a 999 call.

- **The plan.** Digits dialled on a line that are exactly the stand-in get the plan a 999 call gets: `action: "emergency"`, decided before the organisation's switches are looked at, with `emergency.number` set to the stand-in's digits.
- **999 and 112 do not change.** The setting adds one string. It switches nothing on.
- **The form.** 3 to 8 digits that do not start with 0 or 1, and do not begin with 999 or 911. 0 starts a national number, and every UK short code but 999 starts with 1. The server does not start with any other value, and logs a warning at start when it is set.
- **Extensions.** While it is set, no extension can be created on the stand-in's digits or moved to them. An extension that already has them keeps them, but a call dialled from a line to those digits gets the emergency plan.
- **One place for the numbers.** This server gives the emergency numbers and the stand-in, as `emergency: { "numbers": ["999", "112"], "test" }`, in the profile of every phone client (`GET /agent-db/pbx/app/devices/{id}/profile`) and with every page of the list of lines for call control (`GET /agent-db/pbx/lines`). appedge tells each client what the profile says, in place of its own settings. `test` is left out when the setting is not set or not good. So the stand-in is set here, and a test call from a desk phone, a browser phone or an app tests the same digits.
- **Call control.** Call control decides first which call is an emergency call, and still has a setting of its own with the digits, and the test number the call goes to. If call control has the stand-in and this server does not, the plan is an ordinary one, or a refusal, and the call still goes with the number the line showed on its last call. If this server has it and call control does not, call control refuses the plan with 500, as it refuses any emergency plan while emergency calls are off. Set the same digits on both, until call control takes them from the list of lines.
- **The record.** Call control marks the call `standIn: true` (see [What a call read shows](#what-a-call-read-shows)).

Leave it unset. Set it for a route test only, and remove it straight after: while it is set, anyone on a desk phone who dials those digits calls the test number, and call control applies no outbound policy and no limits to the call.

### Short codes

`PBX_SHORT_CODES` lists the UK short codes a desk phone may call, such as `101,111`. It is empty by default, and a short code is then refused with `invalid_number`, as before.

- **The form.** Each entry is a code, or a code and the form the trunk takes it in: `101`, `101=44101` or `101=+44101`. No other form is allowed, so an entry can only ever call its own code. The server does not start with a bad entry. It refuses 999, 112 and 911, which have their own path; anything that is not a UK short code (see [Numbers an extension cannot use](#numbers-an-extension-cannot-use)); directory enquiries (118); and the codes that act on the caller's own line at the exchange (141, 1470 to 1479, 1571).
- **The plan.** Digits dialled on a line that are exactly a listed code get `action: "outside"`, with `outside.number` set to the code, `outside.presentNumber` to the number the line shows, and `outside.shortCode` (`code`, `dial`). A line that shows no number is refused with `no_caller_id`. The organisation's switches apply as to any call: a code is refused when the phone system is off, the organisation is deactivated, or its phones are stopped for an unpaid charge. 999, 112 and the emergency stand-in are decided before all of this, and do not change.
- **Extensions.** A listed code wins over an extension on the same digits. Short codes are already kept from new extensions, but an older extension, or a `connection` extension, may still sit on one. `tools/agent-admin.js reserved-extensions` lists them.
- **The authorisation.** Call control asks `outbound-authorisation` as for any call out. The leg is allowed with the code `short_code`, on the trunk named by `PBX_SHORT_CODE_TRUNK`, or else on the trunk of the number the line shows. The organisation's outbound policy, its limits and number filter, the trunk's filter and the `outbound` flag of the number do not refuse it. The decision is still written, so the limits count the call as they count any call out. It is refused with `phone_system_disabled`, with `no_caller_id` when the line shows no number of the organisation, and with `short_code_no_trunk` when no trunk is found.
- **Agents.** An agent can never call or transfer to a short code. The setting does not change the workers' authorisation.
- **The record and usage.** The call is a call out to the code: `direction: "out"`, the code as the number called, and `shortCode` on the call and its leg (see [What a call read shows](#what-a-call-read-shows)). The leg is metered as any call out on a `chargeable` trunk. A rate card's destination tariff prices it by the prefix `44` and the code, such as `44101`. A prefix such as `441` matches it too, so give each code its own prefix.

### A call that belongs to an agent

A number rings an extension or an agent, never both. So a `number` request has three answers:

- The number rings an extension: the plan of that extension, as above.
- An agent listens on the number: `action: "agent"`. The plan has `planId`, `ttlSeconds`, `organisationId` and the `agent` block, and nothing else.
- Neither: `refuse` with `number_not_routed`.

The agent answer does not need the phone system. It is given for every organisation, whatever its capabilities and whatever `PBX_RELEASE` is.

Call control hands the call to the Pipecat worker beside the engine that holds it. [voiceblender-integration.md](voiceblender-integration.md#behind-call-control) has that request.

The number is found by number and trunk, with the same lookup the agent workers use (`GET /agent-db/phone-endpoints?number=&trunkId=`). So call control and a worker find the same agent for the same call. `trunkId` may hold several candidates separated by `;`, as it may there.

A `registration` request is for a call that arrives from a registration and not on a trunk. `registrationId` is the id of the registration (the value of the call's `X-Aplisay-PhoneRegistration` header). The answer follows the workers' order:

1. The agent that listens on the registration.
2. If there is none and the registration is a trunk, the agent that listens on `calledNumber` on that trunk.

A number is never looked up without a trunk. The request names none: the trunk is the registration's own. A call from a registration to an extension is not supported yet.

The four refusals below carry no `organisationId`. Call control records a refused call that names an organisation as a phone system call, and these are not phone system calls.

| `reason` | Meaning |
|---|---|
| `agent_not_available` | The instance is gone, or its agent is |
| `runtime_not_supported` | The agent runs on a runtime that call control cannot hand a call to. Only `pipecat` is supported |
| `registration_not_found` | No registration has that id. The SIP account of a desk phone line is not a registration |
| `registration_not_routed` | No agent listens on the registration, or on the number called on it |

A phone system call is one `calls` row with no agent, model name `telephony:pbx-call` and platform `pbx`. Every call and answered leg writes usage when it ends: a leg out to an outside number is charged, and the rest is written at nothing. Each extension but a `connection` has a monthly charge. See [billing](billing-calls-from-usage.md#the-phone-system).

### A person's transfer

`request.kind = "transfer"` asks where a person sends the call they are on: a desk phone's transfer, or a browser phone's. The request names the line the call is on, by its SIP username (`fromEndpoint`) or by the ids of the line and its phone (`fromLine` and `fromPhone`), which are used when the username is not given or not known. Unlike `dialled`, the ids are taken for a phone of any kind: call control reads them from the leg it holds, not from a client. The request also gives `target`, the digits the person gave, `ext:<number>`, or `person:<id>` for a directory entry they picked, with `callerId`, the number of the party being transferred, `calledNumber` when the call came in on one of the organisation's numbers, and `hop`. The organisation is the line's.

| Target | Plan |
|---|---|
| A live extension of the organisation | The plan for a call to that extension, with the transferred party as the caller. The phone that transfers does not ring (`caller_phone` in `skipped`). Do-not-ring rules apply as for any call |
| An agent extension | The agent plan |
| An outside number | `action: "outside"`, as for digits dialled on that line: `outside.number`, `outside.presentNumber` the transferred party's number (the line's own when there is none), and `outside.fallbackPresentNumber` the line's own number. Call control must still ask `outbound-authorisation` from that line |

With `consult: true` the person speaks to the target before the transfer. The target is then called by the line, as if its digits had been dialled there: an extension's phones show the person, and an outside number is shown the line's own number.

Every plan for a transfer carries `transfer.by`: the line, the phone, the line's extension and its label, so the call record can say who sent the call on.

Refusals: `feature_not_available` before `PBX_RELEASE=3`; `line_not_found`; `target_not_allowed` for 999, 112, the emergency stand-in and short codes; `invalid_target` for a form it does not take, `line:` among them; `extension_not_found` for `ext:` digits that are no extension, and for a `person:` with none; and the refusals of a call dialled on the line (`invalid_number`, `no_caller_id`, `phone_system_disabled`).

### A call to a number the platform holds

Off unless the deployment sets `PBX_HELD_NUMBERS_STAY_INSIDE`.

With it on, the outbound authorisation refuses a trunk leg to a number this platform holds, with `destination_held` and an `inside` block: `number` and `trunkId` ([outbound call authorisation](outbound-call-authorisation.md#a-number-the-platform-holds)). The plan itself does not change: digits dialled on a line still give `action: "outside"`, and a forward or an outside number of a person is given as it is with the setting off. Call control learns that the leg stays inside when it asks about the leg.

A number answered by an agent on any runtime but `pipecat` is not counted as held. Call control cannot hand a call to such an agent, so the call goes out on a trunk and reaches the agent as any call in does. An extension that sends its calls to such an agent is another matter: the call stays inside, and the plan refuses it with `runtime_not_supported`.

Each leg that stays inside counts in the calls a minute of the outbound policy of the organisation that places it, with its outside calls. At that limit the answer is `calls_per_minute_limit` with no `inside` block. Call control treats it as any other refusal: no leg, and no hand-over ([outbound call authorisation](outbound-call-authorisation.md#a-number-the-platform-holds)).

Call control then delivers the call as a call in to that number. It asks `resolve` with `kind: "number"`, the `calledNumber` and `trunkId` of the `inside` block, the number the leg would have shown as `callerId`, and `hop`. The server takes that `callerId` as it is sent, as it does for a call from outside. The answer is the plan an outside caller would get: the extension's ring plan or the agent, in the organisation that has the number, with the caller shown as an outside caller. A number with no route is refused, as it is for a call from outside.

`hop` is how many times the call has been handed over like this: 1 the first time. With the setting on, a `number` request with a `hop` above 5 is refused with `too_many_hops`, and redirects between extensions in the plan count on from it. This stops two numbers that forward to each other. With the setting off, `hop` on a `number` request is ignored.

The server does not keep the count. Call control carries it for the life of the call and sends one more on each hand-over. A request with no `hop`, or with one that is not a number, starts at 0. The plan does not say how many redirects it made. When the number is one an agent listens on, the `too_many_hops` refusal carries no `organisationId`, like the agent refusals above.

The calls a minute limit above is the server's own backstop, and needs no count from call control. It does not replace the count. It ends a chain only when one organisation in it places more legs in a minute than its limit, so a slower chain goes on. So turn the setting on only where call control sends `hop` on each hand-over.

Each side has its own call record, in its own organisation. Call control records the leg on the caller's side with `kind: "inside"` and no `outboundTrunkId`. A leg with no trunk is written at no charge. A leg that names a trunk flagged `chargeable` is charged, whatever its kind.

### The list of lines

`GET /agent-db/pbx/lines` gives every line of a desk phone, browser phone or app phone with the number it shows on a call out. Call control reads it when it starts and every few minutes, and keeps the number of each line. An emergency call that it has to place with no plan then still shows a number, also from a line that has made no call since call control started.

```json
{
  "lines": [
    {
      "username": "l4f1c9e2a7b3d5e6f8a0",
      "line": "...",
      "phone": "...",
      "phoneKind": "deskphone",
      "organisationId": "0d8f4171-54c3-45b4-8d5e-87e84b98c324",
      "from": { "lineId": "...", "lineNumber": 100012, "phoneId": "...", "extensionId": "...", "extensionNumber": "201", "presentNumber": "+442079460820" },
      "caller": { "number": "201", "display": "Priya N. 201", "name": "Priya Nair", "internal": true }
    }
  ],
  "next": "o1-MGQ4ZjQxNzEtNTRjMy00NWI0LThkNWUtODdlODRiOThjMzI0",
  "emergency": { "numbers": ["999", "112"] }
}
```

- `username` is the SIP username of the line's account: what `resolve` takes as `fromEndpoint`. A browser or app phone's line has no SIP account and no `username`.
- `line` and `phone` are the ids of the line and its phone: what `resolve` takes as `fromLine` and `fromPhone`. `phoneKind` is the kind of the phone, `deskphone`, `browser` or `app`.
- `from` and `caller` are the blocks that a plan for a call from that line carries. `from.presentNumber` is null when the line has no number to show.
- An outside number, such as a mobile, has no line here.
- An organisation's lines are listed whatever its switches: also with the phone system off, a charge unpaid, or the organisation deactivated. An emergency plan is still given for those lines.
- The state of a number's emergency address record is not here. The plan for the call gives it.

`emergency` is the emergency numbers and the stand-in, the same on every page and in every phone client's profile (see [the emergency stand-in](#the-emergency-stand-in)).

Paging is by organisation. `limit` is how many organisations a page holds, not how many lines: from 1 to 100, and 25 when absent. A page holds every line of each of its organisations, in organisation order and then line order. `next` is the `after` of the following page, and null on the last page. Treat it as opaque.

A pass is not one moment: each page is worked out when it is asked for. If a phone moves between organisations while a pass runs, its lines can be in that pass twice or not at all. The next pass puts it right.

| Answer | When |
|---|---|
| 200 | A page |
| 400 `bad_request` | `limit` is out of range, or `after` is not a `next` this route gave. `field` says which |
| 403 | The token check, before the route |
| 503 `phone_system_not_ready` | The database needs the phone system upgrade |

**What a pass costs.** The blocks come from an organisation's whole directory, about fifteen queries. So the server keeps each organisation's lines in memory, with a marker made from the rows they are worked out from, and reads the directory again only when the marker moves. A pass with nothing changed is two queries a page. Each API server process keeps its own, so the first pass after a process starts reads every directory. A kept organisation is read again after six hours whatever its marker says.

### The recording of a call

Call control records a call with no agent, and from `PBX_RELEASE=2` a call it keeps while an agent talks on it (`keep` in the plan): when the extension asks for a recording, or the agent's own settings do. One recording covers every part of such a call, the agent's and each person's. The agent's own recording key (`recordingKeyed`) is not used for it: the file is encrypted under a key the server holds, as for any phone system call, so the server can play it. Its finishing command encodes, encrypts and uploads the file in the format of [`lib/recording/CONTRACT.md`](../lib/recording/CONTRACT.md). It then sends `PUT /agent-db/pbx/calls/{callId}/recording` with `{ organisationId, recordingId, encryptionKey }`. `recordingId` is the object's name in the recording store and must contain the call id. `encryptionKey` is the object's 32 byte key in base64. From then on `GET /calls/{callId}/recording` plays the file to whoever [sees the call](#who-sees-calls) and may download recordings.

The sender deletes its file on any 4xx answer and keeps it on a 5xx or no answer. So the route checks and stores in one statement, and answers like this:

| Answer | When | Stored |
|---|---|---|
| 200 `{ callId, recordingId }` | The call had no recording. Also when it holds this same name already, so a request sent twice is safe | Yes |
| 409 `{ error, code: "recording_exists", recordingId }` | The call holds another file. `recordingId` is the name it holds | No |
| 404 `not_found` | No such call, another organisation's call, a leg, an agent's call, or a call that was deleted | No |
| 400 `bad_request` | The body or the call id is not as above | No |
| 403 | The token check, before the route | No |
| 5xx | The write failed, or its result is not known | Not known |

A call takes one recording. Only the call itself takes it, never a leg. The route does not check that the name is under this server's `RECORDING_STORAGE_PATH`: the finishing command must write to the same store.

After a 200, call control sends the length of the stored file as `recordedMs` on a second end of the call, with no `endedAt`. That writes the recording's usage row. A recording that is not stored sends no length and is not charged ([billing](billing-calls-from-usage.md#the-phone-system)).

### The transcript of a call

An extension with `params.record` and `params.transcribe` both true asks for a transcript: the plan's `recording` block is then `{ "record": true, "transcribe": {} }`. With `record` false there is no `transcribe`, whatever the setting says. The same holds on a database without the schema 82 upgrade. Call control uses its own default language.

Call control transcribes each party of the call apart, and sends each final text with `POST /agent-db/pbx/calls/{callId}/transcript`:

```json
{ "texts": [
  { "id": "<uuid>", "leg": "<uuid>", "text": "hello there", "at": "2026-11-27T10:15:02.200Z" }
] }
```

- `id` is chosen by the caller. A text whose id is already stored on the call is skipped, so a request sent twice, or twice at once, stores each text once.
- `leg` is the row that spoke: the call's own id for the caller, or the id of an answered leg of this call.
- `text` is 1 to 4000 characters. `at` is when the words began. Absent means the time the text arrived.
- At most 200 texts in one request. `party`, `startMs` and `endMs` may be sent and are not stored.

One bad text refuses the whole request, and nothing of it is stored.

| Answer | When |
|---|---|
| 200 `{ stored, duplicates }` | The texts are stored. A call that has ended still takes texts |
| 400 `bad_request` | The list is empty or too long, or a text has a bad `id`, `leg`, `text` or `at` |
| 404 `not_found` | No such phone system call, a leg (only the call itself takes a transcript), a call that was erased, or a `leg` that is not this call or one of its legs |
| 403 | The token check, before the route |
| 503 `phone_system_not_ready` | The database has not had the schema 82 upgrade |

Each text is a row of the call's transaction log: `type` is `user`, `data` is the text, `isFinal` is true, `createdAt` is `at`, `speaker` is `leg` and `sourceId` is `id`. The rows are on the call, never on a leg, so `GET /calls/{callId}/logs` gives the whole call in the order the words began. To name a speaker, read the call row that `speaker` points at: the call itself is the caller, and a leg from `GET /calls/{callId}/linked` is the party that answered. The transcript shows to whoever [sees the call](#who-sees-calls) and has the right `recording:download`, which is what the call's recording needs. A caller who sees the call without that right still gets the call and its legs, and `GET /calls/{callId}/logs` answers 200 with the rows that have no `speaker`: the texts are left out. The `support` role is one such caller. The transcript of an agent's call is not changed by this: its rows have no `speaker` and need `call:read` only.

Erasing a call (`DELETE /calls/{callId}`) deletes its transcript with it, and the route then answers 404 for that call. An erasure and a write take the same lock on the call, so a text that arrives during an erasure does not stay.

The seconds transcribed are charged from `transcribedMs` on the end of the call or leg ([billing](billing-calls-from-usage.md#the-phone-system)), not from this route.

### A call's events

`GET /calls/{callId}/events` gives what happened on a call, oldest first, as `{ events: [{ id, type, at, data }] }`. Call control sends the events (`POST /agent-db/pbx/calls/{callId}/events`), on the call's own id. Its `RECORDS.md` lists the types and their meaning. They include each phone or number that rang (`leg_rang`), which one answered (`leg_answered`), each that rang and did not take the call and why (`leg_not_answered`), a leg the plan left out and why (`leg_skipped`), a refusal (`refused`), hold, a transfer from a person's phone (`transferred`, or `transfer_failed` and why), a person speaking to a colleague before one (`consult_started`, and `consult_ended` when they went back), and the recording. A person's attended transfer joins the other parties of the phone's two calls: one call goes on, the other ends, and both have the event, each naming the other by its call id.

`data` shows only these keys, each when call control sent it: `party`, `kind`, `entryId`, `phoneId`, `phoneLabel`, `lineId`, `lineNumber`, `key`, `number`, `presentNumber`, `reason`, `code`, `action`, `tracks`, `try`, `target` (the digits a transfer went to), and `from` and `joined` (the id of a transferring phone's other call). Anything else stored there is not shown: the engine's ids for its legs, call control's id for the plan's leg, and the engine's error text.

The events show to whoever sees the call ([who sees calls](#who-sees-calls)). The route answers 404 for a call its caller may not see and for a deleted call, as for a call that does not exist. An agent call, a leg, and a call on a database without the phone system schema steps, have no events.

## Who sees calls

The calls routes (`GET /calls`, `GET /calls/{callId}`, `/linked`, `/events`, `/logs`, `/invocation-log` and `/recording`) apply one rule to phone system calls. Agent calls show as before.

| Who | Sees |
|---|---|
| A principal with `call: readOthers`: the `owner`, `textOnly`, `audioOnly`, `orgAdmin`, `superAdmin` and `support` roles | Every call in its scope |
| Anyone else, such as a `member` | Agent calls, and a phone system call that involves the directory person linked to their login |

A phone system call involves a person when:

- it was made to an extension the person owns (the extension's `entryId` is the person);
- it was placed from one of the person's phones, or from a line of an extension the person owns;
- its answered leg rang for the person. On a shared extension, such as a team's, only the member who answered sees the call, from the moment the leg answers. A mobile that waits for its key counts once the key comes. A call to a shared extension that nobody answered shows only to those who see every call.

A login with no linked person sees no phone system calls. A leg row shows when its call does. A recording or a transcript shows to whoever sees its call and has `recording:download`: for a call that is not seen the recording route answers 404, and the transcript and invocation log routes answer an empty list. `POST /agents/{id}/invoke` with a `callId` answers 404 for a call its caller cannot see, as for a call that does not exist.

### What a call read shows

`GET /calls`, `GET /calls/{callId}` and `/linked` give a phone system call or leg a `metadata.pbx` block, to whoever sees the call. An agent call, and a deleted call, has no `metadata`.

Call control sends these facts with the call's writes (`POST /agent-db/pbx/calls`), and the end route adds `endReason` and `answered`. They are stored under `metadata.pbx`. The read shows only the keys below, each when call control sent it. Call control's own list of the names and their values is `RECORDS.md` in its source.

| Key | On | What |
|---|---|---|
| `direction` | The call | `in` (from a carrier or a registration), `internal` (from a phone to an extension), `out` (from a phone to an outside number), `emergency` |
| `extensionId`, `extensionNumber`, `extensionName` | The call | The extension it was made to |
| `fromLineId`, `fromLineNumber`, `fromPhoneId`, `fromExtensionNumber` | The call | The line and phone it was made from, for a call from a phone |
| `presentNumber` | An emergency call, a mobile leg | The number it showed. Absent when it was withheld |
| `addressState` | An emergency call | The state of that number's 999 record when the call was placed |
| `numberFrom` | An emergency call | `plan`, `kept` (from the line's last plan) or `none` |
| `standIn` | An emergency call | `true` when it was a call to the [emergency stand-in](#the-emergency-stand-in): a route test, not an emergency call |
| `shortCode` | A call out to a short code, and its leg | The code, such as `101`, when it was a call to one of the [short codes](#short-codes) |
| `kind` | A leg | `line`, `external` (a mobile), `outside` (the leg of a call out), `emergency` |
| `keyToAnswer`, `keyPressedAt` | A mobile leg | It had to wait for the key, and when the key came |
| `joinedFrom` | A leg | The id of the call its party was on before, when a person's attended transfer joined the two. The leg has no trunk and is not charged: an outside party's own leg stays on that call, open until it hangs up |
| `entryId`, `phoneId`, `phoneLabel`, `lineId`, `lineNumber`, `key`, `number` | A leg | The person, phone, line and number it rang |
| `endReason` | Both | How it ended. On the call: `caller_hangup`, `callee_hangup`, `caller_cancel`, `no_answer`, `busy`, `engine_lost`, `refused:<reason>` or `failed:<what>`. On a leg: `hangup`, or why it did not take the call |
| `answered` | Both | On the call, true when it was joined to a leg. On a leg, true for the leg that took the call |

Anything else call control stores there is kept and not shown: the engine instance, its own ids for the plan and the leg, and the network address a phone called from.
