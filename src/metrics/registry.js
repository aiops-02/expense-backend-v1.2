'use strict';

// One shared Prometheus registry for the whole process. Every metric in
// src/metrics/* registers here, and the metrics server exposes it.
//
// Format: OpenMetrics (Content-Type application/openmetrics-text), because only
// OpenMetrics can carry EXEMPLARS: a trace id attached to a histogram bucket,
//   http_request_duration_seconds_bucket{...,le="0.3"} 41 # {trace_id="4bf9..."} 0.27 1765360862.123
// Grafana draws it as a dot on the latency panel; a click opens that trace in Tempo.
// The content type must be set before any metric with exemplars is created
// (prom-client refuses exemplars on a plain-text registry), so it is set here,
// where the registry is born. Series names and labels are the same as before:
// counters still end in _total.

const client = require('prom-client');
const config = require('../config');
const { version } = require('../../package.json');

const register = new client.Registry();
register.setContentType(client.Registry.OPENMETRICS_CONTENT_TYPE); // exemplars need OpenMetrics

// Process metrics: CPU, memory, event-loop lag, GC, file descriptors, handles.
// No global default labels: Prometheus adds job, instance and tier at scrape time.
client.collectDefaultMetrics({ register, prefix: 'expense_backend_' });

const buildInfo = new client.Gauge({
  name: 'expense_backend_build_info',
  help: 'Always 1. Labels describe the running build.',
  labelNames: ['version', 'git_ref', 'node_version'],
  registers: [register],
});
buildInfo.set({ version, git_ref: config.appRef, node_version: process.version }, 1);

module.exports = { client, register };
