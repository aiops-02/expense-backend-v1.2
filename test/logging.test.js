'use strict';

// JSON logs (eks-1.1.0). Starts the real server as a child process and reads its
// stdout, so this checks exactly what Kubernetes (and Loki) will see:
//   - every line is valid JSON with a text level, service and version;
//   - health checks and /metrics produce no line;
//   - request_id echoes an incoming X-Request-ID (and the response header);
//   - a database failure is ONE error line with err.code and db_host, and no
//     password or e-mail anywhere;
//   - redaction and the error serializer, on the logger itself.
// No database needed: DB_PORT points at a closed port, so queries fail with
// ECONNREFUSED. Run with: npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Writable } = require('node:stream');

const SERVER = path.join(__dirname, '..', 'src', 'server.js');

// A port nothing listens on (taken from the OS, then released).
async function freePort() {
  const srv = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

let child;
let lines = []; // raw stdout lines
let base;
let metricsBase;

function waitFor(predicate, ms = 10_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const hit = lines.find((l) => {
        try {
          return predicate(JSON.parse(l));
        } catch {
          return false;
        }
      });
      if (hit) return resolve(JSON.parse(hit));
      if (Date.now() - started > ms) return reject(new Error(`no matching log line; got:\n${lines.join('\n')}`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

test.before(async () => {
  const [port, metricsPort, dbPort] = [await freePort(), await freePort(), await freePort()];
  base = `http://127.0.0.1:${port}`;
  metricsBase = `http://127.0.0.1:${metricsPort}`;
  child = spawn(process.execPath, [SERVER], {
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
      APP_REF: 'test-ref',
      LOG_LEVEL: 'info',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    const parts = buf.split('\n');
    buf = parts.pop();
    lines.push(...parts.filter((l) => l !== ''));
  });
  await waitFor((l) => l.msg && l.msg.startsWith('expense-backend listening'));
  await waitFor((l) => l.msg && l.msg.startsWith('metrics listening'));
});

test.after(() => {
  if (child) child.kill();
});

test('startup: JSON line with service, version, port and db_host, no secrets', async () => {
  const l = await waitFor((x) => x.msg && x.msg.startsWith('expense-backend listening'));
  assert.equal(l.level, 'info');
  assert.equal(l.service, 'expense-backend');
  assert.equal(l.version, 'test-ref');
  assert.equal(l.db_host, '127.0.0.1');
  assert.equal(typeof l.port, 'number');
  assert.match(l.time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
});

test('health checks and /metrics produce no log line', async () => {
  const before = lines.length;
  await fetch(`${base}/api/health/live`).then((r) => r.text());
  await fetch(`${base}/api/health/ready`).then((r) => r.text()); // 503: no DB, still not logged
  await fetch(`${metricsBase}/metrics`).then((r) => r.text());
  // a request that IS logged, as a marker that the server has written everything before it
  await fetch(`${base}/api/does-not-exist`, { headers: { 'X-Request-ID': 'marker-health' } }).then((r) => r.text());
  await waitFor((l) => l.request_id === 'marker-health');
  const added = lines.slice(before).map((l) => JSON.parse(l));
  assert.deepEqual(added.map((l) => l.request_id), ['marker-health'], `unexpected lines: ${JSON.stringify(added)}`);
});

test('404: warn line, route "unmatched", request_id from X-Request-ID echoed in the response', async () => {
  const res = await fetch(`${base}/api/nope?x=1`, { headers: { 'X-Request-ID': 'abc123def456' } });
  await res.text();
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('x-request-id'), 'abc123def456');
  const l = await waitFor((x) => x.request_id === 'abc123def456');
  assert.equal(l.level, 'warn');
  assert.equal(l.route, 'unmatched');
  assert.deepEqual(l.req, { method: 'GET', url: '/api/nope?x=1' });
  assert.deepEqual(l.res, { statusCode: 404 });
  assert.equal(typeof l.responseTime, 'number');
  assert.equal(l.msg, 'GET unmatched 404');
});

test('no X-Request-ID, or one that is not an id: a new UUID is used and returned', async () => {
  for (const headers of [{}, { 'X-Request-ID': 'has spaces {and} braces' }]) {
    const res = await fetch(`${base}/api/nope`, { headers });
    await res.text();
    const id = res.headers.get('x-request-id');
    assert.match(id, /^[0-9a-f-]{36}$/);
    await waitFor((x) => x.request_id === id);
  }
});

test('database down: ONE error line with err.code, db_host, route; no password or e-mail', async () => {
  const before = lines.length;
  const res = await fetch(`${base}/api/auth/signin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Request-ID': 'db-down-1' },
    body: JSON.stringify({ email: 'student@example.com', password: 'user-password-must-not-appear' }),
  });
  await res.text();
  assert.equal(res.status, 500);
  const l = await waitFor((x) => x.request_id === 'db-down-1');
  assert.equal(l.level, 'error');
  assert.equal(l.route, '/api/auth/signin');
  assert.equal(l.res.statusCode, 500);
  assert.equal(l.err.code, 'ECONNREFUSED');
  assert.equal(l.err.type, 'Error');
  assert.equal(l.err.sql, undefined);
  assert.equal(typeof l.err.stack, 'string');
  assert.equal(l.db_host, '127.0.0.1');
  assert.equal(l.msg, 'POST /api/auth/signin failed: ECONNREFUSED');
  assert.equal(lines.slice(before).filter((x) => x.includes('db-down-1')).length, 1, 'one line per failed request');
  const all = lines.join('\n');
  assert.ok(!all.includes('user-password-must-not-appear'), 'a user password reached the log');
  assert.ok(!all.includes('db-password-must-not-appear'), 'the DB password reached the log');
  assert.ok(!all.includes('student@example.com'), 'an e-mail reached the log');
});

// Body parsing fails before routing, so the route is "unmatched": the same value
// http_requests_total gets for this request.
test('400 (malformed JSON body): warn line, route "unmatched" like its metric', async () => {
  const res = await fetch(`${base}/api/auth/signin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Request-ID': 'bad-json-1' },
    body: '{"email":',
  });
  await res.text();
  assert.equal(res.status, 400);
  const l = await waitFor((x) => x.request_id === 'bad-json-1');
  assert.equal(l.level, 'warn');
  assert.equal(l.route, 'unmatched');
});

test('every line printed so far is valid JSON with a text level, service and version', () => {
  assert.ok(lines.length >= 5);
  for (const raw of lines) {
    const l = JSON.parse(raw); // throws on a non-JSON line
    assert.ok(['trace', 'debug', 'info', 'warn', 'error', 'fatal'].includes(l.level), raw);
    assert.equal(l.service, 'expense-backend', raw);
    assert.equal(l.version, 'test-ref', raw);
    assert.equal(typeof l.msg, 'string', raw);
  }
});

test('logger: password/token fields are [REDACTED]; SQL text never leaves an error', () => {
  const out = [];
  const sink = new Writable({
    write(chunk, enc, cb) {
      out.push(chunk.toString());
      cb();
    },
  });
  const { createLogger } = require('../src/logger');
  const log = createLogger(sink);

  log.info({ password: 'p1', user: { id: 7, password: 'p2', token: 't1' } }, 'redaction');
  const err = Object.assign(new Error('Duplicate entry'), {
    code: 'ER_DUP_ENTRY',
    sqlState: '23000',
    sql: "INSERT INTO users (email) VALUES ('someone@example.com')",
    sqlMessage: "Duplicate entry 'someone@example.com' for key 'users.email'",
  });
  log.error({ err }, 'query failed');

  const [a, b] = out.map((s) => JSON.parse(s));
  assert.equal(a.password, '[REDACTED]');
  assert.equal(a.user.password, '[REDACTED]');
  assert.equal(a.user.token, '[REDACTED]');
  assert.equal(a.user.id, 7);
  assert.equal(b.err.type, 'Error');
  assert.equal(b.err.code, 'ER_DUP_ENTRY');
  assert.equal(b.err.sqlState, '23000');
  assert.equal(b.err.sql, undefined);
  assert.equal(b.err.sqlMessage, undefined);
  assert.ok(!out.join('').includes('someone@example.com'));
});
