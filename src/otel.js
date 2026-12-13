'use strict';

// OpenTelemetry tracing for the backend. Started by src/tracing.js, which the
// image loads BEFORE the app (node --require ./src/tracing.js src/server.js):
// the auto-instrumentations patch http, express, mysql2 and pino when those
// modules are first required, so they must not be loaded yet.
//
// Configuration comes from the standard environment variables only (set in the
// Kubernetes Deployment), nothing is hard-coded here:
//   OTEL_SERVICE_NAME            expense-backend
//   OTEL_EXPORTER_OTLP_ENDPOINT  http://alloy.monitoring.svc.cluster.local:4317 (the Alloy on this node)
//   OTEL_EXPORTER_OTLP_PROTOCOL  grpc
//   OTEL_TRACES_SAMPLER          parentbased_always_on: follow nginx's decision (it starts the trace)
//   OTEL_RESOURCE_ATTRIBUTES     deployment.environment=lab,service.version=...,service.namespace=expense
//   OTEL_METRICS_EXPORTER=none   metrics stay prom-client (/metrics on METRICS_PORT)
//   OTEL_LOGS_EXPORTER=none      logs stay JSON on stdout (pino)
//
// What we get per request: the http SERVER span (continues nginx's traceparent),
// express router/handler spans and one CLIENT span per mysql2 query. The pino
// instrumentation adds trace_id, span_id and trace_flags to every log line written
// while a span is active (the request line included).

const { NodeSDK } = require('@opentelemetry/sdk-node');
const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-grpc');

// Never traced: probes and scrapes. They run every few seconds and would fill
// Tempo with traces nobody looks at. An ignored request also suppresses tracing
// for everything it does, so the readiness probe's SELECT 1 makes no span either.
function ignoreIncoming(req) {
  const url = req.url || '';
  return url.startsWith('/api/health') || url.startsWith('/metrics');
}

function instrumentations(overrides = {}) {
  return getNodeAutoInstrumentations({
    // Noise: every file read, DNS lookup and socket would be a span.
    '@opentelemetry/instrumentation-fs': { enabled: false },
    '@opentelemetry/instrumentation-dns': { enabled: false },
    '@opentelemetry/instrumentation-net': { enabled: false },
    '@opentelemetry/instrumentation-http': {
      ignoreIncomingRequestHook: ignoreIncoming,
      ...overrides.http,
    },
    // One span for the route handler that answered ("request handler - /api/expenses").
    // Not one per middleware (json parser, cookie parser, metrics ...) and not one per
    // mounted router (every router is visited on every request): with those a request
    // had ~15 near-empty spans. Express 5 runs on the `router` package, which has its
    // own instrumentation producing the same per-layer spans: off.
    '@opentelemetry/instrumentation-express': { ignoreLayersType: ['middleware', 'router'] },
    '@opentelemetry/instrumentation-router': { enabled: false },
    // Appends the trace context to every SQL statement as a comment:
    //   SELECT ... /*traceparent='00-<trace_id>-<span_id>-01'*/
    // MySQL's slow query log keeps the comment, so a slow-log entry links to its
    // trace (Grafana derived field "TraceID (SQL)"). performance_schema digests
    // strip comments, so the digest count does not grow per request.
    '@opentelemetry/instrumentation-mysql2': { addSqlCommenterCommentToQueries: true },
    // Only trace_id/span_id/trace_flags in our stdout lines; no copy of each log
    // record sent as an OTel log (OTEL_LOGS_EXPORTER=none anyway).
    '@opentelemetry/instrumentation-pino': { disableLogSending: true },
    ...overrides.extra,
  });
}

// spanProcessors: tests pass an in-memory exporter here. The app uses the OTLP
// gRPC exporter (batching, endpoint from OTEL_EXPORTER_OTLP_ENDPOINT).
let sdk = null;

function start({ spanProcessors, instrumentationOverrides } = {}) {
  sdk = new NodeSDK({
    ...(spanProcessors ? { spanProcessors } : { traceExporter: new OTLPTraceExporter() }),
    instrumentations: [instrumentations(instrumentationOverrides)],
  });
  sdk.start();
  return sdk;
}

// Flushes the spans still in the batch, then stops. server.js calls it at the very
// end of its graceful shutdown (after in-flight requests finished), so the last
// requests' spans are exported too. A no-op when tracing was never started.
function shutdown() {
  return sdk ? sdk.shutdown().catch(() => {}) : Promise.resolve();
}

module.exports = { start, shutdown, ignoreIncoming };
