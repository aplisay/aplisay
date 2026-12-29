---
title: Metrics
description: How to read the platform's own figures in Prometheus text format, for monitoring and capacity tests.
audience: operator
status: current
---

# Metrics

The API server can report figures about itself in the Prometheus text format.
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
