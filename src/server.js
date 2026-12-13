'use strict';

const config = require('./config');
const logger = require('./logger');
const { pool } = require('./db');
const { buildApp } = require('./app');
const { startMetricsServer } = require('./metrics/server');
const otel = require('./otel');

const SHUTDOWN_GRACE_MS = 10_000;

const app = buildApp();
const server = app.listen(config.port, () => {
  // No secrets here: host, port and database name only. The DB pool connects on
  // the first query, so a MySQL outage shows up on requests, not at startup.
  logger.info(
    { port: config.port, metrics_port: config.metrics.port, db_host: config.db.host, db_port: config.db.port, db_name: config.db.name },
    `expense-backend listening on port ${config.port}`,
  );
});

const metricsServer = startMetricsServer(config.metrics.port);
if (config.metrics.debugRawPath) {
  logger.warn(
    'METRICS_DEBUG_RAW_PATH=true: HTTP metrics are labelled with raw request paths. ' +
      'This creates one series per distinct URL (cardinality lesson only). Never use it in a real deployment.',
  );
}

server.on('error', (err) => {
  logger.fatal({ err }, 'HTTP server failed');
  process.exit(1);
});

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, `${signal} received, shutting down (up to ${SHUTDOWN_GRACE_MS / 1000}s for in-flight requests)`);

  // Hard stop if in-flight requests don't finish in time.
  const timer = setTimeout(() => {
    logger.error('in-flight requests did not finish in time, closing them');
    server.closeAllConnections();
  }, SHUTDOWN_GRACE_MS);
  timer.unref();

  // Stop accepting new connections; the callback runs once in-flight requests finish.
  server.close(async () => {
    clearTimeout(timer);
    await new Promise((resolve) => metricsServer.close(resolve));
    try {
      await pool.end();
    } catch (err) {
      logger.error({ err }, 'closing the DB pool failed');
    }
    // Last: export the spans of the requests that just finished (no-op without tracing).
    await otel.shutdown();
    logger.info('shutdown complete');
    process.exit(0);
  });
  // Keep-alive sockets with no request in flight would otherwise hold close()
  // open until the client gives up on them. Close each one as soon as its
  // last in-flight response has been sent.
  server.closeIdleConnections();
  setInterval(() => server.closeIdleConnections(), 100).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
