# Multi-Agent Features: Agent-to-Agent Transfers, Subagents, and Agent Sets

This document describes how to build *teams* of agents using the LLM Agent API: handing a live call from one agent to another mid-conversation, delegating work to headless text agents invoked like function calls, and managing a whole group of agents from a single JSON document. It is written for API users; for implementation internals see [`agent-sets-and-subagents.md`](./agent-sets-and-subagents.md).

## Overview

Three features work together:

1. **Agent-to-agent transfers** — the builtin `transfer_agent` platform function hands a live call over to a different agent definition — including one with a **different model, voice stack, or voice**. The caller stays on the same call throughout; the platform picks the right mechanism automatically (an in-place prompt/tool swap for same-model targets, a full agent-stack restart with a child call record when the model changes), optionally carrying the conversation history across.
2. **Text agents and subagents** — a new agent `type` of `text` defines a headless agent with no audio session. A voice agent invokes it through the builtin `subagent` platform function exactly as it would call any other tool; the text agent runs its own LLM/tool loop and returns its output by calling a definitive builtin `result` function.
3. **Agent sets** — `POST /agent-sets` creates a group of agents from one document. Members reference each other with shortform labels (`label:sales`) instead of IDs; the platform resolves these to real agent IDs for you and lets you update or delete the whole group as a unit.

A typical composition: a front-desk agent answers every call, hands callers to a sales or support specialist with `transfer_agent`, and any of them can ask a back-office `text` agent to look something up via `subagent` — all defined and deployed in one `POST /agent-sets` call. Each specialist can run its own model and voice (a cheap fast model on the front desk, a stronger one for the specialist, distinct voices so handovers are audible in recordings) — the transfer mechanism bridges the differences.

### Where these features work

| Capability | `livekit:` models | `pipecat:` models | `jambonz:` | `ultravox:` | `text:` models |
|---|---|---|---|---|---|
| `transfer_agent` — in-place handover (same model) | ✅ ¹ | ✅ ² | ❌ | ❌ | n/a |
| `transfer_agent` — full-stack handover (model/voice change; child call record) | ✅ | ✅ ³ | ❌ | ❌ | n/a |
| `subagent` (call a text agent) | ✅ | ✅ | ❌ | ❌ | ✅ (nested, depth-limited) |
| `result` / invokable via `/invoke` | n/a | n/a | n/a | n/a | ✅ |
| `mcpServers` (remote MCP tools) | ❌ ⁴ | ✅ | ❌ ⁴ | ❌ ⁴ | ✅ (`text:anthropic/…` only) |

Within a worker, **any two models can hand a call to each other** — realtime ↔ pipeline,
Ultravox ↔ OpenAI ↔ Gemini, and so on. You never choose the mechanism: the platform
swaps in place when the model string is unchanged and the stack supports it, and
otherwise restarts the full agent stack on the live call (see "What happens on a
transfer" below). In particular, Ultravox realtime agents — whose sessions cannot
change prompt or tools after creation — are fully operable transfer sources and
targets via the full-stack mechanism.

¹ LiveKit Ultravox realtime swaps in place only when the target's tool surface is unchanged; any tool difference automatically falls through to the full-stack handover.

² Pipecat Ultravox realtime cannot swap in place at all (one-shot session creation); even same-model transfers automatically use the full-stack handover.

³ On Pipecat, the full-stack handover runs on websocket SIP gateway legs (FreeSWITCH / sipbridge / voiceblender) and browser WebRTC sessions; Daily legs and consultation legs refuse it.

⁴ `mcpServers` is **stored but ignored** on these handlers — the definition is kept so the agent can move to an MCP-capable model later. `supportsMcp` on `GET /models` is the source of truth. To use a remote MCP knowledgebase from a voice agent on any handler, put the MCP server on a `text:anthropic/…` subagent and call it via `subagent` (see [`mcp-servers.md`](./mcp-servers.md)).

---

## 1. Agent-to-agent transfers

### The `transfer_agent` function

Add a builtin function with `platform: "transfer_agent"` to a voice agent:

```json
{
  "name": "transfer_to_sales",
  "implementation": "builtin",
  "platform": "transfer_agent",
  "description": "Hand the caller over to the sales agent when they want to discuss pricing or buying.",
  "input_schema": {
    "properties": {
      "agent": {
        "type": "string",
        "source": "static",
        "from": "32555d87-948e-48f2-a53d-fc5f261daa79"
      },
      "includeHistory": {
        "type": "boolean",
        "source": "static",
        "from": true
      },
      "summary": {
        "type": "string",
        "description": "One or two sentences for the next agent about who the caller is and what they need."
      }
    }
  }
}
```

As with every builtin, the function `name` and `description` are yours to choose — they are what the LLM sees and reasons about. The `platform` value selects the behaviour.

**Parameters:**

| Parameter | Source | Required | Description |
|---|---|---|---|
| `agent` | `static` or `metadata` — **never `generated`** | Yes | The target agent's ID. Within an [agent-set document](#3-agent-sets) a static value may be a `label:<label>` reference. The target must be an `interactive-audio` agent belonging to your organisation; this is checked when you save the agent and again at call time. |
| `includeHistory` | `static` | No (default `false`) | When `true`, the transcript of the conversation so far is carried into the new agent's context. When `false` or omitted, the new agent starts clean and is explicitly instructed to disregard any prior context. |
| `summary` | `generated` | No | A handover note the transferring LLM composes at call time. Delivered to the new agent alongside its prompt regardless of the `includeHistory` setting. |

The same anti-fraud rule as the `transfer` function's `number` applies: the target can never be chosen freely by the LLM. It is either fixed in the agent definition (`static`) or resolved from per-call metadata (`metadata`, including `metadata.toolsCalls.…` paths on handlers with dynamic metadata) — so an agent designer always controls the set of reachable agents.

### What happens on a transfer

The platform picks one of two handover modes automatically:

**In-place handover** — used when the target agent has the **same `modelName`** as the
running session and the stack can apply the swap. The new agent's **prompt and
functions** replace the old agent's inside the live session: same call record, same
model, same voice. This is the cheapest, most seamless mode — the caller hears a brief
pause and a different agent speaks.

**Full-stack handover** — used when the target agent's **model string differs** (a
different provider, voice stack, or model id), and on Ultravox realtime models (which
cannot change prompt or tools after call creation, so even a same-model transfer
restarts). The platform stops the running agent stack and starts the target agent's own
stack — its model, voice and tools — on the same live call (same room / SIP leg; the
caller never leaves). Because the model changes:

- a **new call record is created with the original call as `parentId`** (the same
  lineage convention as bridged telephone transfers), so usage, transcripts and
  recordings are attributed to the agent + model that actually handled each segment;
- the original call record ends with a status of the form
  `transferred to agent <id>, continued as call <child-id>`;
- transcripts from the handover onward log against the child call.

Prompt-only (in-place) switches deliberately do **not** create a child record.

Common to both modes:

- The audio connection is uninterrupted — the caller stays on the same call throughout.
- The new agent speaks next, so write its prompt to introduce itself on taking over.
  The new agent's greeting is not used, because the caller has already been greeted.
  The platform tells the agent to introduce itself briefly and continue from the
  handover summary and the conversation so far. The caller can interrupt that first turn.
- The progress log (websocket / transaction log) records an `inject` entry of the form
  `Call transferred to agent <name>` so monitoring UIs can show the handover.
- Transfers chain: the incoming agent's own `transfer_agent` functions work, so a caller
  can be passed A → B → C, or back to A — each model change adds another child call.

Full-stack handover constraints:

- The target agent's model must run on the **same worker** as the live session: a
  LiveKit room can only hand over to `livekit:` models, a Pipecat call to `pipecat:`
  models. (The room or SIP leg is owned by that worker; use ordinary call transfer to
  move a call between platforms.)
- On Pipecat, full handover is supported on the websocket SIP gateways
  (FreeSWITCH / sipbridge / voiceblender) and on browser WebRTC sessions; Daily
  legs, consultation legs, and calls with an engaged media relay refuse it with
  a `FAILED` result.
- Call recording does not follow a full handover on LiveKit (the recording covers up to
  the handover); on Pipecat each call record segment records separately.
- If the new stack cannot be started (e.g. the target agent is at its concurrency
  limit), the handover aborts with a `FAILED` result and the current agent keeps the
  call.

### History and the handover summary

You have three levels of context carry-over, from cheapest to richest:

1. **Nothing** (`includeHistory: false`, no `summary`): the new agent starts from scratch — appropriate when the first agent is a pure switchboard.
2. **Summary only**: the transferring LLM writes one or two sentences. This is usually the sweet spot — the new agent gets "Caller is Mrs Jones, account 4471, wants to dispute an invoice" without wading through the verbatim transcript.
3. **Full history** (`includeHistory: true`): the entire conversation so far is included in the new agent's context, formatted as a caller/agent transcript. Use when the new agent genuinely needs detail the summary might lose. Note that on realtime speech-to-speech providers the *audio-side* conversation state cannot be wiped, so `includeHistory: false` on those models is enforced by instruction ("treat this as a fresh conversation") rather than by hard isolation — don't rely on it to hide earlier conversation content from the model.

### Failure behaviour

If the handover cannot be performed (target agent deleted, wrong type, unsupported model), the function returns a `FAILED` result to the *current* agent, which keeps the call and can apologise / try something else. Design prompts so the transferring agent reacts gracefully to a failed handover.

---

## 2. Text agents and subagents

### Creating a text agent

A text agent is a normal agent with a `text:`-prefixed model name. The `type` field is inferred (`"text"`) from the model name, so you can omit it:

```http
POST /api/agents
```

```json
{
  "name": "Weather researcher",
  "modelName": "text:openai/gpt-6-luna",
  "prompt": "You are a weather research agent. Your task input contains a city name. Use get_lat_lon to find coordinates, get_weather for current conditions, then call report_weather exactly once with a short spoken-English report naming the city and the current temperature.",
  "functions": [
    { "...": "ordinary rest/stub functions work exactly as on voice agents" },
    {
      "name": "report_weather",
      "implementation": "builtin",
      "platform": "result",
      "description": "Deliver the finished weather report. Call exactly once when you have the answer.",
      "input_schema": {
        "properties": {
          "report": {
            "type": "string",
            "description": "Short spoken-English weather report",
            "required": true
          }
        }
      }
    }
  ]
}
```

Key points:

- **Model names**: `text:openai/…`, `text:anthropic/…`, `text:gemini/…`, `text:kimi/…`, `text:xai/…`, `text:typesafe/…`. `GET /models` lists the text models available on your deployment, each with a `kind`: `generative` rows hold a conversation and run a tool loop; the `decision` row (TypeSafe Jev, see [typesafe-jev.md](typesafe-jev.md)) answers its `result` schema's questions in one exchange and takes no other functions.
- **No audio options**: `tts`, `stt`, voices and greetings are meaningless for text agents and should be omitted. Text agents cannot be activated with `listen`.
- **The `result` function** (builtin, `platform: "result"`) is the agent's *output contract*: its `input_schema` describes the structure you want back, and the arguments the agent passes when it calls it become the invocation result. An agent with no `result` function falls back to returning its first plain-text reply as `{ "text": "…" }` — fine for casual use, but defining a `result` schema gives you reliable, structured output.
- Text agents can use `rest` and `stub` functions, the `metadata` builtin, and may even call their own `subagent` functions (nesting is limited to 3 levels).

### Builder builtins on text agents

Six further builtin platforms are storable on **text agents only**: `create_agent_set`,
`update_agent_set`, `patch_agent_set`, `list_voices`, `ask_user` and `test_agent` — the
tool surface of an agent-building agent (the builtin set builder uses the same tools).
Their semantics are **chat-session-only**: they are dispatched by the interactive
chat session (`POST /agents/{id}/chat` + the chat WebSocket) tool plane, where the
set-CRUD builtins perform org-scoped [agent-set](#3-agent-sets) create/update/patch,
`list_voices` enumerates voices for a model, and `ask_user`/`test_agent` pause the
turn to question the user or run a test session against a set member. Outside a chat
session (a direct `invoke`, or a `subagent` call) the set-CRUD builtins **fail closed**
with an error result, and `ask_user`/`test_agent` yield empty results. Note that any
user who can chat such an agent (`agent:invoke`) can thereby drive org-scoped set
CRUD through it — the same reach the builtin set builder already grants — so store
these builtins only on agents you intend as builders.

#### Builtins the chat's client answers

Some builtins of a text agent are answered by the client of the chat, not by
the server. The client acts as the person signed in to it, so that person's
permissions apply. The agent's definition gives each one's `input_schema`.

| Builtins | What they do |
|---|---|
| `list_directory`, `list_phones`, `upsert_extension`, `remove_extension`, `upsert_person`, `remove_person`, `route_number` | Read and change the phone system |
| `list_teams`, `open_team`, `new_team`, `show_on_map` | Let one conversation work on several agent sets |
| `simulate_call`, `simulate_choose` | Simulate a call on the client's page, and follow it choice by choice |

When the model calls any of them, the turn pauses and the session sends one
frame with every such call of that round:

```json
{ "type": "client_tools", "id": "<pause id>", "calls": [{ "id": "<call id>", "name": "open_team", "input": { } }] }
```

`name` is the builtin's platform, whatever the agent's definition names the
function. The client answers with one frame, and the turn goes on:

```json
{ "type": "client_tools_result", "id": "<pause id>", "results": [{ "id": "<call id>", "result": "<a string>" }] }
```

A call the client leaves out is answered with an error. A user message sent
before the answer ends the pause: the model is told the calls may or may not
have been made. One message of the user allows 30 such pauses. Outside a chat
session these builtins fail with an error.

A server that takes the phone system ones has `phoneSystemRelease.builderTools`
in `GET /me`. One that takes the team ones has `phoneSystemRelease.builderTeams`.
One that takes the simulation ones has `phoneSystemRelease.builderSimulation`.
A client reads the field before it puts the builtins on its builder's
definition.

#### Several agent sets in one conversation

A chat session holds every agent set it has worked on: the `set` it was opened
with, each set it created or saved, and each set the client answered
`open_team` or `new_team` with. The set last opened or saved is the set in
hand. The row of the session (`GET /chat-sessions`) has that set's id and name
as `setId` and `title`.

**What the client answers.** Each `result` is JSON in a string.

| Builtin | The client | `result` |
|---|---|---|
| `list_teams` | Reads the organisation's sets | `{ "teams": [ ... ] }` |
| `open_team` | Makes the set's draft if there is none | `{ "team": { ... } }`, the draft |
| `new_team` | Makes a new set as a draft | `{ "team": { ... } }`, the new set |
| `show_on_map` | Moves the page's focus to a set | Anything, for example `{ "ok": true }` |

`team` is the set document as `GET /agent-sets/{id}` returns it, with its `id`,
its `version` and each member's `version`. The answer may also be that document
itself, with no wrapper. An answer with no set in it, such as
`{ "ok": false, "reason": "..." }`, opens nothing and is passed to the model as
it is. So is one whose `agents` is not a list of objects.

**Versions.** The session keeps the versions of each set by the set's id, and
checks a save of a set against that set's versions only. See
[the set builder's versions](agent-sets-and-subagents.md#the-set-builder). It
takes the versions of an opened set once the model has read the answer. A set
that comes with no versions keeps the ones the session had of it. The
model never sees a version. The session takes every `version` out of `team`,
and out of each entry of `teams`, before the model reads the answer. Other
fields are passed on. `list_teams` opens nothing: the model opens a set
before it changes it.

**Saves.** A session whose agent has any of the four team builtins saves only
a set it holds. `update_agent_set` or `patch_agent_set` with the id of any
other set writes nothing. The model is given an error that says the team is
not open in this conversation and tells it to open the team first, with the
name the agent gives its `open_team` function, and to make its change under
the id of the team that answer carries. So a model that takes the id of a
live set from `list_teams` cannot write that set in place of its draft.

* The refusal reads no versions and is not a version refusal. It does not
  count towards the two refusals that stop a set's saves for the turn.
* `create_agent_set` is not affected, and the set it creates is held.
* A set stays held for the life of the session, across a reconnect, a move to
  another server process and a restart from the transcript. After such a
  restart a set that is listed by name is still held: its first save is
  refused as a stale one is, with the set as it is now.
* A session that replaces a lost one (`history` in `POST /agents/{id}/chat`)
  holds only the `set` it is opened with. The model opens the others again,
  as the refusal tells it to.
* A session whose agent has none of the four builtins is unchanged: a save of
  a set it holds no versions of is written unchecked and logged, as before.

**Frames.** A `set` frame is sent for each save and for each save refused as
stale, as before. Its `set.id` says which set it is for. A save refused
because the set is not open sends none.

**Tests and reviews.** `test_agent` and `request_review` may declare `setId`
in their `input_schema`, the id of the set the call is for.

* While the session holds one set, the model may leave `setId` out.
* When it holds more than one, a call without `setId`, or with the id of a set
  the session does not hold, does not pause the turn. It is answered with an
  error that tells the model to send the id, and the turn goes on. This is
  decided as the model's calls are read, before a save or a create among them
  runs.
* A call that leaves `setId` out is for the set in hand once the other calls
  beside it have run: after a create beside it, the set just created.
* The `test` frame (`type`, `id`, `label`, `agentId`, `name`) and the `review`
  frame (`type`, `id`) then also carry `setId`.
* A function that does not declare `setId` works as before: the call is for
  the set in hand and the frames carry no `setId`.

**What the model is shown.** A session starts with one set at most, and its
opening prompt carries that set, as before. Sets opened later reach the model
as the answers to `open_team` and `new_team`. Only a session that another
server process takes over with no conversation to replay builds a prompt
again, from the transcript. That prompt carries the set in hand whole, then
the other sets the session holds, the most recently used first, whole while
together they fit in 40,000 characters. A set past that is listed with its id,
its name and its members' labels, ids and names. The model has not read such a
set, so the session drops its versions of it: the first save of one of its
members, or of the whole set, is refused with the set as it is now, and the
model makes its change on that. The stored state of a session keeps the sets
to the same limit.

**The first message.** A client that opens one conversation for the whole
organisation starts it with no `set`, when the person sends a first message.
It sends that message as `firstMessage` in `POST /agents/{id}/chat`. The
session then opens with one turn that answers the message, with no greeting
before it. The message is recorded and echoed (`user_echo`) as the first user
turn. The answer of the start has `firstMessage: true` when the session took
the message. The client sends the message as a `user` frame itself only when
the answer does not say so.

A start takes `firstMessage` with no `set`, or with a `set` that has members.
It ignores it with a `set` that has no members, with a `testResult`, with a
`history` or with `headless` true, and when the message is blank or longer
than 32,000 characters. The session then opens as it would without it.

**A call to diagnose.** A client hands the builder the result of a test or of
a real call in one of two ways: as `testResult` in `POST /agents/{id}/chat`, or
in a `{ "type": "test_result", "result": "<JSON in a string>" }` frame with no
`id`. Each runs one turn, the diagnosis. The turn of the frame is hidden: the
result is not in the transcript.

In a session whose agent has any of the four team builtins, the model is told
that the result may be of a test or of a real call, and that the result itself
says which team or agent it is for. So the client writes that inside the
result. The model is told to make its fix on that team if it is open in the
conversation. If it is not, it is told to open it first, with the name the
agent gives its `open_team` function, and to save the fix under the id that
answer carries. This holds for a start with `testResult` and no `set`, and for
every such frame. A start with `testResult` and a `set` is unchanged: its
prompt carries that set. A session whose agent has none of the four builtins
is unchanged too.

A `test_result` frame with no `id` is dropped when it arrives while a
question, a test, a review or a `client_tools` pause is waiting for its
answer. One that arrives while a turn is running waits for that turn, and if
the turn ends in a pause, the frame ends the pause in place of its answer. So
a client sends the frame once the turn is complete and nothing is waiting.

**Limits.** The limits are those of a session with one set. To open two sets
and save both, with every call in a round of its own, takes 5 of the 30 pauses
one message allows (`list_teams`, two of `open_team`, two of `show_on_map`) and
11 of the 500 rows a transcript keeps. A read and `show_on_map` add no row.
`open_team` and `new_team` add one each.

**What a client does to use this.**

1. Read `phoneSystemRelease.builderTeams` from `GET /me`. Without it, keep to
   one set for each conversation.
2. Put `list_teams`, `open_team`, `new_team` and `show_on_map` on the builder's
   definition, each with an `input_schema`, and declare `setId` on its
   `test_agent` and `request_review`. With any of the four on its definition,
   the builder saves only sets it has opened, created or been opened with.
3. Answer each `client_tools` frame as the table above says.
4. Read `set.id` in a `set` frame, and `setId` in a `test` or `review` frame.

#### A simulated call in a conversation

`simulate_call` and `simulate_choose` let a builder try a call and read what
happens. The client runs the simulation, as the person signed in to it: it
asks [`POST /directory/simulate`](phone-system.md#simulating-a-call) itself,
shows the call on its page, and adds what it knows of each agent. No call is
placed and nothing is changed.

| Builtin | The client | `result` |
|---|---|---|
| `simulate_call` | Starts a simulated call to a number or an extension at a time, and shows it on its page | The steps so far, and then either the open question with its options (who answers, or what the caller wants from an agent) or how the call ended. When the person is to make the choices, it answers at once that the call is started |
| `simulate_choose` | Picks one option of the open question | The steps that follow, and the next question or the end |

Each `result` is JSON in a string, and is passed to the model as it is. The
server reads neither a call's input nor its answer: the agent's definition
gives each `input_schema`, and the client decides what the answer holds.

These two are not team builtins. The rule that a session
[saves only a set it holds](#several-agent-sets-in-one-conversation) comes
with the four team builtins, not with these: a builder that has only these two
saves any set of its organisation. Neither adds a row to the transcript. Each
round that calls one is one of the 30 pauses a message of the user allows, so
a call that is followed choice by choice takes one pause for each choice.

**What a client does to use this.**

1. Read `phoneSystemRelease.builderSimulation` from `GET /me`. Without it, do
   not offer a simulated call in the conversation.
2. Put `simulate_call` and `simulate_choose` on the builder's definition, each
   with an `input_schema`.
3. Answer their calls in the `client_tools_result` frame, as for the other
   builtins above.

### Invoking a text agent directly

Useful for testing, and as a lightweight "structured task" API in its own right:

```http
POST /api/agents/{agentId}/invoke
```

```json
{
  "input": { "city": "Cambridge" },
  "metadata": { "myapp.requestId": "abc-123" }
}
```

Response:

```json
{
  "result": { "report": "In Cambridge it is currently twelve degrees Celsius with light cloud." },
  "complete": true,
  "transcript": [ { "agent": "…" }, { "function_calls": [ "…" ] } ]
}
```

- `result` — the arguments the agent passed to its `result` function (or the `{ "text": … }` fallback).
- `complete` — `true` when the agent terminated by calling its `result` function; `false` if it hit the turn limit first (the best available text is still returned).
- `transcript` — the internal turns of the invocation, for debugging.

Invocations are bounded: at most 10 LLM round trips and a wall-clock timeout (60 s by default; a timeout returns HTTP 504).

### Calling a text agent from a voice agent (`subagent`)

On the voice agent, add a builtin function with `platform: "subagent"`:

```json
{
  "name": "ask_weather_service",
  "implementation": "builtin",
  "platform": "subagent",
  "description": "Ask the weather research service for the current weather in a city. Returns a short spoken-English report.",
  "input_schema": {
    "properties": {
      "agent": {
        "type": "string",
        "source": "static",
        "from": "<weather-researcher-agent-uuid>"
      },
      "city": {
        "type": "string",
        "description": "The city to get the weather for",
        "required": true
      }
    }
  }
}
```

- `agent` follows the same rules as `transfer_agent`'s target: `static` or `metadata`, never `generated`; must be a **`text`** agent in your organisation; `label:` references work inside agent-set documents.
- Every other (`generated`) parameter is forwarded to the text agent as its **task input** — the example above delivers `{ "city": "London" }` as the subagent's opening message.
- The function result returned to the calling LLM is the subagent's `result` payload (e.g. `{"report": "…"}`), which the voice agent can read out or act on.

Because a subagent invocation is a real multi-turn LLM/tool run it can take ten seconds or more. Prompt the voice agent to manage the silence ("let the caller know you are checking"), and consider the `maxDuration` of the call when chaining several lookups.

### Why a subagent rather than more tools?

You can of course give the voice agent the weather tools directly. Subagents earn their keep when:

- the task needs **multi-step reasoning over tools** that would bloat the voice agent's prompt and tool list (and its latency on *every* turn);
- you want **one specialist maintained in one place** and shared by many voice agents;
- the work should produce a **structured result** (the `result` schema) rather than free conversation;
- you want to **test the capability in isolation** via `POST /agents/{id}/invoke`;
- the specialist needs a **remote MCP knowledgebase**: put the MCP server on a `text:anthropic/…` subagent's `mcpServers` and any voice agent in the set can consult it through `subagent` — even handlers that don't honour `mcpServers` themselves (`livekit:`, `jambonz:`, `ultravox:`). See [`mcp-servers.md`](./mcp-servers.md).

---

## 3. Agent sets

Agent sets let you create, version, and delete a whole team in single API calls, and — crucially — let members reference each other *before* any of them has an ID.

### Endpoints

| Method and path | Purpose |
|---|---|
| `POST /api/agent-sets` | Create a set and all member agents from one document |
| `GET /api/agent-sets` | List your sets (summary: member id/label/name/model/type) |
| `GET /api/agent-sets/{id}` | Full set with complete member definitions (`keys` never returned) |
| `PUT /api/agent-sets/{id}` | Update the set as a group (see semantics below) |
| `DELETE /api/agent-sets/{id}` | Delete the set **and all member agents** |

### The set document

```json
{
  "name": "Front office",
  "description": "Triage, sales, and a research subagent",
  "agents": [
    {
      "label": "triage",
      "name": "Triage",
      "modelName": "livekit:ultravox/ultravox-70b",
      "prompt": "You answer the phone and work out what the caller needs…",
      "functions": [
        {
          "name": "transfer_to_sales",
          "implementation": "builtin",
          "platform": "transfer_agent",
          "description": "Hand over to sales",
          "input_schema": {
            "properties": {
              "agent": { "type": "string", "source": "static", "from": "label:sales" },
              "includeHistory": { "type": "boolean", "source": "static", "from": true },
              "summary": { "type": "string", "description": "Handover note for sales" }
            }
          }
        },
        {
          "name": "ask_researcher",
          "implementation": "builtin",
          "platform": "subagent",
          "description": "Ask the research agent a product question",
          "input_schema": {
            "properties": {
              "agent": { "type": "string", "source": "static", "from": "label:researcher" },
              "question": { "type": "string", "required": true, "description": "What to research" }
            }
          }
        }
      ]
    },
    {
      "label": "sales",
      "name": "Sales",
      "modelName": "livekit:ultravox/ultravox-70b",
      "prompt": "You are the sales agent. You take over live calls from triage…"
    },
    {
      "label": "researcher",
      "name": "Researcher",
      "modelName": "text:openai/gpt-6-luna",
      "prompt": "You answer product questions concisely…",
      "functions": [
        {
          "name": "deliver_answer",
          "implementation": "builtin",
          "platform": "result",
          "description": "Deliver your answer",
          "input_schema": {
            "properties": {
              "answer": { "type": "string", "required": true, "description": "The answer" }
            }
          }
        }
      ]
    }
  ]
}
```

### Labels and reference fixup

- Every member needs a `label`, unique within the set (`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`). Members are otherwise ordinary agents: they show up in `GET /agents`, you activate listeners on them individually (`POST /agents/{memberId}/listen`), and they can be fetched and updated one at a time if you really want to.
- In `transfer_agent` and `subagent` functions, a static `agent` value of `label:<label>` refers to another member of the same set. On create/update the platform **rewrites it to the member's real agent ID** and records the original label next to it as `fromLabel`:

  ```json
  "agent": {
    "type": "string",
    "source": "static",
    "from": "0b1c2d3e-…-resolved-uuid",
    "fromLabel": "sales"
  }
  ```

- Because `fromLabel` is preserved, a document read back with `GET /agent-sets/{id}` can be edited and `PUT` straight back: labelled references are always re-resolved against the membership in the incoming document. You never have to manage member UUIDs by hand.
- References to agents *outside* the set are also allowed — use the plain agent UUID instead of a label.
- The same substitution applies to the values of `options.bridgedTransferToAgent` ([human-to-agent transfers](./call-transfers.md#human-to-agent-transfers-bridgedtransfertoagent)): a value of `"label:booking"` (or `{ "agent": "label:booking", … }`) is rewritten to `{ "agent": "<resolved-uuid>", "fromLabel": "booking", … }` on save and re-resolved on every round-trip. Targets must be `interactive-audio` agents, in or outside the set.

### Update and delete semantics

`PUT /agent-sets/{id}` reconciles by label:

- a label that already exists → that member is **updated in place, keeping its agent ID** — live listeners attached to it stay attached;
- a new label → a new member agent is created;
- a label missing from the document → that member agent is **deleted**.

The whole operation (create and update alike) is **transactional**: one bad member or one unresolvable reference fails the entire request with HTTP 400 and leaves nothing changed.

`DELETE /agent-sets/{id}` removes the set and every member agent. If members have active listeners, delete those first (as you would before deleting any agent).

### Validation rules

These are enforced on `POST /agents`, `PUT /agents/{id}`, and throughout agent-set operations:

| Rule | Error you'll see |
|---|---|
| `transfer_agent`/`subagent` `agent` parameter must be `static` or `metadata` | `…cannot be generated, must be either "static" or "metadata"` |
| A static `agent` value must be a UUID (or `label:` inside a set document) | `…must be an agent UUID (labels are only valid within an agent-set document)` |
| A `label:` reference must name a member of the set | `…references label "x" which is not a member of this agent set` |
| Static targets must exist and be accessible to you | `…references agent <id> which does not exist or is not accessible` |
| `transfer_agent` must target an `interactive-audio` agent; `subagent` must target a `text` agent | `…must target a <type> agent, but <id> is type <type>` |
| The handler must support the builtin (see the support matrix) | `Model <name> does not support agent-to-agent transfer…` / `…subagent invocation…` |
| `result` is only valid on `text` agents | `The result platform function is only valid on agents of type "text"` |
| Duplicate / malformed member labels | `Duplicate agent label "x" in agent set` / label format error |

## See also

- [`call-transfers.md`](./call-transfers.md) — transferring calls to *phone numbers* (blind and consultative), including REFER vs bridging mechanics. `transfer_agent` complements rather than replaces these: use `transfer` to reach humans and external systems, `transfer_agent` to move between AI agents.
- [`mcp-servers.md`](./mcp-servers.md) — giving agents remote MCP servers (`mcpServers`, a sibling of `functions`). Agent-set members may carry `mcpServers` like any other agent field.
- [`agent-sets-and-subagents.md`](./agent-sets-and-subagents.md) — engineering notes on the implementation of the features in this guide.
- [`tool-call-chaining-metadata-priming.md`](./tool-call-chaining-metadata-priming.md) — sourcing function parameters (including `agent` targets) from earlier tool results via `metadata.toolsCalls`.
