# expense-backend-v1.2

Expense app API: Node.js 24, Express 5, CommonJS, `mysql2` pool.
The `session-01` baseline is **Prometheus-instrumented** (`prom-client`, served
on a separate metrics port). Since `eks-1.1.0` it logs **one JSON object per
line** to stdout (pino, see Logs). Since `eks-1.2.0` it is **traced with
OpenTelemetry** (see Traces), its latency histograms carry **exemplars**, and the
database hop is split into pool wait and query time.

## Run

```bash
npm ci --omit=dev
npm start            # node --require ./src/tracing.js src/server.js
```

Configuration is **environment variables only** (read and validated in
`src/config.js`; the process exits with a clear message if one is missing):

| Variable                 | Default   | Notes |
|--------------------------|-----------|-------|
| `PORT`                   | `8080`    | |
| `DB_HOST`                | required  | |
| `DB_PORT`                | `3306`    | |
| `DB_NAME`                | required  | |
| `DB_USER`                | required  | |
| `DB_PASSWORD`            | required  | |
| `DB_POOL_SIZE`           | `10`      | mysql2 pool `connectionLimit` |
| `DB_POOL_QUEUE_LIMIT`    | `0`       | callers allowed to wait for a connection; `0` = no limit. Over the limit a query fails at once (`POOL_QUEUE_LIMIT`) |
| `DB_CONNECT_TIMEOUT_MS`  | `3000`    | how long opening a new MySQL connection may take before `ETIMEDOUT` |
| `JWT_SECRET`             | required  | at least 32 characters |
| `COOKIE_SECURE`          | `true`    | set `false` only for plain-http local testing |
| `ENABLE_DEBUG_API`       | `false`   | mounts `/api/debug/*` (failure injection) |
| `DEBUG_TOKEN`            | empty     | required (8+ chars) when the debug API is on |
| `ENABLE_DEBUG_ENDPOINTS` | `false`   | mounts the drill endpoints `/api/debug/slow-query` … (see Drill endpoints). Only during drills |
| `METRICS_PORT`           | `9101`    | separate Prometheus metrics server; must differ from `PORT` |
| `METRICS_DEBUG_RAW_PATH` | `false`   | **dangerous**, cardinality lesson only (see Metrics) |
| `APP_REF`                | `eks-1.2.0` | git ref deployed, shown in `expense_backend_build_info` and as `version` in every log line |
| `LOG_LEVEL`              | `info`    | `debug`, `info`, `warn`, `error`, `silent` |
| `LOG_PRETTY`             | `false`   | `true` = coloured human-readable logs, local development only (needs the dev dependency `pino-pretty`, not in the image) |
| `OTEL_*`                 | –         | standard OpenTelemetry variables (see Traces); without them spans go to `localhost:4317` and are dropped if nothing listens |

None of the new variables is required: with the unchanged infra env file the
app starts and serves metrics on 9101.

For local development, `npm run dev` loads `.env` if present (see `.env.example`).
Quote values containing `#`: Node's env-file parser treats an unquoted `#` as a comment.

On a VM, `/etc/expense/backend.env` (mode 600) with a systemd unit
`expense-backend.service` running `npm start` as user `expense` from
`/opt/expense/backend`. The unit and env file belong to the infra repo.

```bash
npm test             # unit and process tests (node:test), no database or collector needed
npm run lint         # syntax check of every source file
```

## Routes (all under `/api`)

| Method | Route | |
|---|---|---|
| POST | `/api/auth/signup` | sets the auth cookie, 409 on duplicate email |
| POST | `/api/auth/signin` | updates `last_login_at` |
| POST | `/api/auth/signout` | clears the cookie |
| GET / PUT | `/api/auth/me` | current user / change display name |
| GET | `/api/expenses` | `page`, `limit` ≤ 100, `q`, `categoryIds`, `from`, `to`, `minAmount`, `maxAmount`, `sort=date\|amount`, `order=asc\|desc`; returns `items`, `total`, `sum` |
| POST | `/api/expenses` | body `{ amount, categoryId, expenseDate, description }` |
| PUT / DELETE | `/api/expenses/:id` | 404 unless it is the caller's |
| GET | `/api/expenses/export` | every expense of the caller, newest first, at most 50,000 (`truncated: true` and `X-Export-Truncated: true` beyond); JSON `{ items, count, truncated, limit }`, or CSV with `?format=csv` (`expenses.csv`) |
| GET | `/api/expenses/summary` | `?month=YYYY-MM`; the heaviest endpoint |
| GET / POST | `/api/categories` | GET includes each category's spend for `?month=` |
| PUT | `/api/categories/:id` | custom categories only |
| GET | `/api/budgets` | `?month=YYYY-MM` |
| PUT | `/api/budgets/:categoryId` | `?month=`, body `{ amount }` (upsert) |
| GET | `/api/insights/trend` | `?months=6` |
| GET | `/api/insights/month` | `?month=YYYY-MM` |
| POST | `/api/sample-data` | ~3 months of data; 409 if the user has more than 20 expenses |
| GET | `/api/health/live` | 200 while the process is up (no DB call) |
| GET | `/api/health/ready` | 200 if `SELECT 1` answers within 1s, else 503 |

Every router declares **full parameterised paths** and is mounted at the root, so
`req.baseUrl + req.route.path` is the complete template (`/api/expenses/:id`),
used as the metrics `route` label.

Errors are always `{ "error": { "code", "message" } }`:

| Status | `code` | When |
|---|---|---|
| 400 | `validation_error`, `bad_request`, `invalid_category` | bad input or malformed JSON |
| 401 | `unauthenticated` | no or expired session cookie, wrong email/password |
| 401 | `session_ended` | cookie is valid but its user no longer exists; the cookie is cleared |
| 403 | `default_category` | signed in, but the action is not allowed (editing a default category) |
| 404 | `not_found` | no such route, or no such record **for this user** (other users' records are 404 too) |
| 405 | `method_not_allowed` | the route exists, not with this method; `Allow` header lists the methods |
| 409 | `email_taken`, `duplicate_category`, `sample_data_refused` | conflicts with existing data |
| 413 | `bad_request` | body over 100 kb |
| 500 | `internal_error` | anything unexpected, including MySQL being down |

In metrics, a 404 for an unknown path is labelled `route="unmatched"`; a 405 is
labelled with the route template it hit (e.g. `route="/api/auth/signup"`).

The metrics port (9101) answers `GET`/`HEAD /metrics` only: another method on
`/metrics` is 405, any other path 404. Scrapes are not counted in
`http_requests_total`; that metric covers the app port only.

Auth: JWT in the `expense_token` cookie (httpOnly, Secure, SameSite=Lax).
`trust proxy` is set to 1 because the app runs behind ALB → nginx.

## Metrics

A **separate** HTTP server on `METRICS_PORT` (default `9101`, bound to
`0.0.0.0`) serves only `GET /metrics`, since `eks-1.2.0` in the **OpenMetrics**
text format (`application/openmetrics-text`, ends with `# EOF`): only OpenMetrics
can carry exemplars. Series names and labels did not change (counters still end
in `_total`). Every other path is 404. The app port does not serve `/metrics`. On startup it logs
`metrics listening on :9101`. Scrapes are never logged.

```bash
curl -s localhost:${METRICS_PORT:-9101}/metrics | head
```

> **Nothing outside the VM can scrape this port yet.** The ALB never routes to
> it, and the backend security group doesn't allow it. The monitoring security
> group rule is added in the Session 1 lab.

### Custom metrics

| Name | Type | Labels | Meaning |
|---|---|---|---|
| `http_requests_total` | counter | `method`, `route`, `status_code` | Completed HTTP requests |
| `http_request_duration_seconds` | histogram | `method`, `route`, `status_code` | Request latency. Buckets `0.01 0.025 0.05 0.1 0.2 0.3 0.5 1 2 5`; **0.3 s is the latency SLO threshold** |
| `http_requests_in_flight` | gauge | – | Requests being served right now |
| `http_request_duration_summary_seconds` | summary | `method`, `route` | p50/p90/p99 per instance over 10 min. Kept to show why quantiles **can't be aggregated** across instances; use the histogram for that |
| `expense_db_query_duration_seconds` | histogram | `operation`, `table` | DB query latency. Buckets `0.001 … 1` s |
| `expense_db_query_errors_total` | counter | `operation`, `table` | Failed DB queries |
| `expense_db_pool_connections` | gauge | `state` = `active` \| `idle` | Connections checked out / free in the pool |
| `expense_db_pool_pending_requests` | gauge | – | Callers waiting for a pool connection (saturation) |
| `expense_expenses_created_total` | counter | – | Expenses saved (sample data included) |
| `expense_amount_rupees_total` | counter | – | Rupees recorded in saved expenses (sample data included) |
| `expense_user_logins_total` | counter | `result` = `success` \| `failure` | Sign-in attempts |
| `expense_users_registered_total` | counter | – | Successful sign-ups |
| `expense_budgets_exceeded` | gauge | – | Current-month budgets over their limit, across all users. One aggregate query, cached 30 s, 2 s timeout; keeps its last value if the DB is down |
| `expense_backend_build_info` | gauge (always 1) | `version`, `git_ref`, `node_version` | Which build is running |

Since `eks-1.2.0` (the `expense_db_*` metrics above are unchanged; their time still includes the pool wait):

| Name | Type | Labels | Meaning |
|---|---|---|---|
| `db_pool_acquire_seconds` | histogram, exemplars | – | Waiting for a free pool connection. Buckets `0.0005 … 5` s |
| `db_query_duration_seconds` | histogram, exemplars | `operation` | One query's round trip **after** the connection was acquired: network + MySQL ("DB client time"). Buckets `0.001 … 2.5` s. `operation` from the first SQL word |
| `db_pool_connections` | gauge | `state` = `in_use` \| `idle` | Same values as `expense_db_pool_connections` |
| `db_pool_waiting_requests` | gauge | – | Requests queued for a connection |
| `db_pool_size` | gauge | – | `DB_POOL_SIZE` |
| `db_errors_total` | counter | `code` | Failed connects and queries by code: `ER_CON_COUNT_ERROR`, `ER_ACCESS_DENIED_ERROR`, `ER_LOCK_WAIT_TIMEOUT`, `ER_LOCK_DEADLOCK`, `ECONNREFUSED`, `ENOTFOUND`, `ETIMEDOUT`, `PROTOCOL_CONNECTION_LOST`, `POOL_QUEUE_LIMIT`, else `other`. All start at 0 |

**Exemplars.** `http_request_duration_seconds`, `db_query_duration_seconds` and
`db_pool_acquire_seconds` keep, per bucket, the `trace_id` of the latest **sampled**
request (unsampled requests never become exemplars: the trace would not exist):

```
http_request_duration_seconds_bucket{le="1",method="POST",route="/api/auth/signin",status_code="500"} 1 # {trace_id="4bf92f3577b34da6a3ce929d0e0e4736"} 0.5704919 1797067451.312
```

Grafana shows them as dots on a latency panel (Exemplars toggle); a click opens
the trace. `trace_id` is never a metric label.

Plus the `prom-client` default process metrics with the prefix
`expense_backend_` (CPU, memory, event-loop lag, GC, file descriptors, handles).
No global labels are added: Prometheus adds `job`, `instance` and `tier` at
scrape time.

Label values:
- `route` is the route **template** (`/api/expenses/:id`); requests that match
  no route are `unmatched`. `status_code` is the numeric code as a string
  (`"200"`), `method` is uppercase.
- `operation` is `select` | `insert` | `update` | `delete` | `other`; `table` is
  `users` | `categories` | `expenses` | `budgets` | `other`. For `expense_db_*` both are written
  explicitly at each call site through `timedQuery({ operation, table }, sql, params)`
  in `src/db.js`. `db_query_duration_seconds{operation}` takes the first SQL word
  (`SELECT` → `select`, anything else → `other`); the SQL text never becomes a label.
- `/api/health/live` and `/api/health/ready` are **excluded** from all HTTP
  metrics so load-balancer checks don't distort the request rate. (The
  readiness check's `SELECT 1` is still a DB query: `operation="select",table="other"`.)
- A request the client abandons before the response is sent leaves the
  in-flight gauge but isn't counted (it has no real status code).

### No high-cardinality labels

Every label value comes from a small, fixed set. **Never** put user IDs,
emails, expense IDs, raw paths, query strings, SQL text or category names in a
label: each distinct value creates a new time series, and unbounded values
eventually take Prometheus down.

> **`METRICS_DEBUG_RAW_PATH=true` is dangerous.** It labels HTTP metrics with
> the raw request path (`/api/expenses/1`, `/api/expenses/2`, …), creating one
> series per URL. It exists only for the cardinality lesson, prints a warning
> at startup, and must never be set in a real deployment. Unset it and restart
> to return to route templates.

### Code layout

```
src/metrics/
  registry.js   shared Registry (OpenMetrics), default metrics, build info
  exemplars.js  trace_id exemplar of a sampled span
  http.js       HTTP middleware (counter, histogram, in-flight gauge, summary)
  db.js         DB timing wrapper, pool gauges, pool wait, error codes
  business.js   business counters + budgets gauge
  server.js     the separate metrics HTTP server
```

The HTTP metrics middleware is the first middleware in `src/app.js`, before
body parsing, routing and failure injection, so injected latency is inside the
measured time.

## Failure injection (Session 7 onward)

Only when `ENABLE_DEBUG_API=true`, and every call needs `X-Debug-Token: $DEBUG_TOKEN`:

```bash
H='X-Debug-Token: <token>'
curl -XPOST -H "$H" -H 'content-type: application/json' localhost:8080/api/debug/latency -d '{"ms":800,"route":"/api/expenses/summary"}'
curl -XPOST -H "$H" -H 'content-type: application/json' localhost:8080/api/debug/errors  -d '{"rate":0.2}'
curl -XPOST -H "$H" -H 'content-type: application/json' localhost:8080/api/debug/db      -d '{"ms":200,"rate":0.1}'
curl        -H "$H" localhost:8080/api/debug/state
curl -XPOST -H "$H" localhost:8080/api/debug/reset
```

- `latency` / `errors`: omit `route` to affect every route. `ms: 0` or
  `rate: 0` removes that flag. Injected errors are 500s labelled with the route
  template the request was for.
- `db`: every DB query gets `ms` extra latency and fails with probability
  `rate`. Both show up in the `expense_db_*` metrics. `{}` turns it off.
- Flags are in memory, per process, and change without a restart.

## Drill endpoints (eks-1.2.0)

Only when `ENABLE_DEBUG_ENDPOINTS=true` (otherwise 404), and every one needs the
`X-Debug-Token` header (`DEBUG_TOKEN`, the same token as the failure-injection API;
missing or wrong: 401). The backend refuses to start with either debug switch on and
a `DEBUG_TOKEN` shorter than 8 characters. nginx answers `/api/debug/` (any letter
case) with 404 itself, so they are reachable only from inside the cluster
(`curl -H "X-Debug-Token: $DEBUG_TOKEN" http://backend:8080/api/debug/...` from a pod).
Such a request skips nginx, so its trace starts at the backend. Each is a normal
traced, logged, measured request.

| Endpoint | Does | Limit |
|---|---|---|
| `GET /api/debug/slow-query?seconds=2` | `SELECT SLEEP(?)` | 10 |
| `GET /api/debug/n-plus-one?n=50` | `n` small `SELECT`s in a loop | 200 |
| `POST /api/debug/leak?count=1` | takes pool connections and keeps them | 50 held |
| `POST /api/debug/release` | releases every leaked connection | – |
| `GET /api/debug/cpu?ms=500` | busy loop, no DB (blocks the event loop) | 3000 |
| `GET /api/debug/error` | throws → 500 (`err.code` `DRILL_ERROR`) | – |

Over a limit = 400. Separate switch from the failure-injection API above
(`ENABLE_DEBUG_API`), same token. A big response is not a debug endpoint: use
`GET /api/expenses/export` (a normal route, through the ALB).

## Traces (eks-1.2.0)

`src/tracing.js` starts the OpenTelemetry Node SDK **before** the app
(`node --require ./src/tracing.js src/server.js`), so the auto-instrumentations
patch `http`, `express`, `mysql2` and `pino` when they are first loaded
(`src/otel.js`). One request gives:

```
POST /api/auth/signin                     SERVER  (continues the incoming traceparent: nginx's span is its parent)
  request handler - /api/auth/signin      INTERNAL
    SELECT ...                            CLIENT  (one per mysql2 query)
```

- **Off on purpose:** `fs`, `dns`, `net` (noise), express middleware and router
  layers and the `router` package instrumentation (~15 empty spans per request).
- **Never traced:** `/api/health/*` and `/metrics` (also no span for the readiness
  probe's `SELECT 1`).
- **SQL comment** (sqlcommenter): every statement gets
  `/*traceparent='00-<trace_id>-<span_id>-01'*/`; MySQL's slow query log keeps it,
  so a slow-log entry links to its trace.
- **Configuration** only through standard variables (set on the pod):
  `OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_PROTOCOL=grpc`,
  `OTEL_TRACES_SAMPLER=parentbased_always_on` (follow nginx's decision),
  `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_METRICS_EXPORTER=none` (metrics stay prom-client),
  `OTEL_LOGS_EXPORTER=none` (logs stay stdout).
- If the collector is unreachable, spans are dropped and requests are served as usual.
- On SIGTERM the remaining spans are flushed after the in-flight requests finished.

**Server-Timing.** Every API response (not health, not `/metrics`) has

```
Server-Timing: dbwait;dur=0;desc="pool wait", db;dur=4.1;desc="mysql (client)", app;dur=12.6;desc="backend total"
```

`app` = request start → headers, `db` = time in queries, `dbwait` = pool wait.
DevTools → Network → a request → Timing shows them next to the network phases.

## Logs

Every line on stdout is one JSON object (`src/logger.js`); nothing goes to files. One line per finished
request (`src/middleware/request-log.js`), plus startup, shutdown and errors outside a request.

```json
{"level":"info","time":"2026-12-10T10:01:02.123Z","service":"expense-backend","version":"eks-1.1.0","request_id":"7f3a9c1e5b2d4f60a8e7c3b1d9f2e4a6","req":{"method":"POST","url":"/api/expenses"},"route":"/api/expenses","res":{"statusCode":201},"responseTime":12,"msg":"POST /api/expenses 201"}
```

| Field | Example | Notes |
| --- | --- | --- |
| `time` | `2026-12-10T10:01:02.123Z` | ISO 8601, UTC |
| `level` | `info` / `warn` / `error` | text, not numbers. Requests: 5xx → `error`, 4xx → `warn`, else `info` |
| `msg` | `POST /api/expenses 201` | human-readable summary |
| `service`, `version` | `expense-backend`, `eks-1.1.0` | on every line; `version` = `APP_REF` |
| `request_id` | `7f3a9c1e...` | the incoming `X-Request-ID` (nginx sends its `$request_id`), else a new UUID; echoed in the `X-Request-ID` response header. Joins a frontend access-log line with the backend line |
| `req.method`, `req.url`, `route` | `POST`, `/api/expenses/42`, `/api/expenses/:id` | `route` is the route **template**, the same value as the `route` label of `http_requests_total` (`unmatched` for a 404) |
| `res.statusCode`, `responseTime` | `201`, `12` | `responseTime` in ms |
| `err.type`, `err.message`, `err.code`, `err.stack` | `Error`, `getaddrinfo ENOTFOUND mysql`, `ENOTFOUND` | on a failed request (level `error`); the whole stack inside the one line. DB failures also carry `db_host` |
| `db_ms`, `db_wait_ms`, `db_queries` | `4.1`, `0`, `2` | since `eks-1.2.0`: time in queries (ms, 1 decimal), time waiting for a pool connection, number of queries. `responseTime − db_ms − db_wait_ms` = our own code |
| `trace_id`, `span_id`, `trace_flags` | `4bf92f35…`, `d3810306…`, `01` | since `eks-1.2.0`, on every line written inside a request (OpenTelemetry pino instrumentation): the same `trace_id` as nginx's access line and the trace in Tempo. `trace_flags` `00` = not sampled (no trace stored) |

A failed request is **one** line: the error handler attaches the error to the request's own log line, so
`err.code` sits next to `request_id` and `route`.

**Not logged:** health checks (`/api/health/*`: probes every few seconds would drown the real requests) and
`/metrics` (a separate server). **Never logged:** passwords, JWTs, cookies, request bodies, headers, e-mail
addresses. The error serializer keeps only `type`, `message`, `code`, `errno`, `sqlState`, `syscall`, `stack`:
mysql2's `sql` and `sqlMessage` can contain query values. `password`, `*.password`, `*.token`, `*.jwt`, the
`Authorization`/`Cookie` request headers and `Set-Cookie` are redacted (`[REDACTED]`) as a safety net.

```bash
npm start | jq .                                  # read them locally
LOG_PRETTY=true npm run dev                       # or coloured (dev dependency pino-pretty)
```

In Loki: `{container="backend"} | json | res_statusCode >= 500`, `| json | err_code="ENOTFOUND"`,
`| json | db_wait_ms > 100` (`| json` flattens nested keys with `_`).

Graceful shutdown: on SIGTERM or SIGINT the server stops accepting connections,
waits up to 10s for in-flight requests, closes the metrics server and the pool,
flushes the remaining spans, and exits 0.

## Docker

```bash
docker build --platform linux/amd64 -t <dockerhub-user>/expense-backend:eks-1.2.0 --build-arg APP_REF=eks-1.2.0 .
docker push <dockerhub-user>/expense-backend:eks-1.2.0
```

`node:24.23.0-alpine`, runs as user `node`, ports **8080** (API) and **9101** (metrics). Configuration is the
environment variables above, set on the pod (`DB_PASSWORD` and `JWT_SECRET` from a Secret); nothing secret is in
the image. In EKS: `DB_HOST` = the MySQL Service name. Keep `COOKIE_SECURE=true` behind the HTTPS ALB; set it to
`false` only when testing over plain http (`kubectl port-forward`). Probes: `/api/health/live`, `/api/health/ready`.
