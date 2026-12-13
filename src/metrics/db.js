'use strict';

// Database metrics.
//
// Since eks-1.0.0 (unchanged): expense_db_query_duration_seconds and
// expense_db_query_errors_total, labelled by operation and table as named by the
// caller; their time INCLUDES waiting for a pool connection. expense_db_pool_*.
//
// Since eks-1.2.0 (tracing and DB observability): the DB hop split in two,
//   db_pool_acquire_seconds     waiting for a free pool connection (ours: the app queues)
//   db_query_duration_seconds   after the connection is acquired: network + MySQL only
// plus the pool's state (db_pool_connections, db_pool_waiting_requests,
// db_pool_size) and db_errors_total by error code (a fixed list). Both histograms
// carry exemplars (trace_id of a sampled request).

const { client, register } = require('./registry');
const { exemplarFor } = require('./exemplars');

const OPERATIONS = new Set(['select', 'insert', 'update', 'delete', 'other']);
const TABLES = new Set(['users', 'categories', 'expenses', 'budgets', 'other']);

const queryDuration = new client.Histogram({
  name: 'expense_db_query_duration_seconds',
  help: 'Database query duration in seconds, by operation and main table.',
  labelNames: ['operation', 'table'],
  buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
  registers: [register],
});

const queryErrors = new client.Counter({
  name: 'expense_db_query_errors_total',
  help: 'Database queries that failed, by operation and main table.',
  labelNames: ['operation', 'table'],
  registers: [register],
});

// ---- since eks-1.2.0 -----------------------------------------------------------

// From 1 ms (an indexed lookup on the same node) to 2.5 s (a lock wait or SLEEP).
const DB_QUERY_BUCKETS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5];
// Pool wait is usually ~0 (a free connection is there): the small buckets matter.
const POOL_ACQUIRE_BUCKETS = [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

// Starts AFTER the pool handed out a connection, so it is the pure round trip:
// network to MySQL + MySQL's own time + network back. The dashboard calls it
// "DB client time"; MySQL's own share comes from performance_schema, the
// difference is the network (alert DBNetworkGapHigh).
const dbQueryDuration = new client.Histogram({
  name: 'db_query_duration_seconds',
  help: 'Database query round trip in seconds (after a pool connection was acquired), by SQL operation.',
  labelNames: ['operation'],
  buckets: DB_QUERY_BUCKETS,
  enableExemplars: true,
  registers: [register],
});

const poolAcquire = new client.Histogram({
  name: 'db_pool_acquire_seconds',
  help: 'Time spent waiting for a free MySQL pool connection, in seconds.',
  buckets: POOL_ACQUIRE_BUCKETS,
  enableExemplars: true,
  registers: [register],
});

// A fixed list: anything else is "other", so an unexpected error can never add a series.
const ERROR_CODES = [
  'ER_CON_COUNT_ERROR', // MySQL: max_connections reached
  'ER_ACCESS_DENIED_ERROR', // wrong user/password
  'ER_LOCK_WAIT_TIMEOUT', // waited innodb_lock_wait_timeout for a row lock
  'ER_LOCK_DEADLOCK', // MySQL picked this transaction as the deadlock victim
  'ECONNREFUSED', // nothing listens on host:3306 (MySQL down, pod restarting)
  'ENOTFOUND', // the host name does not resolve (Service gone)
  'ETIMEDOUT', // no answer within DB_CONNECT_TIMEOUT_MS (network)
  'PROTOCOL_CONNECTION_LOST', // MySQL closed the connection (restart, kill)
  'POOL_QUEUE_LIMIT', // our own pool refused: DB_POOL_QUEUE_LIMIT callers already waiting
  'other',
];
const ERROR_CODE_SET = new Set(ERROR_CODES);

const dbErrors = new client.Counter({
  name: 'db_errors_total',
  help: 'Failed database calls (connect or query), by error code (fixed list, else "other").',
  labelNames: ['code'],
  registers: [register],
});
// Every code starts at 0, so rate() and increase() work from the first error on.
for (const code of ERROR_CODES) dbErrors.inc({ code }, 0);

function errorCode(err) {
  if (!err) return 'other';
  if (ERROR_CODE_SET.has(err.code)) return err.code;
  // mysql2's pool rejects with a plain Error (no code) when its queue is full.
  if (/queue limit reached/i.test(err.message || '')) return 'POOL_QUEUE_LIMIT';
  return 'other';
}

const countError = (err) => dbErrors.inc({ code: errorCode(err) });

const OPERATIONS_FROM_SQL = new Set(['select', 'insert', 'update', 'delete']);
// The operation from the first SQL word; the SQL text itself never becomes a label.
function operationOf(sql) {
  const m = /^\s*([A-Za-z]+)/.exec(typeof sql === 'string' ? sql : '');
  const word = m ? m[1].toLowerCase() : '';
  return OPERATIONS_FROM_SQL.has(word) ? word : 'other';
}

function observeQuery(sql, seconds, span) {
  dbQueryDuration.observe({ labels: { operation: operationOf(sql) }, value: seconds, exemplarLabels: exemplarFor(span) });
}

function observeAcquire(seconds, span) {
  poolAcquire.observe({ value: seconds, exemplarLabels: exemplarFor(span) });
}

// ---- since eks-1.0.0 ------------------------------------------------------------

// Labels come from fixed lists only; anything else becomes "other", so a typo
// can never create a new series.
function dbLabels({ operation, table } = {}) {
  return {
    operation: OPERATIONS.has(operation) ? operation : 'other',
    table: TABLES.has(table) ? table : 'other',
  };
}

// Times fn() and records duration and errors under the given labels.
async function instrumentQuery(labels, fn) {
  const l = dbLabels(labels);
  const end = queryDuration.startTimer(l);
  try {
    return await fn();
  } catch (err) {
    queryErrors.inc(l);
    throw err;
  } finally {
    end();
  }
}

// ---- pool gauges -------------------------------------------------------------

// Size of one of mysql2's private pool collections, or null if unreadable.
function sizeOf(collection) {
  if (collection == null) return null;
  if (typeof collection.length === 'number') return collection.length;
  if (typeof collection.size === 'number') return collection.size;
  if (typeof collection.size === 'function') return collection.size();
  return null;
}

function registerPoolGauges(promisePool, poolSize) {
  const core = promisePool.pool ?? promisePool;

  // Fallback if mysql2's private fields ever change: track pool events.
  const tracked = { active: 0, idle: 0, pending: 0 };
  core.on('connection', () => {
    tracked.idle += 1;
  });
  core.on('acquire', () => {
    tracked.active += 1;
    tracked.idle = Math.max(0, tracked.idle - 1);
    tracked.pending = Math.max(0, tracked.pending - 1);
  });
  core.on('release', () => {
    tracked.active = Math.max(0, tracked.active - 1);
    tracked.idle += 1;
  });
  core.on('enqueue', () => {
    tracked.pending += 1;
  });

  // Why mysql2's private fields first: pool events can't see a connection the
  // SERVER dropped (MySQL restart, KILL, wait_timeout). mysql2 removes it from
  // the pool without an event, so event counting drifts after drill D14. The
  // event-tracked values are only the fallback if those fields ever change.
  function read() {
    try {
      const all = sizeOf(core._allConnections);
      const free = sizeOf(core._freeConnections);
      const queued = sizeOf(core._connectionQueue);
      if (all !== null && free !== null && queued !== null) {
        return { active: Math.max(0, all - free), idle: free, pending: queued };
      }
    } catch {
      // fall through to the event-tracked values
    }
    return tracked;
  }

  new client.Gauge({
    name: 'expense_db_pool_connections',
    help: 'Connections in the MySQL pool, by state (active = checked out, idle = free).',
    labelNames: ['state'],
    registers: [register],
    collect() {
      try {
        const s = read();
        this.set({ state: 'active' }, s.active);
        this.set({ state: 'idle' }, s.idle);
      } catch {
        // never fail a scrape
      }
    },
  });

  new client.Gauge({
    name: 'expense_db_pool_pending_requests',
    help: 'Callers waiting for a free MySQL pool connection.',
    registers: [register],
    collect() {
      try {
        this.set(read().pending);
      } catch {
        // never fail a scrape
      }
    },
  });

  // ---- since eks-1.2.0: same values, the names used by the DB dashboards and alerts
  new client.Gauge({
    name: 'db_pool_connections',
    help: 'MySQL pool connections by state: in_use (checked out) or idle (open, free).',
    labelNames: ['state'],
    registers: [register],
    collect() {
      try {
        const s = read();
        this.set({ state: 'in_use' }, s.active);
        this.set({ state: 'idle' }, s.idle);
      } catch {
        // never fail a scrape
      }
    },
  });

  new client.Gauge({
    name: 'db_pool_waiting_requests',
    help: 'Requests queued for a free MySQL pool connection.',
    registers: [register],
    collect() {
      try {
        this.set(read().pending);
      } catch {
        // never fail a scrape
      }
    },
  });

  const size = new client.Gauge({
    name: 'db_pool_size',
    help: 'Configured maximum number of MySQL pool connections (DB_POOL_SIZE).',
    registers: [register],
  });
  size.set(poolSize);
}

module.exports = {
  instrumentQuery,
  registerPoolGauges,
  dbLabels,
  queryErrors,
  observeQuery,
  observeAcquire,
  countError,
  errorCode,
  operationOf,
  ERROR_CODES,
  DB_QUERY_BUCKETS,
  POOL_ACQUIRE_BUCKETS,
};
