'use strict';

// One log line per finished request (pino-http):
//
//   {"level":"info",...,"request_id":"7f3a...","req":{"method":"POST","url":"/api/expenses"},
//    "route":"/api/expenses","res":{"statusCode":201},"responseTime":12,"msg":"POST /api/expenses 201"}
//
// Since eks-1.2.0 the line also has:
//   db_ms       time in queries (round trip, after the pool connection was acquired)
//   db_wait_ms  time waiting for a pool connection
//   db_queries  number of queries
//   trace_id, span_id, trace_flags   added by the OpenTelemetry pino instrumentation
// so  responseTime - db_ms - db_wait_ms  = time in our own code (journey dashboard).
//
// level: error for 5xx (and requests that failed), warn for 4xx, info otherwise.
// A failed request is ONE line: the central error handler hands the error to
// this line (res.err), so `err.code` (ENOTFOUND, ECONNREFUSED ...) is a field of
// the request line itself, next to its request_id and route.
//
// Not logged at all: health checks (probes every few seconds would drown the
// real requests). /metrics is a separate server and never passes through here.

const { randomUUID } = require('node:crypto');
const pinoHttp = require('pino-http');
const logger = require('../logger');
const { errSerializer } = require('../logger');
const { routeLabel } = require('../metrics/http');
const { summary } = require('./request-context');

// nginx sends its $request_id (32 hex characters) as X-Request-ID, so a frontend
// access-log line and this line share one id. Anything else that doesn't look
// like an id is replaced, so a client can't write arbitrary text into our logs.
const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

// The route TEMPLATE, exactly the `route` label of http_requests_total, so a
// log query and a metric query about one route use the same value.
const routeOf = (req) => routeLabel(req);

// Errors that mean "the database is unreachable or failed": these lines also
// carry db_host (which host the backend tried), never credentials.
const DB_ERROR_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'PROTOCOL_CONNECTION_LOST', 'INJECTED_DB_FAILURE']);
const isDbError = (err) => Boolean(err) && (DB_ERROR_CODES.has(err.code) || err.sqlState !== undefined);

function requestLog() {
  return pinoHttp({
    logger,
    genReqId: (req, res) => {
      const incoming = req.headers['x-request-id'];
      const id = typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomUUID();
      res.setHeader('X-Request-ID', id);
      return id;
    },
    autoLogging: {
      ignore: (req) => req.url.startsWith('/api/health'),
    },
    customLogLevel: (req, res, err) => (err || res.err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
    customSuccessMessage: (req, res) => `${req.method} ${routeOf(req)} ${res.statusCode}`,
    // A 5xx answered without an error object (e.g. injected by the debug API):
    // pino-http invents one; say the status instead of its generic message.
    customErrorMessage: (req, res, err) => `${req.method} ${routeOf(req)} failed: ${err.code || (res.err ? err.message : res.statusCode)}`,
    // route is added here, at the end of the request, when routing has matched.
    // (customProps runs at the START as well, before routing: a route there would
    // be "unmatched" and then appear twice in the line.)
    customSuccessObject: (req, res, obj) => ({ ...obj, route: routeOf(req), ...summary(res.locals.timing) }),
    customErrorObject: (req, res, err, obj) => ({
      ...obj,
      route: routeOf(req),
      ...summary(res.locals.timing),
      ...(isDbError(err) ? { db_host: process.env.DB_HOST } : {}),
    }),
    // Small lines: method and URL, status. No headers, no bodies. `err` must be
    // repeated here: pino-http would otherwise put its default (copy-everything)
    // error serializer on the request logger.
    serializers: {
      err: errSerializer,
      req: (req) => ({ method: req.method, url: req.originalUrl || req.url }),
      res: (res) => ({ statusCode: res.statusCode }),
    },
    // Bound to req.log as well, so anything logged during a request carries its id.
    customProps: (req) => ({ request_id: req.id }),
  });
}

module.exports = { requestLog, routeOf, isDbError };
