'use strict';

// Test-only tracing bootstrap: the same instrumentations as src/tracing.js, but
// every finished span is written to stderr as one line "SPAN {...}" instead of
// being sent over OTLP, so the tests can see exactly which spans a request made.
// Loaded like the real one: node --require ./scripts/trace-to-stderr.js src/server.js

const { SimpleSpanProcessor } = require('@opentelemetry/sdk-trace');

const exporter = {
  export(spans, done) {
    for (const s of spans) {
      const sc = s.spanContext();
      const line = {
        name: s.name,
        kind: s.kind,
        trace_id: sc.traceId,
        span_id: sc.spanId,
        parent_span_id: s.parentSpanContext ? s.parentSpanContext.spanId : undefined,
        attributes: s.attributes,
      };
      process.stderr.write(`SPAN ${JSON.stringify(line)}\n`);
    }
    done({ code: 0 });
  },
  shutdown: () => Promise.resolve(),
};

require('../src/otel').start({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
