const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const http = require("node:http");
const net = require("node:net");
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const root = path.resolve(__dirname, "..");
let adminPort;
let apiPort;
let dbDir;
let child;
let adminCookie;
let csrfToken;
let recoveryCode;
let serviceLog = "";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function request(port, pathName, options = {}) {
  return new Promise((resolve, reject) => {
    const body = options.body || "";
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: pathName,
      method: options.method || "GET",
      headers: { ...(body ? { "content-length": Buffer.byteLength(body) } : {}), ...(options.headers || {}) },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function waitForLog(pattern, from = 0) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const match = pattern.exec(serviceLog.slice(from));
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("expected service log entry was not emitted");
}

async function waitForHealth(port) {
  let lastError;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const result = await request(port, "/health");
      if (result.status === 200) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw lastError || new Error("server did not become healthy");
}

before(async () => {
  [adminPort, apiPort] = await Promise.all([freePort(), freePort()]);
  dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-studio-proxy-test-"));
  child = spawn(process.execPath, ["server.js"], {
    cwd: root,
    env: { ...process.env, ADMIN_PORT: String(adminPort), API_PORT: String(apiPort), DB_PATH: path.join(dbDir, "test.db") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => { serviceLog += chunk.toString(); });
  child.stderr.on("data", (chunk) => { serviceLog += chunk.toString(); });
  await Promise.all([waitForHealth(adminPort), waitForHealth(apiPort)]);
});

after(async () => {
  if (child && !child.killed) child.kill("SIGTERM");
  await fs.rm(dbDir, { recursive: true, force: true });
});

test("keeps the admin and API port route families separate", async () => {
  const [adminApi, apiDashboard] = await Promise.all([
    request(adminPort, "/v1beta/models"),
    request(apiPort, "/"),
  ]);
  assert.equal(adminApi.status, 404);
  assert.match(adminApi.body, /Not found on this port/);
  assert.equal(apiDashboard.status, 404);
  assert.match(apiDashboard.body, /Not found on this port/);
});

test("requires authentication for dashboard assets and admin APIs", async () => {
  const [asset, state] = await Promise.all([
    request(adminPort, "/dashboard.js"),
    request(adminPort, "/api/admin/state"),
  ]);
  assert.equal(asset.status, 401);
  assert.equal(state.status, 401);
});

test("sets up an administrator and serves authenticated dashboard assets", async () => {
  const mismatch = await request(adminPort, "/api/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "testpass123", passwordConfirmation: "different-password" }),
  });
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.body, /confirmation/);

  const setup = await request(adminPort, "/api/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "testpass123", passwordConfirmation: "testpass123" }),
  });
  assert.equal(setup.status, 201);

  const signin = await request(adminPort, "/");
  assert.match(signin.body, /Forgot password/);

  const login = await request(adminPort, "/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "username=admin&password=testpass123",
  });
  assert.equal(login.status, 302);
  adminCookie = login.headers["set-cookie"].map((value) => value.split(";")[0]).join("; ");
  csrfToken = /ai_studio_proxy_csrf=([^;]+)/.exec(adminCookie)?.[1];
  assert.ok(csrfToken);

  const [dashboard, asset, state] = await Promise.all([
    request(adminPort, "/", { headers: { cookie: adminCookie } }),
    request(adminPort, "/dashboard.js", { headers: { cookie: adminCookie } }),
    request(adminPort, "/api/admin/state", { headers: { cookie: adminCookie } }),
  ]);
  assert.equal(dashboard.status, 200);
  assert.match(dashboard.body, /AI Studio Proxy/);
  assert.equal(asset.status, 200);
  assert.match(asset.body, /sortStats/);
  assert.match(asset.headers["content-type"], /javascript/);
  assert.match(asset.headers["cache-control"], /private/);
  assert.ok(asset.headers.etag);

  const revalidatedAsset = await request(adminPort, "/dashboard.js", {
    headers: { cookie: adminCookie, "if-none-match": asset.headers.etag },
  });
  assert.equal(revalidatedAsset.status, 304);
  assert.equal(revalidatedAsset.body, "");
  assert.equal(state.status, 200);
});


test("reads authenticated proxy request bodies before upstream selection", async () => {
  const createClient = await request(adminPort, "/api/admin/client-keys", {
    method: "POST",
    headers: { cookie: adminCookie, "x-csrf-token": csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ label: "Body reader test" }),
  });
  assert.equal(createClient.status, 201);
  const clientApiKey = JSON.parse(createClient.body).clientApiKey;

  const proxied = await request(apiPort, "/v1beta/models/gemini-test:generateContent", {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": clientApiKey },
    body: JSON.stringify({ contents: [{ parts: [{ text: "body reader regression test" }] }] }),
  });
  assert.equal(proxied.status, 503);
  assert.match(proxied.body, /No Gemini API keys/);
});

test("forwards explicit OPTIONS but reserves preflight for local CORS handling", async () => {
  const createClient = await request(adminPort, "/api/admin/client-keys", {
    method: "POST",
    headers: { cookie: adminCookie, "x-csrf-token": csrfToken, "content-type": "application/json" },
    body: JSON.stringify({ label: "OPTIONS test" }),
  });
  assert.equal(createClient.status, 201);
  const clientApiKey = JSON.parse(createClient.body).clientApiKey;
  const pathName = "/v1beta/models/gemini-test:generateContent";
  const clientHeaders = { "x-goog-api-key": clientApiKey };

  const explicit = await request(apiPort, pathName, { method: "OPTIONS", headers: clientHeaders });
  assert.equal(explicit.status, 503);
  assert.match(explicit.body, /No Gemini API keys/);

  const preflight = await request(apiPort, pathName, {
    method: "OPTIONS",
    headers: { ...clientHeaders, origin: "https://example.test", "access-control-request-method": "POST" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.body, "");
});

test("rejects non-object admin JSON bodies without a server error", async () => {
  for (const body of ["null", "[]", "\"text\"", "{"]) {
    const response = await request(adminPort, "/api/admin/client-keys", {
      method: "POST",
      headers: { cookie: adminCookie, "x-csrf-token": csrfToken, "content-type": "application/json" },
      body,
    });
    assert.equal(response.status, 400, `body ${body}`);
  }
});

test("records rejected model discovery without routing or usage", async () => {
  const rejected = await request(apiPort, "/v1/models", {
    headers: { authorization: "Bearer invalid-client-key" },
  });
  assert.equal(rejected.status, 401);
  assert.match(rejected.body, /Invalid proxy API key/);

  const logs = await request(adminPort, "/api/admin/logs?model=%5Bmetadata%5D&outcome=rejected", {
    headers: { cookie: adminCookie },
  });
  assert.equal(logs.status, 200);
  const entry = JSON.parse(logs.body).logs.find((row) =>
    row.status === 401 && row.error_code === "INVALID_CLIENT_KEY"
  );
  assert.ok(entry, "invalid OpenAI model discovery is retained as a metadata log");

  const usage = await request(adminPort, "/api/admin/usage?period=all&view=statistics", {
    headers: { cookie: adminCookie },
  });
  assert.equal(usage.status, 200);
  assert.equal(JSON.parse(usage.body).models.some((row) => row.model === "[metadata]"), false);
});

test("serves the complete authenticated dashboard panel set", async () => {
  const panels = ["overview", "gemini-keys", "client-keys", "request-logs", "statistics"];
  const responses = await Promise.all(panels.map((panel) =>
    request(adminPort, "/panels/" + panel + ".html", { headers: { cookie: adminCookie } })
  ));
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.match(response.headers["content-type"], /html/);
  }
  assert.match(responses[4].body, /Success rate/);
  assert.match(responses[4].body, /Latency average/);
  const controllers = await Promise.all(["request-logs", "statistics"].map((panel) =>
    request(adminPort, "/panels/" + panel + ".js", { headers: { cookie: adminCookie } })
  ));
  for (const controller of controllers) {
    assert.equal(controller.status, 200);
    assert.match(controller.headers["content-type"], /javascript/);
  }
  const missing = await request(adminPort, "/panels/unknown.html", { headers: { cookie: adminCookie } });
  assert.equal(missing.status, 404);
  const missingController = await request(adminPort, "/panels/overview.js", { headers: { cookie: adminCookie } });
  assert.equal(missingController.status, 404);
});

test("retains historical usage when a Gemini key is deleted", async () => {
  const authHeaders = { cookie: adminCookie, "x-csrf-token": csrfToken, "content-type": "application/json" };
  const addGemini = await request(adminPort, "/api/admin/keys", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ label: "History test", key: "AIza-history-test-key" }),
  });
  assert.equal(addGemini.status, 201);

  const addClient = await request(adminPort, "/api/admin/client-keys", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ label: "History client" }),
  });
  assert.equal(addClient.status, 201);

  const beforeDelete = await request(adminPort, "/api/admin/state", { headers: { cookie: adminCookie } });
  const state = JSON.parse(beforeDelete.body);
  const geminiId = state.keys.find((key) => key.label === "History test").id;
  const clientId = state.clientKeys.find((key) => key.label === "History client").id;

  const database = new DatabaseSync(path.join(dbDir, "test.db"));
  database.prepare("INSERT INTO usage (created_at,model,client_key_id,gemini_key_id,outcome,ok,status,error_code) VALUES (?,?,?,?,?,?,?,?)")
    .run(Date.now(), "history-model", clientId, geminiId, "success", 1, 200, null);
  database.close();

  const deleted = await request(adminPort, "/api/admin/keys/" + geminiId, {
    method: "DELETE",
    headers: authHeaders,
  });
  assert.equal(deleted.status, 200);

  const usage = await request(adminPort, "/api/admin/usage?period=all&view=gemini", { headers: { cookie: adminCookie } });
  const report = JSON.parse(usage.body);
  assert.equal(report.keys.find((key) => key.id === geminiId)?.total, 1);
  assert.match(report.keys.find((key) => key.id === geminiId)?.label || "", /^\(deleted #/);

  const fullUsage = await request(adminPort, "/api/admin/usage?period=all", { headers: { cookie: adminCookie } });
  const fullReport = JSON.parse(fullUsage.body);
  for (const field of ["clients", "keys", "models", "matrix_client", "matrix_gemini", "failures_model"]) {
    assert.ok(Array.isArray(fullReport[field]), "full usage response includes " + field);
  }
});

test("reports average Google response latency for the selected period", async () => {
  const database = new DatabaseSync(path.join(dbDir, "test.db"));
  const insert = database.prepare("INSERT INTO usage (created_at,model,outcome,ok,status,latency_ms) VALUES (?,?,?,?,?,?)");
  insert.run(Date.now(), "latency-test", "success", 1, 200, 120);
  insert.run(Date.now() - 45 * 24 * 60 * 60 * 1000, "latency-test", "success", 1, 200, 900);
  database.close();

  const recent = await request(adminPort, "/api/admin/usage?period=30d&view=statistics", { headers: { cookie: adminCookie } });
  assert.equal(recent.status, 200);
  assert.equal(JSON.parse(recent.body).models.find((row) => row.model === "latency-test")?.average_latency_ms, 120);

  const allTime = await request(adminPort, "/api/admin/usage?period=all&view=statistics", { headers: { cookie: adminCookie } });
  assert.equal(allTime.status, 200);
  assert.equal(JSON.parse(allTime.body).models.find((row) => row.model === "latency-test")?.average_latency_ms, 510);
});

test("requires confirmation and deletes usage and request logs independently", async () => {
  const authHeaders = { cookie: adminCookie, "x-csrf-token": csrfToken, "content-type": "application/json" };
  const database = new DatabaseSync(path.join(dbDir, "test.db"));
  database.prepare("INSERT INTO usage (created_at,model,outcome,ok,status) VALUES (?,?,?,?,?)")
    .run(Date.now(), "delete-test", "success", 1, 200);
  database.prepare("INSERT INTO request_logs (created_at,model,outcome) VALUES (?,?,?)")
    .run(Date.now(), "delete-test", "success");
  database.close();

  const missingUsageConfirmation = await request(adminPort, "/api/admin/usage", {
    method: "DELETE", headers: authHeaders, body: JSON.stringify({}),
  });
  assert.equal(missingUsageConfirmation.status, 400);

  const deletedUsage = await request(adminPort, "/api/admin/usage", {
    method: "DELETE", headers: authHeaders, body: JSON.stringify({ confirm: "DELETE USAGE" }),
  });
  assert.equal(deletedUsage.status, 200);
  assert.ok(JSON.parse(deletedUsage.body).deleted >= 1);

  const deletedLogs = await request(adminPort, "/api/admin/logs", {
    method: "DELETE", headers: authHeaders, body: JSON.stringify({ confirm: "DELETE LOGS" }),
  });
  assert.equal(deletedLogs.status, 200);
  assert.ok(JSON.parse(deletedLogs.body).deleted >= 1);

  const usage = await request(adminPort, "/api/admin/usage?period=all&view=statistics", { headers: { cookie: adminCookie } });
  assert.deepEqual(JSON.parse(usage.body).models, []);
  const logs = await request(adminPort, "/api/admin/logs", { headers: { cookie: adminCookie } });
  assert.equal(JSON.parse(logs.body).total, 0);
});

test("resets the administrator password with a locally logged code", async () => {
  const resetPage = await request(adminPort, "/reset-password");
  assert.equal(resetPage.status, 200);
  assert.match(resetPage.body, /Recovery Code/);

  const beforeCodeLog = serviceLog.length;
  const codeRequest = await request(adminPort, "/api/password-reset-code", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin" }),
  });
  assert.equal(codeRequest.status, 202);
  recoveryCode = (await waitForLog(/Password reset code for 'admin': ([A-Za-z0-9_-]+)/, beforeCodeLog))[1];
  assert.match(recoveryCode, /^[A-Za-z0-9_-]{32}$/);

  const repeatedRequest = await request(adminPort, "/api/password-reset-code", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin" }),
  });
  assert.equal(repeatedRequest.status, 202);

  const mismatch = await request(adminPort, "/api/reset-password", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", recoveryCode, password: "replacement123", passwordConfirmation: "different-password" }),
  });
  assert.equal(mismatch.status, 400);

  const rejected = await request(adminPort, "/api/reset-password", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", recoveryCode: "wrong-code", password: "replacement123", passwordConfirmation: "replacement123" }),
  });
  assert.equal(rejected.status, 401);

  const reset = await request(adminPort, "/api/reset-password", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", recoveryCode, password: "replacement123", passwordConfirmation: "replacement123" }),
  });
  assert.equal(reset.status, 200);

  const staleSession = await request(adminPort, "/api/admin/state", { headers: { cookie: adminCookie } });
  assert.equal(staleSession.status, 401);

  const oldLogin = await request(adminPort, "/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "username=admin&password=testpass123",
  });
  assert.equal(oldLogin.status, 401);

  const newLogin = await request(adminPort, "/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "username=admin&password=replacement123",
  });
  assert.equal(newLogin.status, 302);
});

test("supports opt-in persistent sign-in with a remember-me cookie", async () => {
  const plainLogin = await request(adminPort, "/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "username=admin&password=replacement123",
  });
  assert.equal(plainLogin.status, 302);
  assert.equal(
    plainLogin.headers["set-cookie"].some((value) => value.startsWith("ai_studio_proxy_remember=")),
    false
  );

  const login = await request(adminPort, "/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "username=admin&password=replacement123&rememberMe=1",
  });
  assert.equal(login.status, 302);
  const setCookies = login.headers["set-cookie"];
  const rememberCookie = setCookies.map((value) => value.split(";")[0])
    .find((pair) => pair.startsWith("ai_studio_proxy_remember="));
  assert.ok(rememberCookie);
  assert.match(rememberCookie, /^ai_studio_proxy_remember=[0-9a-f]{64}$/);
  const rememberHeader = setCookies.find((value) => value.startsWith("ai_studio_proxy_remember="));
  assert.match(rememberHeader, /HttpOnly/);
  assert.match(rememberHeader, /SameSite=Strict/);
  assert.match(rememberHeader, /Max-Age=2592000/);

  const signinPage = await request(adminPort, "/");
  assert.match(signinPage.body, /Remember me on this device/);

  // Same browser, later visit, short session gone: the persistent cookie restores access.
  const revived = await request(adminPort, "/", { headers: { cookie: rememberCookie } });
  assert.equal(revived.status, 200);
  assert.match(revived.body, /Sign Out/);
  assert.doesNotMatch(revived.body, /Forgot password/);
  const revivedCookies = revived.headers["set-cookie"].map((value) => value.split(";")[0]).join("; ");
  assert.match(revivedCookies, /ai_studio_proxy_dashboard=/);
  const revivedCsrf = /ai_studio_proxy_csrf=([^;]+)/.exec(revivedCookies)?.[1];
  assert.ok(revivedCsrf);

  const state = await request(adminPort, "/api/admin/state", { headers: { cookie: rememberCookie } });
  assert.equal(state.status, 200);

  const logout = await request(adminPort, "/logout", {
    method: "POST",
    headers: { cookie: `${revivedCookies}; ${rememberCookie}`, "x-csrf-token": revivedCsrf },
  });
  assert.equal(logout.status, 303);
  assert.match(
    logout.headers["set-cookie"].join("; "),
    /ai_studio_proxy_remember=; HttpOnly; Path=\/; SameSite=Strict; Max-Age=0/
  );

  const staleState = await request(adminPort, "/api/admin/state", { headers: { cookie: rememberCookie } });
  assert.equal(staleState.status, 401);
  const staleDashboard = await request(adminPort, "/", { headers: { cookie: rememberCookie } });
  assert.equal(staleDashboard.status, 200);
  assert.match(staleDashboard.body, /Forgot password/);
});

test("remember-me restore replaces expired session and CSRF cookies for immediate mutations", async () => {
  const login = await request(adminPort, "/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "username=admin&password=replacement123&rememberMe=1",
  });
  assert.equal(login.status, 302);
  const rememberCookie = login.headers["set-cookie"].map((value) => value.split(";")[0])
    .find((pair) => pair.startsWith("ai_studio_proxy_remember="));
  assert.ok(rememberCookie);

  const restored = await request(adminPort, "/", {
    headers: { cookie: `ai_studio_proxy_dashboard=old; ai_studio_proxy_csrf=old; ${rememberCookie}` },
  });
  assert.equal(restored.status, 200);
  const freshPairs = restored.headers["set-cookie"].map((value) => value.split(";")[0]);
  const freshCsrf = freshPairs.find((pair) => pair.startsWith("ai_studio_proxy_csrf="))
    ?.slice("ai_studio_proxy_csrf=".length);
  assert.ok(freshCsrf);
  assert.notEqual(freshCsrf, "old");
  const cookie = [...freshPairs, rememberCookie].join("; ");

  const mutation = await request(adminPort, "/api/admin/cooldowns/clear", {
    method: "POST",
    headers: { cookie, "x-csrf-token": freshCsrf, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(mutation.status, 200);
});

test("filters key usage by a specific from-date period", async () => {
  const login = await request(adminPort, "/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "username=admin&password=replacement123",
  });
  assert.equal(login.status, 302);
  const cookie = login.headers["set-cookie"].map((value) => value.split(";")[0]).join("; ");
  const authHeaders = { cookie };

  for (const panel of ["gemini-keys", "client-keys"]) {
    const html = await request(adminPort, "/panels/" + panel + ".html", { headers: authHeaders });
    assert.equal(html.status, 200);
    assert.match(html.body, /Specific period/);
    assert.match(html.body, /type="date"/);
    assert.doesNotMatch(html.body, /Specific month/);
  }

  const database = new DatabaseSync(path.join(dbDir, "test.db"));
  database.prepare("INSERT INTO usage (created_at,model,outcome,ok,status) VALUES (?,?,?,?,?)")
    .run(Date.UTC(2026, 0, 15), "period-filter-test", "success", 1, 200);
  database.close();

  const excluded = await request(adminPort, "/api/admin/usage?period=all&from=2026-01-16&view=statistics", {
    headers: authHeaders,
  });
  assert.equal(excluded.status, 200);
  const excludedReport = JSON.parse(excluded.body);
  assert.equal(excludedReport.period, "since 2026-01-16 (Pacific)");
  assert.equal(excludedReport.models.some((row) => row.model === "period-filter-test"), false);

  const included = await request(adminPort, "/api/admin/usage?period=all&from=2026-01-14&view=statistics", {
    headers: authHeaders,
  });
  assert.equal(included.status, 200);
  const includedReport = JSON.parse(included.body);
  assert.equal(includedReport.period, "since 2026-01-14 (Pacific)");
  assert.equal(includedReport.models.find((row) => row.model === "period-filter-test")?.total, 1);

  const impossible = await request(adminPort, "/api/admin/usage?period=all&from=2026-02-30&view=statistics", {
    headers: authHeaders,
  });
  assert.equal(impossible.status, 200);
  assert.equal(JSON.parse(impossible.body).period, "all time");

  const malformed = await request(adminPort, "/api/admin/usage?period=30d&from=not-a-date&view=statistics", {
    headers: authHeaders,
  });
  assert.equal(malformed.status, 200);
  assert.equal(JSON.parse(malformed.body).period, "last 30 days");
});

test("filters key usage by a from/to date range", async () => {
  const login = await request(adminPort, "/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "username=admin&password=replacement123",
  });
  assert.equal(login.status, 302);
  const authHeaders = { cookie: login.headers["set-cookie"].map((value) => value.split(";")[0]).join("; ") };

  for (const panel of ["gemini-keys", "client-keys"]) {
    const html = await request(adminPort, "/panels/" + panel + ".html", { headers: authHeaders });
    assert.equal(html.status, 200);
    assert.match(html.body, /Specific period/);
    assert.match(html.body, /id="\w+From"/);
    assert.match(html.body, /id="\w+To"/);
  }

  const ranged = await request(adminPort, "/api/admin/usage?period=all&from=2026-01-14&to=2026-01-16&view=statistics", {
    headers: authHeaders,
  });
  assert.equal(ranged.status, 200);
  const rangedReport = JSON.parse(ranged.body);
  assert.equal(rangedReport.period, "2026-01-14 to 2026-01-16 (Pacific)");
  assert.equal(rangedReport.models.find((row) => row.model === "period-filter-test")?.total, 1);

  const sameDay = await request(adminPort, "/api/admin/usage?period=all&from=2026-01-14&to=2026-01-14&view=statistics", {
    headers: authHeaders,
  });
  assert.equal(sameDay.status, 200);
  assert.equal(JSON.parse(sameDay.body).models.find((row) => row.model === "period-filter-test")?.total, 1);

  const toOnly = await request(adminPort, "/api/admin/usage?period=all&to=2026-01-14&view=statistics", {
    headers: authHeaders,
  });
  assert.equal(toOnly.status, 200);
  const toOnlyReport = JSON.parse(toOnly.body);
  assert.equal(toOnlyReport.period, "through 2026-01-14 (Pacific)");
  assert.equal(toOnlyReport.models.find((row) => row.model === "period-filter-test")?.total, 1);

  const beforeRow = await request(adminPort, "/api/admin/usage?period=all&to=2026-01-13&view=statistics", {
    headers: authHeaders,
  });
  assert.equal(beforeRow.status, 200);
  assert.equal(JSON.parse(beforeRow.body).models.some((row) => row.model === "period-filter-test"), false);

  const badTo = await request(adminPort, "/api/admin/usage?period=all&from=2026-01-14&to=2026-02-30&view=statistics", {
    headers: authHeaders,
  });
  assert.equal(badTo.status, 200);
  const badToReport = JSON.parse(badTo.body);
  assert.equal(badToReport.period, "since 2026-01-14 (Pacific)");
  assert.equal(badToReport.models.find((row) => row.model === "period-filter-test")?.total, 1);
});

test("filters statistics by a specific from/to period", async () => {
  const login = await request(adminPort, "/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "username=admin&password=replacement123",
  });
  assert.equal(login.status, 302);
  const authHeaders = { cookie: login.headers["set-cookie"].map((value) => value.split(";")[0]).join("; ") };

  const html = await request(adminPort, "/panels/statistics.html", { headers: authHeaders });
  assert.equal(html.status, 200);
  assert.match(html.body, /Specific period/);
  assert.match(html.body, /id="statsFrom"/);
  assert.match(html.body, /id="statsTo"/);
  assert.doesNotMatch(html.body, /Specific month/);
  assert.match(html.body, /Success rate/);
  assert.match(html.body, /Latency average/);

  const ranged = await request(adminPort, "/api/admin/usage?period=all&from=2026-01-14&to=2026-01-16&view=statistics", {
    headers: authHeaders,
  });
  assert.equal(ranged.status, 200);
  const report = JSON.parse(ranged.body);
  assert.equal(report.period, "2026-01-14 to 2026-01-16 (Pacific)");
  assert.equal(report.models.find((row) => row.model === "period-filter-test")?.total, 1);
});
