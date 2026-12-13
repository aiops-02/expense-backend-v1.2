'use strict';

// GET /api/expenses/export without a database: the pool hands out a fake
// connection whose query() returns generated rows, so the route, its cap, the
// JSON and CSV formats, auth and the route label are tested on their own.
// Run with: npm test

Object.assign(process.env, {
  DB_HOST: '127.0.0.1',
  DB_NAME: 'expense_test',
  DB_USER: 'test',
  DB_PASSWORD: 'test',
  JWT_SECRET: 'test-secret-that-is-at-least-32-characters',
});

const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const { buildApp } = require('../src/app');
const { pool } = require('../src/db');
const { register } = require('../src/metrics/registry');
const { EXPORT_MAX_ROWS, csvCell } = require('../src/routes/expenses');

const USER_ID = 42;
const COOKIE = `expense_token=${jwt.sign({ sub: String(USER_ID) }, process.env.JWT_SECRET, { expiresIn: 600 })}`;

let rowsInDb = 3;
let lastQuery = null;
const realGetConnection = pool.getConnection.bind(pool);

function makeRow(n) {
  return {
    id: n,
    amount: 10.5,
    description: n === 1 ? '=HYPERLINK("x"), "quoted", line\nbreak' : `item ${n}`,
    expense_date: '2026-12-01',
    created_at: '2026-12-01 10:00:00',
    updated_at: '2026-12-01 10:00:00',
    category_id: 3,
    category_name: 'Food',
    category_icon: 'utensils',
    category_color: '#ff8800',
  };
}

let base;
let server;

test.before(async () => {
  pool.getConnection = async () => ({
    query: async (sql, params) => {
      lastQuery = { sql, params };
      const limit = params[params.length - 1];
      const n = Math.min(rowsInDb, limit);
      return [Array.from({ length: n }, (_, i) => makeRow(i + 1))];
    },
    release() {},
  });
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server.close();
  pool.getConnection = realGetConnection;
  await pool.end();
});

const get = (path, headers = { cookie: COOKIE }) => fetch(base + path, { headers });

async function requestsTotal(labels) {
  const metric = await register.getSingleMetric('http_requests_total').get();
  const hit = metric.values.find((v) => Object.entries(labels).every(([k, val]) => v.labels[k] === val));
  return hit ? hit.value : 0;
}

test('export: no session cookie is a 401, like every expense route', async () => {
  const res = await get('/api/expenses/export', {});
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error.code, 'unauthenticated');
});

test('export: JSON with every row of the caller, newest first, only the caller\'s rows', async () => {
  rowsInDb = 3;
  const res = await get('/api/expenses/export');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  assert.equal(res.headers.get('x-export-truncated'), 'false');
  const body = await res.json();
  assert.equal(body.count, 3);
  assert.equal(body.truncated, false);
  assert.equal(body.limit, EXPORT_MAX_ROWS);
  assert.equal(body.items.length, 3);
  assert.deepEqual(Object.keys(body.items[0]).sort(), ['amount', 'category', 'createdAt', 'description', 'expenseDate', 'id', 'updatedAt']);
  // The user id comes from the session, the cap + 1 is the last parameter.
  assert.deepEqual(lastQuery.params, [USER_ID, EXPORT_MAX_ROWS + 1]);
  assert.match(lastQuery.sql, /WHERE e\.user_id = \?\s+ORDER BY e\.expense_date DESC, e\.id DESC\s+LIMIT \?/);
});

test('export: capped at 50,000 rows; more is flagged as truncated', async () => {
  assert.equal(EXPORT_MAX_ROWS, 50000);
  rowsInDb = EXPORT_MAX_ROWS + 10;
  const json = await get('/api/expenses/export');
  assert.equal(json.status, 200);
  assert.equal(json.headers.get('x-export-truncated'), 'true');
  const body = await json.json();
  assert.equal(body.count, EXPORT_MAX_ROWS);
  assert.equal(body.items.length, EXPORT_MAX_ROWS);
  assert.equal(body.truncated, true);

  const csv = await get('/api/expenses/export?format=csv');
  assert.equal(csv.headers.get('x-export-truncated'), 'true');
  const text = await csv.text();
  // header + 50,000 rows (row 1 has a quoted line break: count records, not lines)
  assert.equal(text.match(/\r\n(?=\d+,2026-12-01,)/g).length, EXPORT_MAX_ROWS);
  // Exactly 50,000 rows is not truncated.
  rowsInDb = EXPORT_MAX_ROWS;
  const exact = await (await get('/api/expenses/export')).json();
  assert.equal(exact.truncated, false);
  assert.equal(exact.count, EXPORT_MAX_ROWS);
});

test('export: CSV with a header, RFC 4180 quoting and no spreadsheet formulas', async () => {
  rowsInDb = 2;
  const res = await get('/api/expenses/export?format=csv');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/csv; charset=utf-8/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="?expenses\.csv"?/);
  const text = await res.text();
  assert.ok(text.startsWith('id,expense_date,amount,category,description,created_at,updated_at\r\n'));
  assert.ok(text.includes(`1,2026-12-01,10.5,Food,"'=HYPERLINK(""x""), ""quoted"", line\nbreak",2026-12-01 10:00:00,2026-12-01 10:00:00\r\n`));
  assert.ok(text.endsWith('2,2026-12-01,10.5,Food,item 2,2026-12-01 10:00:00,2026-12-01 10:00:00\r\n'));
  assert.equal(csvCell('-5', { text: true }), "'-5");
  assert.equal(csvCell(-5), '-5'); // numbers are not text cells
  assert.equal(csvCell(null), '');
});

test('export: format other than json/csv is a 400', async () => {
  const res = await get('/api/expenses/export?format=xml');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'validation_error');
});

test('export: route label is the template /api/expenses/export, not /api/expenses/:id or the raw path', async () => {
  rowsInDb = 1;
  const before = await requestsTotal({ method: 'GET', route: '/api/expenses/export', status_code: '200' });
  await (await get('/api/expenses/export?format=csv')).text();
  const after = await requestsTotal({ method: 'GET', route: '/api/expenses/export', status_code: '200' });
  assert.equal(after - before, 1);
  assert.equal(await requestsTotal({ route: '/api/expenses/export?format=csv' }), 0);
});
