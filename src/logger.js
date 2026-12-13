'use strict';

// The one logger of the process: one JSON object per line on stdout, nothing
// else (no files, no colours). Every module logs through this, never console.*.
//
//   {"level":"info","time":"2026-12-10T10:01:02.123Z","service":"expense-backend","version":"eks-1.2.0","msg":"..."}
//
// Inside a traced request the OpenTelemetry pino instrumentation (src/otel.js)
// adds "trace_id", "span_id" and "trace_flags" to the line: the same trace_id as
// nginx's access line and the trace in Tempo.
//
// Reads process.env directly (not ./config): config.js logs its own errors
// through this logger, so it must not depend on config.
//
//   LOG_LEVEL   trace | debug | info (default) | warn | error | fatal | silent
//   LOG_PRETTY  "true" = human-readable colours for local development only.
//               Needs the devDependency pino-pretty, which the image doesn't have.
//   APP_REF     the build's Git ref: the `version` field (same as expense_backend_build_info)
//
// Never log passwords, JWTs, cookies, full request bodies or e-mail addresses.
// The paths below are redacted as a safety net, not as permission.

const pino = require('pino');

// The error fields we keep. pino's default serializer copies every property of
// an error, and mysql2 errors carry `sql` (the query with its values inlined,
// e.g. a user's e-mail) and `sqlMessage` (can quote a value): those never reach
// the log. The whole stack stays inside the one JSON line.
function errSerializer(err) {
  if (!err || typeof err !== 'object') return err;
  // pino-http runs pino's standard serializer first and hands us its plain
  // object, which already has `type`; a raw Error gets its class name.
  const type = err instanceof Error ? err.constructor.name : typeof err.type === 'string' ? err.type : 'Error';
  const out = { type, message: err.message };
  for (const key of ['code', 'errno', 'sqlState', 'syscall']) {
    if (err[key] !== undefined) out[key] = err[key];
  }
  if (err.stack) out.stack = err.stack;
  return out;
}

const options = {
  level: process.env.LOG_LEVEL || 'info',
  messageKey: 'msg',
  timestamp: pino.stdTimeFunctions.isoTime, // "time":"2026-12-10T10:01:02.123Z"
  formatters: {
    level: (label) => ({ level: label }), // "level":"error", not 50
  },
  base: {
    service: 'expense-backend',
    version: process.env.APP_REF || 'eks-1.2.0', // same default as config.appRef
  },
  serializers: { err: errSerializer },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      'password',
      '*.password',
      '*.token',
      '*.jwt',
    ],
    censor: '[REDACTED]',
  },
};

// `destination` lets tests capture the lines; the app always writes to stdout.
function createLogger(destination) {
  if (!destination && process.env.LOG_PRETTY === 'true') {
    return pino({ ...options, transport: { target: 'pino-pretty' } });
  }
  return destination ? pino(options, destination) : pino(options);
}

const logger = createLogger();

module.exports = logger;
module.exports.createLogger = createLogger;
module.exports.errSerializer = errSerializer;
