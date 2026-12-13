'use strict';

// Exemplar labels for a histogram observation: the trace id of a SAMPLED span,
// or nothing. An exemplar pointing at a trace Tempo never received (not sampled)
// would be a dead link, so unsampled requests get none.
//
// trace_id is ONLY an exemplar label, never a metric label: as a label it would
// create one series per request.

const { trace } = require('@opentelemetry/api');

const SAMPLED = 1; // TraceFlags.SAMPLED

function exemplarFor(span) {
  const sc = span && span.spanContext();
  const sampled = Boolean(sc) && (sc.traceFlags & SAMPLED) === SAMPLED && /^[0-9a-f]{32}$/.test(sc.traceId) && !/^0+$/.test(sc.traceId);
  return sampled ? { trace_id: sc.traceId } : {};
}

// The span active right now (request span, or the express handler span inside it).
const activeSpan = () => trace.getActiveSpan();

module.exports = { exemplarFor, activeSpan };
