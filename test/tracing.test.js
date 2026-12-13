'use strict';

// Tracing, exemplars, Server-Timing and the drill endpoints (eks-1.2.0).
// Starts the real server as a child process, the way the image does
// (node --require <tracing bootstrap> src/server.js), and reads its stdout (log
// lines) and stderr (one "SPAN {...}" line per finished span, from
// scripts/trace-to-stderr.js):
//   - an incoming traceparent -> the request's log line has the same trace_id;
//   - Server-Timing has numeric dbwait/db/app durations;
//   - /metrics is OpenMetrics and has a # {trace_id="..."} exemplar after a sampled request;
//   - health checks and /metrics make no span and no log line;
//   - db_ms / db_wait_ms / db_queries on the request line;
//   - /api/debug/* drill endpoints: 404 when disabled, limits enforced when enabled;
//   - the production bootstrap (src/tracing.js, OTLP to an unreachable endpoint)
//     still serves requests.
// No database needed: DB_PORT points at a closed port (ECONNREFUSED). Run with: npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const TRACE_HELPER = path.join(ROOT, 'scripts', 'trace-to-stderr.js');
const REAL_TRACING = path.join(ROOT, 'src', 'tracing.js');
const SERVER = path.join(ROOT, 'src', 'server.js');

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_SPAN = '00f067aa0ba902b7';
const EXEMPLAR_TRACE_ID = '5e1f00d2a7b84c3f9d6e2b1a0c9f8e7d';
const UNSAMPLED_TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const DEBUG_TOKEN = 'test-debug-token-123';
const TOKEN = { 'X-Debug-Token': DEBUG_TOKEN };

async function freePort() {
  const srv = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

// One child server; collects JSON log lines (stdout) and spans (stderr).
async function startServer({ bootstrap, env = {} }) {
  const [port, metricsPort, dbPort, otlpPort] = [await freePort(), await freePort(), await freePort(), await freePort()];
  const child = spawn(process.execPath, ['--require', bootstrap, SERVER], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      METRICS_PORT: String(metricsPort),
      DB_HOST: '127.0.0.1',
      DB_PORT: String(dbPort),
      DB_NAME: 'expense_test',
      DB_USER: 'test',
      DB_PASSWORD: 'db-password-must-not-appear',
      JWT_SECRET: 'test-secret-that-is-at-least-32-characters',
      LOG_LEVEL: 'info',
      OTEL_SERVICE_NAME: 'expense-backend',
      OTEL_TRACES_SAMPLER: 'parentbased_always_on',
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${otlpPort}`, // nothing listens: spans are dropped
      OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
      OTEL_METRICS_EXPORTER: 'none',
      OTEL_LOGS_EXPORTER: 'none',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const s = { child, base: `http://127.0.0.1:${port}`, metricsBase: `http://127.0.0.1:${metricsPort}`, logs: [], spans: [] };
  const lineReader = (stream, onLine) => {
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      buf += chunk;
      const parts = buf.split('\n');
      buf = parts.pop();
      parts.filter(Boolean).forEach(onLine);
    });
  };
  lineReader(child.stdout, (l) => s.logs.push(l));
  lineReader(child.stderr, (l) => {
    if (l.startsWith('SPAN ')) s.spans.push(JSON.parse(l.slice(5)));
  });
  // Ready when the API answers.
  const started = Date.now();
  for (;;) {
    try {
      await fetch(`${s.base}/api/health/live`);
      break;
    } catch {
      if (Date.now() - started > 15_000) throw new Error(`server did not start:\n${s.logs.join('\n')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return s;
}

function stop(s) {
  return new Promise((resolve) => {
    if (!s || s.child.exitCode !== null) return resolve();
    s.child.once('exit', resolve);
    s.child.kill('SIGTERM');
    setTimeout(() => s.child.kill('SIGKILL'), 5000).unref();
  });
}

function waitForLog(s, predicate, ms = 10_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      for (const l of s.logs) {
        try {
          const o = JSON.parse(l);
          if (predicate(o)) return resolve(o);
        } catch {
          // not JSON
        }
      }
      if (Date.now() - started > ms) return reject(new Error(`no matching log line; got:\n${s.logs.join('\n')}`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

let traced; // scripts/trace-to-stderr.js, drill endpoints OFF
let drills; // scripts/trace-to-stderr.js, ENABLE_DEBUG_ENDPOINTS=true
let real; // src/tracing.js (OTLP exporter, unreachable endpoint)

test.before(async () => {
  [traced, drills, real] = await Promise.all([
    startServer({ bootstrap: TRACE_HELPER }),
    startServer({ bootstrap: TRACE_HELPER, env: { ENABLE_DEBUG_ENDPOINTS: 'true', DEBUG_TOKEN } }),
    startServer({ bootstrap: REAL_TRACING }),
  ]);
});

test.after(async () => {
  await Promise.all([stop(traced), stop(drills), stop(real)]);
});

// ---- trace context in logs ------------------------------------------------------

test('an incoming traceparent: the request log line carries the same trace_id', async () => {
  const res = await fetch(`${traced.base}/api/no-such-route`, {
    headers: { traceparent: `00-${TRACE_ID}-${PARENT_SPAN}-01`, 'X-Request-ID': 'trace-test-1' },
  });
  assert.equal(res.status, 404);
  const line = await waitForLog(traced, (o) => o.request_id === 'trace-test-1');
  assert.equal(line.trace_id, TRACE_ID);
  assert.match(line.span_id, /^[0-9a-f]{16}$/);
  assert.equal(line.trace_flags, '01');

  // The backend's SERVER span continues nginx's trace: same trace id, nginx's span as parent.
  await settle();
  const server = traced.spans.find((sp) => sp.trace_id === TRACE_ID && sp.kind === 1);
  assert.ok(server, `no SERVER span for the trace; spans: ${JSON.stringify(traced.spans)}`);
  assert.equal(server.parent_span_id, PARENT_SPAN);
});

test('Server-Timing: dbwait, db and app with numeric durations', async () => {
  const res = await fetch(`${traced.base}/api/no-such-route`);
  const header = res.headers.get('server-timing');
  assert.ok(header, 'Server-Timing header missing');
  const parts = Object.fromEntries(
    header.split(',').map((p) => {
      const [name, ...params] = p.trim().split(';');
      const dur = params.find((x) => x.startsWith('dur='));
      return [name, dur ? Number(dur.slice(4)) : NaN];
    }),
  );
  for (const name of ['dbwait', 'db', 'app']) {
    assert.ok(Number.isFinite(parts[name]) && parts[name] >= 0, `${name} dur not numeric in "${header}"`);
  }
});

test('a DB failure: the error line has trace_id, db_wait_ms, db_ms and db_queries', async () => {
  const res = await fetch(`${traced.base}/api/auth/signin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', traceparent: `00-${'1'.repeat(32)}-${PARENT_SPAN}-01`, 'X-Request-ID': 'trace-test-db' },
    body: JSON.stringify({ email: 'someone@example.com', password: 'whatever-password' }),
  });
  assert.equal(res.status, 500);
  const line = await waitForLog(traced, (o) => o.request_id === 'trace-test-db');
  assert.equal(line.level, 'error');
  assert.equal(line.trace_id, '1'.repeat(32));
  assert.equal(typeof line.db_ms, 'number');
  assert.equal(typeof line.db_wait_ms, 'number');
  assert.ok(line.db_wait_ms > 0, 'the failed connect attempt is pool wait');
  assert.equal(line.db_queries, 0, 'no query ran: the connection was refused');
});

// ---- exemplars ------------------------------------------------------------------

test('/metrics is OpenMetrics with a trace_id exemplar for a sampled request only', async () => {
  // Each bucket keeps its LATEST sampled exemplar: a sampled request, then an
  // unsampled one on the same route (it must not replace the exemplar).
  await fetch(`${traced.base}/api/no-such-route`, { headers: { traceparent: `00-${EXEMPLAR_TRACE_ID}-${PARENT_SPAN}-01` } });
  await fetch(`${traced.base}/api/no-such-route`, { headers: { traceparent: `00-${UNSAMPLED_TRACE_ID}-${PARENT_SPAN}-00` } });
  const res = await fetch(`${traced.metricsBase}/metrics`);
  assert.match(res.headers.get('content-type'), /^application\/openmetrics-text/);
  const body = await res.text();
  assert.ok(body.trimEnd().endsWith('# EOF'), 'OpenMetrics ends with # EOF');
  assert.match(body, new RegExp(`http_request_duration_seconds_bucket\\{[^}]*\\} \\d+ # \\{trace_id="${EXEMPLAR_TRACE_ID}"\\}`));
  assert.ok(!body.includes(UNSAMPLED_TRACE_ID), 'an unsampled request must not become an exemplar');
  // Existing series names are unchanged by the format switch.
  assert.match(body, /^http_requests_total\{/m);
  assert.match(body, /^db_errors_total\{code="ECONNREFUSED"\} [1-9]/m);
  assert.match(body, /^db_pool_size 10$/m);
});

// ---- no probe noise ---------------------------------------------------------------

test('health checks and /metrics produce no span and no log line', async () => {
  await settle();
  const before = { logs: traced.logs.length, spans: traced.spans.length };
  await fetch(`${traced.base}/api/health/live`);
  await fetch(`${traced.base}/api/health/ready`); // runs SELECT 1 (fails): still no span
  await fetch(`${traced.metricsBase}/metrics`);
  await settle(500);
  const newSpans = traced.spans.slice(before.spans);
  assert.deepEqual(newSpans, [], `unexpected spans: ${JSON.stringify(newSpans)}`);
  assert.deepEqual(traced.logs.slice(before.logs), []);
});

// ---- drill endpoints ----------------------------------------------------------------

const DRILL_ROUTES = [
  ['GET', '/api/debug/slow-query?seconds=0'],
  ['GET', '/api/debug/n-plus-one?n=1'],
  ['POST', '/api/debug/leak?count=1'],
  ['POST', '/api/debug/release'],
  ['GET', '/api/debug/cpu?ms=10'],
  ['GET', '/api/debug/error'],
];

test('drill endpoints are a 404 when ENABLE_DEBUG_ENDPOINTS is not true (with or without the token)', async () => {
  for (const [method, url] of DRILL_ROUTES) {
    assert.equal((await fetch(`${traced.base}${url}`, { method })).status, 404, url);
    assert.equal((await fetch(`${traced.base}${url}`, { method, headers: TOKEN })).status, 404, `${url} with token`);
  }
});

test('drill endpoints need X-Debug-Token when enabled: 401 without it or with a wrong one', async () => {
  for (const [method, url] of DRILL_ROUTES) {
    const none = await fetch(`${drills.base}${url}`, { method });
    assert.equal(none.status, 401, `${url} without token`);
    assert.equal((await none.json()).error.code, 'unauthenticated');
    const wrong = await fetch(`${drills.base}${url}`, { method, headers: { 'X-Debug-Token': 'test-debug-token-124' } });
    assert.equal(wrong.status, 401, `${url} wrong token`);
    const short = await fetch(`${drills.base}${url}`, { method, headers: { 'X-Debug-Token': 'x' } });
    assert.equal(short.status, 401, `${url} short token`);
  }
  // Express matches routes in any letter case: the token check applies there too.
  assert.equal((await fetch(`${drills.base}/API/Debug/cpu?ms=10`)).status, 401);
});

test('big-response is gone from the drill router', async () => {
  assert.equal((await fetch(`${drills.base}/api/debug/big-response?kb=1`, { headers: TOKEN })).status, 404);
});

test('drill endpoints work and enforce their limits when enabled, with the token', async () => {
  const call = (url, method = 'GET') => fetch(`${drills.base}${url}`, { method, headers: TOKEN });
  assert.equal((await call('/api/debug/cpu?ms=20')).status, 200);
  assert.equal((await call('/api/debug/cpu?ms=3001')).status, 400);
  assert.equal((await call('/api/debug/slow-query?seconds=11')).status, 400);
  assert.equal((await call('/api/debug/n-plus-one?n=201')).status, 400);
  assert.equal((await call('/api/debug/leak?count=51', 'POST')).status, 400);
  assert.equal((await call('/api/debug/error')).status, 500);
  const released = await call('/api/debug/release', 'POST');
  assert.deepEqual(await released.json(), { released: 0 });
  const line = await waitForLog(drills, (o) => o.route === '/api/debug/error' && o.res?.statusCode === 500);
  assert.equal(line.level, 'error');
  assert.equal(line.err.code, 'DRILL_ERROR');
});

// ---- the production bootstrap -------------------------------------------------------

test('src/tracing.js: requests are served and traced while the collector is unreachable', async () => {
  const res = await fetch(`${real.base}/api/no-such-route`, { headers: { 'X-Request-ID': 'real-bootstrap' } });
  assert.equal(res.status, 404);
  const line = await waitForLog(real, (o) => o.request_id === 'real-bootstrap');
  // No traceparent: the backend starts its own (sampled) trace.
  assert.match(line.trace_id, /^[0-9a-f]{32}$/);
});

// ---- debug switches need a token ------------------------------------------------------

for (const flag of ['ENABLE_DEBUG_ENDPOINTS', 'ENABLE_DEBUG_API']) {
  test(`${flag}=true without DEBUG_TOKEN: the backend refuses to start`, async () => {
    const child = spawn(process.execPath, [SERVER], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        PORT: String(await freePort()),
        METRICS_PORT: String(await freePort()),
        DB_HOST: '127.0.0.1',
        DB_NAME: 'expense_test',
        DB_USER: 'test',
        DB_PASSWORD: 'x',
        JWT_SECRET: 'test-secret-that-is-at-least-32-characters',
        [flag]: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    const code = await new Promise((r) => child.once('exit', r));
    clearTimeout(timer);
    assert.notEqual(code, 0, `exit code; output:\n${out}`);
    assert.match(out, /DEBUG_TOKEN \(at least 8 characters\) is required/);
  });
}
