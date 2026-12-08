const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { test, mock } = require("node:test");
const { createAuth } = require("../lib/auth");
const { isOpenAiCompatibilityRoute } = require("../lib/routing");

function authFor(clientKey) {
  const keyHash = crypto.createHash("sha256").update(clientKey).digest("hex");
  return createAuth({
    prep: () => ({ get: (hash) => hash === keyHash ? { id: 7, label: "OpenAI client" } : null }),
    crypto,
    trustProxy: false,
    sessionTtlMs: 1_000,
    cookieSession: "session",
    cookieCsrf: "csrf",
    log: () => {},
    isOpenAiCompatibilityRoute,
  });
}

test("keeps per-address rate limiting isolated and prunes expired entries for every address", () => {
  const auth = authFor("proxy-client-key");
  for (let i = 0; i < 1000; i += 1) auth.recordLoginFailure(`attacker-${i}`);
  assert.equal(auth.rateLimited("owner"), false);

  mock.timers.enable({ now: Date.now() });
  try {
    mock.timers.tick(16 * 60 * 1000);
    assert.equal(auth.rateLimited("owner"), false);
    assert.equal(auth.rateLimited("attacker-0"), false);
  } finally { mock.timers.reset(); }
});

test("reserves concurrent login slots per address without rejecting unrelated addresses", () => {
  const auth = authFor("proxy-client-key");
  for (let i = 0; i < 10; i += 1) assert.equal(auth.reserveLoginAttempt("shared"), true);
  assert.equal(auth.reserveLoginAttempt("shared"), false);
  assert.equal(auth.reserveLoginAttempt("owner"), true);
  for (let i = 0; i < 10; i += 1) auth.cancelLoginAttempt("shared");
  auth.cancelLoginAttempt("owner");
  assert.equal(auth.reserveLoginAttempt("shared"), true);
});

test("accepts a proxy client key from OpenAI Bearer authentication only on OpenAI routes", () => {
  const auth = authFor("proxy-client-key");

  for (const url of ["/v1beta/openai/chat/completions", "/v1/chat/completions", "/v1/models"]) {
    assert.deepEqual(
      auth.resolveClientKey({ url, headers: { authorization: "Bearer proxy-client-key" } }),
      { id: 7, label: "OpenAI client" }
    );
  }
  assert.equal(
    auth.resolveClientKey({ url: "/v1beta/models/gemini-3.7-flash:generateContent", headers: { authorization: "Bearer proxy-client-key" } }),
    null
  );
});
