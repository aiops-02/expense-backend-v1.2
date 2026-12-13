'use strict';

// Drill endpoints for the database and tracing drills (drills/db/ in the infra
// repo). Mounted by app.js ONLY when ENABLE_DEBUG_ENDPOINTS=true; otherwise
// /api/debug/* is a 404. Each one is a normal request: traced, logged, measured.
//
// Never public: nginx answers /api/debug/ with 404 itself (any letter case), so
// these are only reachable from inside the cluster
// (curl -H "X-Debug-Token: ..." http://backend:8080/api/debug/...). Such a
// request skips nginx, so its trace STARTS at the backend. Every route also
// needs the X-Debug-Token header (env DEBUG_TOKEN, same token as the
// fault-injection API): without it, 401.
//
// A big response is not here: drill D12 uses the normal, authenticated
// GET /api/expenses/export through the ALB (routes/expenses.js).
//
//   GET  /api/debug/slow-query?seconds=2   SELECT SLEEP(?)              (max 10)
//   GET  /api/debug/n-plus-one?n=50        n small SELECTs in a loop     (max 200)
//   POST /api/debug/leak?count=1           take pool connections, never release (max 50 held)
//   POST /api/debug/release                release every leaked connection
//   GET  /api/debug/cpu?ms=500             busy loop, no DB              (max 3000)
//   GET  /api/debug/error                  throws -> 500

const express = require('express');
const { timedQuery, acquire } = require('../db');
const { validate } = require('../middleware/errors');
const { requireDebugToken } = require('../middleware/debug-token');
const { z } = require('../lib/validation');

const router = express.Router();

const MAX_LEAKED = 50;
const leaked = []; // connections taken by /leak, held until /release

const int = (name, min, max, fallback) =>
  z.coerce
    .number()
    .int(`${name} must be a whole number`)
    .min(min, `${name} must be at least ${min}`)
    .max(max, `${name} must be at most ${max}`)
    .default(fallback);

// One slow statement: MySQL itself sleeps, so it shows up as MySQL server time,
// in the slow query log (long_query_time 0.5 s) and as a long mysql2 span.
router.get('/api/debug/slow-query', requireDebugToken, async (req, res) => {
  const { seconds } = validate(z.object({ seconds: z.coerce.number().min(0, 'seconds must be 0 or more').max(10, 'seconds must be at most 10').default(2) }), req.query);
  await timedQuery({ operation: 'select', table: 'other' }, 'SELECT SLEEP(?) AS slept', [seconds]);
  res.json({ slept_seconds: seconds });
});

// N+1: no single query is slow, there are just many of them. Only the trace
// (n mysql2 spans in one request) and db_queries in the log line show it.
router.get('/api/debug/n-plus-one', requireDebugToken, async (req, res) => {
  const { n } = validate(z.object({ n: int('n', 1, 200, 50) }), req.query);
  for (let i = 1; i <= n; i += 1) {
    await timedQuery({ operation: 'select', table: 'categories' }, 'SELECT id FROM categories WHERE id = ?', [i]);
  }
  res.json({ queries: n });
});

// Connection leak: take connections from the pool and keep them. The pool's
// in_use climbs, idle drops to 0, then requests queue for a connection.
router.post('/api/debug/leak', requireDebugToken, async (req, res) => {
  const { count } = validate(z.object({ count: int('count', 1, MAX_LEAKED, 1) }), req.query);
  const take = Math.min(count, MAX_LEAKED - leaked.length);
  for (let i = 0; i < take; i += 1) leaked.push(await acquire());
  res.json({ leaked_now: take, leaked_total: leaked.length, max: MAX_LEAKED });
});

router.post('/api/debug/release', requireDebugToken, (req, res) => {
  const released = leaked.length;
  while (leaked.length > 0) leaked.pop().release();
  res.json({ released });
});

// CPU: blocks the event loop on purpose (every other request on this pod waits).
router.get('/api/debug/cpu', requireDebugToken, (req, res) => {
  const { ms } = validate(z.object({ ms: int('ms', 1, 3000, 500) }), req.query);
  const end = Date.now() + ms;
  let x = 0;
  while (Date.now() < end) x += Math.sqrt(x + 1);
  res.json({ busy_ms: ms });
});

// An unexpected error without any DB trouble -> 500 (central error handler).
router.get('/api/debug/error', requireDebugToken, () => {
  const err = new Error('Drill error (debug endpoint)');
  err.code = 'DRILL_ERROR';
  throw err;
});

module.exports = { router, leaked };
