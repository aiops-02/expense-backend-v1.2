'use strict';

// Per-request timing that the DB layer adds to, without passing `req` around:
//
//   db_ms       time spent in queries (round trip: network + MySQL), summed
//   db_wait_ms  time spent waiting for a free pool connection, summed
//   db_queries  number of queries
//
// An AsyncLocalStorage store is created when the request starts; everything the
// request does afterwards (route handler, awaits, mysql2 callbacks) sees the same
// store, so src/db.js can add to it. The request's log line (request-log.js)
// prints the three values, and the Server-Timing header shows them to the browser.
//
// Server-Timing (set just before the headers are written, via on-headers):
//   Server-Timing: dbwait;dur=0.1;desc="pool wait", db;dur=4.1;desc="mysql (client)", app;dur=12.6;desc="backend total"
// DevTools -> Network -> a request -> Timing shows these next to the network
// phases: what was OUR time, the rest of "Waiting for server response" is network.
//   app = request start -> headers, db = db_ms, dbwait = db_wait_ms.

const { AsyncLocalStorage } = require('node:async_hooks');
const onHeaders = require('on-headers');
const { isExcludedPath } = require('../metrics/http');

const storage = new AsyncLocalStorage();

// The current request's store, or undefined outside a request (startup, probes).
const current = () => storage.getStore();

const ms = (ns) => Math.round(Number(ns) / 1e5) / 10; // nanoseconds -> ms, 1 decimal

function newStore() {
  return { start: process.hrtime.bigint(), dbNs: 0n, dbWaitNs: 0n, dbQueries: 0 };
}

// Plain numbers for the log line.
function summary(store) {
  if (!store) return {};
  return { db_ms: ms(store.dbNs), db_wait_ms: ms(store.dbWaitNs), db_queries: store.dbQueries };
}

function serverTiming(store) {
  const app = ms(process.hrtime.bigint() - store.start);
  return (
    `dbwait;dur=${ms(store.dbWaitNs)};desc="pool wait", ` +
    `db;dur=${ms(store.dbNs)};desc="mysql (client)", ` +
    `app;dur=${app};desc="backend total"`
  );
}

function requestContext() {
  return function requestContextMiddleware(req, res, next) {
    const store = newStore();
    res.locals.timing = store; // the request log reads it at the end of the request
    // Probes get no header: nobody reads it and they are excluded everywhere else.
    if (!isExcludedPath(req.path)) {
      onHeaders(res, function setServerTiming() {
        this.setHeader('Server-Timing', serverTiming(store));
      });
    }
    storage.run(store, next);
  };
}

module.exports = { requestContext, current, summary, serverTiming, newStore, storage };
