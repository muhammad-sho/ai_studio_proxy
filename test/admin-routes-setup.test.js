const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { test } = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { createRequestHandler } = require("../lib/admin-routes");

async function invokeSetup(body, { setupToken = "setup-secret", headers = {}, rateLimiting = null, rawBody } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE admin_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  let hasAdmin = false;
  const handler = createRequestHandler({
    crypto, db, prep: (sql) => db.prepare(sql), log: () => {}, dbg: () => {}, maskKey: () => "masked...",
    json: (res, status, value) => { res.status = status; res.body = value; res.writableEnded = true; },
    securityHeaders: () => {}, readBody: async () => Buffer.from(rawBody === undefined ? JSON.stringify(body) : rawBody),
    MAX_BODY_BYTES: 1_000_000, SESSION_TTL_MS: 60_000, REMEMBER_ME_TTL_MS: 60_000, SETUP_TOKEN: setupToken,
    parseApiRoute: () => null, parseUploadRoute: () => null,
    dashboardSessionValid: () => false, csrfValid: () => false, localKeyIsValid: () => false,
    clientAddress: () => "test", rateLimited: () => false,
    reserveLoginAttempt: rateLimiting?.reserve || (() => true),
    completeLoginAttempt: rateLimiting?.complete || (() => {}),
    cancelLoginAttempt: rateLimiting?.cancel || (() => {}),
    recordLoginFailure: () => {}, clearLoginFailures: () => {},
    passwordDigest: async () => "password-hash", passwordValid: async () => true,
    createPasswordResetCode: async () => ({}), passwordResetCodeActive: () => false, storePasswordResetCode: () => {},
    passwordResetCodeValid: async () => null, consumePasswordResetCode: () => false,
    hasAdmin: () => hasAdmin, createSession: () => ({}), destroySession: () => {}, destroyAllSessions: () => {},
    cookieValue: () => null, rememberMeRequested: () => false, createRememberToken: () => ({}),
    rememberUserIdForToken: () => null, destroyRememberToken: () => {}, destroyRememberTokensForUser: () => {},
    COOKIE_SESSION: "session", COOKIE_CSRF: "csrf", COOKIE_REMEMBER: "remember", hashValue: () => "",
    invalidateSecretMaskCache: () => {}, accessPage: () => "", sendDashboard: () => {}, serveDashboardAsset: () => {},
    handleGeminiPassthrough: () => {}, handleModelsList: () => {}, recordLog: () => {},
    usageStats: () => [], routingBalanceScore: () => null, pacificDayStart: () => 0,
    pacificMonthRange: () => [0, 0], pacificMonthString: () => "", laDayStartUtcOfDaysAgo: () => 0,
    pacificDateStart: () => 0, pacificDateEnd: () => 0,
  });
  const response = { writableEnded: false, destroyed: false };
  await handler.handleRequest(
    { url: "/api/setup", method: "POST", headers, socket: {} },
    response,
  );
  hasAdmin = Boolean(db.prepare("SELECT id FROM admin_users LIMIT 1").get());
  db.close();
  return response;
}

const account = { username: "admin", password: "testpass123", passwordConfirmation: "testpass123" };

test("optional SETUP_TOKEN protects first administrator creation", async () => {
  const rejected = await invokeSetup(account);
  assert.equal(rejected.status, 403);

  const acceptedBody = await invokeSetup({ ...account, setupToken: "setup-secret" });
  assert.equal(acceptedBody.status, 201);

  const acceptedHeader = await invokeSetup(account, { headers: { "x-setup-token": "setup-secret" } });
  assert.equal(acceptedHeader.status, 201);
});

test("first administrator setup remains open when SETUP_TOKEN is not configured", async () => {
  const response = await invokeSetup(account, { setupToken: "" });
  assert.equal(response.status, 201);
});

test("invalid setup tokens reserve, count, and release rate-limit attempts; rejection and success stay balanced", async () => {
  const calls = { reserved: 0, completed: [], cancelled: 0 };
  const rateLimiting = {
    reserve: () => { calls.reserved += 1; return true; },
    complete: (_address, success) => calls.completed.push(success),
    cancel: () => { calls.cancelled += 1; },
  };

  const rejected = await invokeSetup(account, { rateLimiting });
  assert.equal(rejected.status, 403);
  assert.deepEqual(calls, { reserved: 1, completed: [false], cancelled: 0 });

  const accepted = await invokeSetup({ ...account, setupToken: "setup-secret" }, { rateLimiting });
  assert.equal(accepted.status, 201);
  assert.deepEqual(calls.completed, [false, true]);

  const malformed = await invokeSetup(account, { rateLimiting, rawBody: "{" });
  assert.equal(malformed.status, 400);
  assert.deepEqual(calls.cancelled, 1);
});
