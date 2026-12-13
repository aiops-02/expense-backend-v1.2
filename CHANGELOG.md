# Changelog

## eks-1.2.0

- eks-1.2.0: OpenTelemetry traces, exemplars, Server-Timing, DB pool and timing metrics, drill endpoints.
  - Traces: `src/tracing.js` (loaded with `node --require`) starts the OpenTelemetry Node SDK; http, express,
    mysql2 and pino are auto-instrumented. An incoming `traceparent` is continued; health checks and `/metrics`
    are not traced. Exported over OTLP gRPC, configured only by `OTEL_*` environment variables.
  - Log lines written inside a request carry `trace_id`, `span_id`, `trace_flags`; the request line also has
    `db_ms`, `db_wait_ms`, `db_queries`.
  - `/metrics` is served as OpenMetrics; `http_request_duration_seconds` carries `trace_id` exemplars (same name,
    labels, buckets).
  - New metrics: `db_query_duration_seconds{operation}` (after the connection is acquired),
    `db_pool_acquire_seconds`, `db_pool_connections{state}`, `db_pool_waiting_requests`, `db_pool_size`,
    `db_errors_total{code}`.
  - `Server-Timing` response header (`dbwait`, `db`, `app`).
  - SQL statements carry a `traceparent` comment (sqlcommenter).
  - New route `GET /api/expenses/export` (authenticated): every expense of the caller as JSON, or CSV with
    `?format=csv`; at most 50,000 rows (`truncated`, `X-Export-Truncated`).
  - Every `/api/debug/*` route needs `X-Debug-Token` (`DEBUG_TOKEN`, at least 8 characters, required when
    `ENABLE_DEBUG_API` or `ENABLE_DEBUG_ENDPOINTS` is true); missing or wrong: 401.
  - New environment variables (optional): `DB_POOL_QUEUE_LIMIT` (default 0), `DB_CONNECT_TIMEOUT_MS`
    (default 3000), `ENABLE_DEBUG_ENDPOINTS` (default false: drill endpoints under `/api/debug/`).
  - Unchanged: existing routes, responses, status codes, existing metric names and labels, health endpoints,
    existing environment variables and their defaults, base image.

## eks-1.1.0

- eks-1.1.0: JSON logs (pino), request_id, no probe logs.
  - One JSON object per line on stdout (`src/logger.js`): `time`, `level` (text), `msg`, `service`, `version`.
  - One line per finished request (`pino-http`, `src/middleware/request-log.js`) with `request_id` (from
    `X-Request-ID`, echoed in the response), `req.method`, `req.url`, `route` (same value as the metrics label),
    `res.statusCode`, `responseTime`.
  - A failed request carries its error as `err` (`type`, `message`, `code`, `stack`) in the same line; DB failures
    add `db_host`.
  - Health checks and `/metrics` are not logged. Secrets, cookies, bodies and SQL text are never logged.
  - New environment variables (optional): `LOG_LEVEL` (default `info`), `LOG_PRETTY` (local development only).
  - Unchanged: routes, responses, status codes, metrics and their labels, health endpoints, existing environment
    variables, base image.

## eks-1.0.0

- Prometheus-instrumented API, plain-text logs.
