---
title: Metrics
description: How to read the platform's own figures in Prometheus text format, for monitoring and capacity tests.
audience: operator
status: current
---

# Metrics

The API server and the Pipecat worker can report figures about themselves in
the Prometheus text format.
Metrics are off until you set the variable that turns them on.

Times are in seconds. The name of a counter ends in `_total`. Labels never hold
a phone number, an id, an address or a key. The figures are for one process and
start from zero when it starts, so read every process and add the results.

## API server

Set `METRICS_PORT` and restart the server:

```shell
METRICS_PORT=9464
```

The server then opens a second listener, only for metrics:

```shell
curl http://127.0.0.1:9464/metrics
```

The metrics are not on the API port and are not part of the REST API. The
listener asks for no key, so it binds to `127.0.0.1` unless you set
`METRICS_HOST`. In a container, `127.0.0.1` is the container itself: to read the
metrics from another container, set `METRICS_HOST=0.0.0.0` and do not publish
the port.

If the listener cannot start, the server logs an error and runs without it.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `aplisay_api_http_request_duration_seconds` | Histogram | `method`, `route`, `status` | Time from the arrival of a request to the end of its response |
| `aplisay_api_db_pool_connections` | Gauge | `state` | Connections of the main database pool that are `in_use` or `idle` |
| `aplisay_api_db_pool_waiting_requests` | Gauge | | Queries and transactions that wait for a connection |
| `aplisay_api_db_pool_max_connections` | Gauge | | The size limit of the pool, `POSTGRES_POOL_MAX` |
| `aplisay_api_db_statements_total` | Counter | `method`, `route` | SQL statements sent. Only with `METRICS_SQL_STATEMENTS=1` |

- `route` is the route's template, such as `/api/agents/{agentId}`. A request
  that matches no route has `unmatched`.
- `status` is the class of the status code, such as `2xx`. It is `aborted` when
  the connection closed before the response was complete.
- The pool figures are read at the moment of the request to `/metrics`. A short
  queue between two reads is not seen.
- Sign-in with user accounts (`/api/auth/*`) uses a second pool, and database
  notifications use one connection of their own. Neither is in these figures.
- WebSocket connections are not in the request figures.

### Count SQL statements by route

Set `METRICS_SQL_STATEMENTS=1` as well as `METRICS_PORT` to see how many
statements one request costs. It adds a little work to each request and each
statement, so use it for a test and not for normal running.

Divide the statements by the requests for the same route:

```text
sum by (method, route) (rate(aplisay_api_db_statements_total[5m]))
/
sum by (method, route) (rate(aplisay_api_http_request_duration_seconds_count[5m]))
```

- The count includes `BEGIN` and `COMMIT`, the statements of the key check, and
  work that the request started and that goes on after the response.
- Work that no request caused, such as a timer, has the route `background`.
- The first requests after a start cost more, because some lookups are then
  kept in memory.

## Pipecat worker

Set `WORKER_METRICS_TOKEN` to a long random value and restart the worker. It
then serves `/metrics` on its own HTTP port to a caller that sends the value as
a bearer token:

```shell
curl -H "Authorization: Bearer $WORKER_METRICS_TOKEN" http://localhost:8082/metrics
```

The worker's port is often open to browsers, so the route cannot be turned on
without a token. Do not reuse `PIPECAT_DISPATCH_TOKEN`: that one can start calls.

| Metric | Type | Meaning |
|---|---|---|
| `aplisay_worker_live_calls` | Gauge | Calls the worker has now |
| `aplisay_worker_calls_refused_full_total` | Counter | Calls refused because the worker had `HEALTHZ_MAX_SESSIONS` live calls |
| `aplisay_worker_event_loop_lag_seconds` | Histogram | How late a timer fires. It is due every 0.1 seconds |
| `aplisay_worker_turn_response_seconds` | Histogram | Time from the end of the caller's speech to the start of the agent's |
| `aplisay_worker_threads` | Gauge | Threads of the process |
| `aplisay_worker_resident_memory_bytes` | Gauge | Resident memory of the process. Linux only |

Refused calls:

- Only a call that call control hands to a worker with the VoiceBlender gateway
  can be refused as full. The worker does not refuse browser calls, outbound
  calls or calls from the other gateways, so the counter stays at zero there.
  Watch `aplisay_worker_live_calls` instead.

Event loop lag:

- Everything in the worker, audio included, shares one event loop. Lag that
  grows with the number of calls means the worker is near its limit.
- One long stall is one sample, so look at the highest buckets as well as the
  average.

Turn response time:

- It is measured for pipeline agents only: those with separate speech
  recognition, language model and voice. It is not measured for realtime
  models. Their providers decide when the caller has stopped, and some do not
  report it.
- It starts when Pipecat's voice detection hears the caller stop, less the
  silence that the detection waits for before it reports this. So the wait for
  the speech recogniser and for the decision that the turn is over is included.
- If voice detection reported nothing for the turn, the time starts at the
  caller's last final transcript instead. The figure is then shorter than the
  caller's wait. The detection can miss a short or quiet answer, such as "yes".
- It ends when the worker starts to send the agent's audio. The network is not
  included.
- Greetings and turns entered on the keypad are not counted.
- It stays empty when `TRANSCRIPT_USER_TIME=arrival` is set.
