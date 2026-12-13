'use strict';

// X-Debug-Token check for every /api/debug/* route: the fault-injection API
// (ENABLE_DEBUG_API, routes/debug.js) and the drill endpoints
// (ENABLE_DEBUG_ENDPOINTS, routes/drills.js). One token, env DEBUG_TOKEN.
//
// The second layer behind nginx: nginx answers /api/debug/ with 404 in any
// letter case, and if a request reaches the backend anyway (from inside the
// cluster, or through a proxy that doesn't block it) it still needs the token.
// Missing or wrong token: 401 unauthenticated. The comparison takes the same
// time whatever the input (timingSafeEqual on equal-length buffers).

const crypto = require('node:crypto');
const config = require('../config');
const { unauthenticated } = require('./errors');

const MIN_TOKEN_LENGTH = 8; // config.js refuses to start with a shorter token while a debug switch is on

function requireDebugToken(req, res, next) {
  const expected = Buffer.from(config.debugToken);
  const given = Buffer.from(String(req.get('X-Debug-Token') ?? ''));
  if (expected.length < MIN_TOKEN_LENGTH || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return next(unauthenticated('Missing or wrong X-Debug-Token header'));
  }
  return next();
}

module.exports = { requireDebugToken, MIN_TOKEN_LENGTH };
