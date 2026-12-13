'use strict';

// Starts OpenTelemetry before express/mysql2/pino are required, so their
// auto-instrumentation can patch them. Loaded with:
//   node --require ./src/tracing.js src/server.js      (Dockerfile CMD, npm start)
// The backend is CommonJS, so --require (not --import) is the documented form.
// Spans are flushed by server.js at the end of its graceful shutdown (SIGTERM).

require('./otel').start();
