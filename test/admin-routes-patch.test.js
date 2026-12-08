const assert = require("node:assert/strict");
const { test } = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { createRequestHandler } = require("../lib/admin-routes");

function response() {
  return { writableEnded: false, destroyed: false };
}

function invoke(db, pathname, body) {
  const result = response();
  const handler = createRequestHandler({
    crypto: require("node:crypto"), db,
    prep: (sql) => db.prepare(sql),
    log: () => {}, dbg: () => {}, maskKey: () => "masked...",
    json: (res, status, value) => { res.status = status; res.body = value; res.writableEnded = true; },
    securityHeaders: () => {}, readBody: async () => Buffer.from(JSON.stringify(body)),
    MAX_BODY_BYTES: 1_000_000, SESSION_TTL_MS: 60_000, REMEMBER_ME_TTL_MS: 60_000,
    parseApiRoute: () => null, parseUploadRoute: () => null,
    dashboardSessionValid: () => true, csrfValid: () => true, localKeyIsValid: () => false,
    clientAddress: () => "test", rateLimited: () => false, reserveLoginAttempt: () => true,
    completeLoginAttempt: () => {}, cancelLoginAttempt: () => {},
    passwordDigest: async () => "", passwordValid: async () => true,
    createPasswordResetCode: async () => ({}), passwordResetCodeActive: () => false,
    storePasswordResetCode: () => {}, passwordResetCodeValid: async () => null, consumePasswordResetCode: () => false,
    recordLoginFailure: () => {}, clearLoginFailures: () => {},
    hasAdmin: () => true, createSession: () => ({}), destroySession: () => {}, destroyAllSessions: () => {},
    cookieValue: () => null, rememberMeRequested: () => false, createRememberToken: () => ({}),
    rememberUserIdForToken: () => null, destroyRememberToken: () => {}, destroyRememberTokensForUser: () => {},
    COOKIE_SESSION: "session", COOKIE_CSRF: "csrf", COOKIE_REMEMBER: "remember", hashValue: () => "",
    invalidateSecretMaskCache: () => {}, accessPage: () => "", sendDashboard: () => {}, serveDashboardAsset: () => {},
    handleGeminiPassthrough: () => {}, handleModelsList: () => {}, recordLog: () => {},
    usageStats: () => [], routingBalanceScore: () => null, pacificDayStart: () => 0,
    pacificMonthRange: () => [0, 0], pacificMonthString: () => "", laDayStartUtcOfDaysAgo: () => 0,
    pacificDateStart: () => 0, pacificDateEnd: () => 0,
  });
  return handler.handleRequest(
    { url: pathname, method: "PATCH", headers: {}, socket: {} },
    result,
  ).then(() => result);
}

test("client-key PATCH rejects an empty label without rotating the key", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE client_keys (
    id INTEGER PRIMARY KEY, label TEXT, key_hash TEXT, key_prefix TEXT, key_text TEXT, created_at INTEGER
  )`);
  db.prepare("INSERT INTO client_keys VALUES (1,'original','hash','prefix','secret',0)").run();
  const before = db.prepare("SELECT * FROM client_keys WHERE id=1").get();

  const result = await invoke(db, "/api/admin/client-keys/1", { key: "regen", label: "   " });

  assert.equal(result.status, 400);
  assert.deepEqual(db.prepare("SELECT * FROM client_keys WHERE id=1").get(), before);
  db.close();
});

test("client-key PATCH rejects non-string key triggers and label values without mutation", async () => {
  for (const invalid of [{ key: null }, { key: false }, { key: true }, { key: 0 }, { key: 1 }, { key: {} }, { key: [] }]) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE client_keys (id INTEGER PRIMARY KEY, label TEXT, key_hash TEXT, key_prefix TEXT, key_text TEXT, created_at INTEGER)");
    db.prepare("INSERT INTO client_keys VALUES (1,'original','hash','prefix','secret',0)").run();
    const before = db.prepare("SELECT * FROM client_keys WHERE id=1").get();
    const result = await invoke(db, "/api/admin/client-keys/1", { ...invalid, label: "renamed" });
    assert.equal(result.status, 400);
    assert.deepEqual(db.prepare("SELECT * FROM client_keys WHERE id=1").get(), before);
    db.close();
  }

  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE client_keys (id INTEGER PRIMARY KEY, label TEXT, key_hash TEXT, key_prefix TEXT, key_text TEXT, created_at INTEGER)");
  db.prepare("INSERT INTO client_keys VALUES (1,'original','hash','prefix','secret',0)").run();
  const before = db.prepare("SELECT * FROM client_keys WHERE id=1").get();
  const result = await invoke(db, "/api/admin/client-keys/1", { key: "regen", label: null });
  assert.equal(result.status, 400);
  assert.deepEqual(db.prepare("SELECT * FROM client_keys WHERE id=1").get(), before);
  db.close();
});

test("Gemini-key PATCH rejects an empty label without replacing the key", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE api_keys (id INTEGER PRIMARY KEY, label TEXT, api_key TEXT, created_at INTEGER)");
  db.prepare("INSERT INTO api_keys VALUES (1,'original','old-key',0)").run();
  const before = db.prepare("SELECT * FROM api_keys WHERE id=1").get();

  const result = await invoke(db, "/api/admin/keys/1", { key: "new-key", label: "   " });

  assert.equal(result.status, 400);
  assert.deepEqual(db.prepare("SELECT * FROM api_keys WHERE id=1").get(), before);
  db.close();
});

test("Gemini-key PATCH rejects non-string key and label values without mutation", async () => {
  for (const invalid of [{ key: null }, { key: false }, { key: true }, { key: 0 }, { key: 1 }, { key: {} }, { key: [] }, { label: null }, { label: 0 }, { label: {} }]) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE api_keys (id INTEGER PRIMARY KEY, label TEXT, api_key TEXT, created_at INTEGER)");
    db.prepare("INSERT INTO api_keys VALUES (1,'original','old-key',0)").run();
    const before = db.prepare("SELECT * FROM api_keys WHERE id=1").get();
    const result = await invoke(db, "/api/admin/keys/1", invalid);
    assert.equal(result.status, 400);
    assert.deepEqual(db.prepare("SELECT * FROM api_keys WHERE id=1").get(), before);
    db.close();
  }
});
