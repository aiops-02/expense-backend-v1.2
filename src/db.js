'use strict';

const mysql = require('mysql2/promise');
const config = require('./config');
const faults = require('./lib/faults');
const requestContext = require('./middleware/request-context');
const { activeSpan } = require('./metrics/exemplars');
const { instrumentQuery, registerPoolGauges, observeQuery, observeAcquire, countError } = require('./metrics/db');

// One pool for the whole process. Size, queue limit and connect timeout come
// from the environment (DB_POOL_SIZE, DB_POOL_QUEUE_LIMIT, DB_CONNECT_TIMEOUT_MS)
// so the pool lessons and drills can change them without a code change. The
// defaults are the values the pool always had: 10, no queue limit, 3 s.
const pool = mysql.createPool({
  host: config.db.host,
  port: config.db.port,
  database: config.db.name,
  user: config.db.user,
  password: config.db.password,
  connectionLimit: config.db.poolSize,
  waitForConnections: true,
  queueLimit: config.db.poolQueueLimit,
  connectTimeout: config.db.connectTimeoutMs, // fail fast when MySQL is down instead of hanging requests
  enableKeepAlive: true,
  timezone: 'Z',
  dateStrings: true, // DATE -> 'YYYY-MM-DD', no JS timezone shifts
  decimalNumbers: true, // DECIMAL -> number (amounts fit easily in a double)
  charset: 'utf8mb4',
});

// Store and compare every DATETIME in UTC, whatever the MySQL server's own
// timezone is, so CURRENT_TIMESTAMP defaults and UTC_TIMESTAMP() agree.
pool.pool.on('connection', (conn) => {
  conn.query("SET time_zone = '+00:00'");
});

registerPoolGauges(pool, config.db.poolSize);

const since = (t0) => process.hrtime.bigint() - t0; // nanoseconds

// Takes a connection from the pool and measures how long that took: the POOL
// WAIT. Usually ~0; it grows when every connection is busy (drill D06) or held
// by a leak (drill D07). It is not a span on purpose: in a trace it shows as a
// gap before the first mysql2 span ("a gap = time nobody instrumented").
//   db_pool_acquire_seconds (histogram, exemplars), db_wait_ms in the request log,
//   dbwait in Server-Timing.
async function acquire() {
  const store = requestContext.current();
  const span = activeSpan();
  const t0 = process.hrtime.bigint();
  try {
    return await pool.getConnection();
  } catch (err) {
    countError(err); // ECONNREFUSED, ER_CON_COUNT_ERROR, POOL_QUEUE_LIMIT ...
    throw err;
  } finally {
    const waited = since(t0);
    observeAcquire(Number(waited) / 1e9, span);
    if (store) store.dbWaitNs += waited;
  }
}

// Every query in the app goes through this wrapper. The caller names the
// operation (select/insert/update/delete/other) and the main table explicitly
// for the expense_db_* metrics; the SQL text is never a label. `executor` is
// the pool by default, or a transaction connection.
//   const rows = await timedQuery({ operation: 'select', table: 'expenses' }, sql, params);
//
// Two timers:
//   expense_db_query_duration_seconds  pool wait + query (as since eks-1.0.0)
//   db_query_duration_seconds          query only: starts after the connection is
//                                      acquired (network + MySQL). db_ms, Server-Timing db.
async function timedQuery(labels, sql, params = [], executor = pool) {
  return instrumentQuery(labels, async () => {
    const conn = executor === pool ? await acquire() : executor;
    try {
      return await runQuery(conn, sql, params);
    } finally {
      if (executor === pool) conn.release();
    }
  });
}

async function runQuery(conn, sql, params) {
  const store = requestContext.current();
  const span = activeSpan();
  const t0 = process.hrtime.bigint();
  try {
    await applyDbFaults();
    const [rows] = await conn.query(sql, params);
    return rows;
  } catch (err) {
    countError(err);
    throw err;
  } finally {
    const took = since(t0);
    observeQuery(sql, Number(took) / 1e9, span);
    if (store) {
      store.dbNs += took;
      store.dbQueries += 1;
    }
  }
}

// Failure injection (debug API only): DB latency and errors happen inside the
// timed span, so they show up in the DB metrics.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function applyDbFaults() {
  const { latencyMs, errorRate } = faults.flags.db;
  if (latencyMs > 0) await sleep(latencyMs);
  if (errorRate > 0 && Math.random() < errorRate) {
    const err = new Error('Injected database failure (debug API)');
    err.code = 'INJECTED_DB_FAILURE';
    throw err;
  }
}

// Runs fn(conn) inside a transaction on a dedicated connection (its wait counts
// as pool wait like any other).
async function withTransaction(fn) {
  const conn = await acquire();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { pool, timedQuery, withTransaction, acquire };
