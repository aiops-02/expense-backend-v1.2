'use strict';

const express = require('express');
const cookieParser = require('cookie-parser');
const config = require('./config');
const { notFoundHandler, errorHandler } = require('./middleware/errors');
const { httpMetricsMiddleware } = require('./metrics/http');
const { requestLog } = require('./middleware/request-log');
const { requestContext } = require('./middleware/request-context');

const healthRoutes = require('./routes/health');
const authRoutes = require('./routes/auth');
const expenseRoutes = require('./routes/expenses');
const categoryRoutes = require('./routes/categories');
const budgetRoutes = require('./routes/budgets');
const insightRoutes = require('./routes/insights');
const sampleDataRoutes = require('./routes/sample-data');
const debug = require('./routes/debug');
const drills = require('./routes/drills');

function buildApp() {
  const app = express();

  // Behind ALB -> nginx. Without this, req.secure is false and Express refuses
  // to send the Secure auth cookie.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Route convention: every router declares FULL parameterised paths
  // ('/api/expenses/:id') and is mounted at the root, so
  // req.baseUrl + req.route.path is the complete route template, used as the
  // metrics `route` label. Never build a route from a raw path.

  // ---------------------------------------------------------------------------
  // Middleware, in order. Keep this block together.
  //
  // 1. Metrics: first, so every request is timed, including body-parsing
  //    errors and injected latency. Health checks are excluded inside it.
  app.use(httpMetricsMiddleware({ rawPath: config.metrics.debugRawPath }));
  //
  // 1b. Request context: per-request DB timing (db_ms, db_wait_ms, db_queries)
  //     that src/db.js adds to, and the Server-Timing response header.
  app.use(requestContext());
  //
  // 2. Request log: one JSON line per finished request, with its request_id
  //    (from nginx's X-Request-ID) and the same route as the metrics. Before
  //    body parsing, so a malformed body is logged too. Health checks skipped.
  app.use(requestLog());
  //
  // 3. Body parsing
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());
  //
  // 4. Routes
  //    Fault injection (failure lessons) runs just before the routes, and is
  //    only mounted when ENABLE_DEBUG_API=true. Otherwise /api/debug/* is a 404.
  if (config.enableDebugApi) {
    app.use(debug.faultInjection);
    app.use(debug.router);
  }
  //    Drill endpoints (slow query, N+1, pool leak, CPU, error): only when
  //    ENABLE_DEBUG_ENDPOINTS=true, and each needs X-Debug-Token (DEBUG_TOKEN).
  //    Otherwise /api/debug/* is a 404.
  if (config.enableDebugEndpoints) {
    app.use(drills.router);
  }
  app.use(healthRoutes);
  app.use(authRoutes);
  app.use(expenseRoutes);
  app.use(categoryRoutes);
  app.use(budgetRoutes);
  app.use(insightRoutes);
  app.use(sampleDataRoutes);
  //
  // 5. 404 for anything no route matched (route label "unmatched")
  app.use(notFoundHandler);
  //
  // 6. Central error handler (must be last)
  app.use(errorHandler);
  // ---------------------------------------------------------------------------

  return app;
}

module.exports = { buildApp };
