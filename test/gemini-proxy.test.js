const assert = require("node:assert/strict");
const { once } = require("node:events");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { createGeminiProxy } = require("../lib/gemini-proxy");
const { isOpenAiCompatibilityRoute } = require("../lib/routing");

function fakeHttps(status, headers, body, observed = {}) {
  return {
    request(options, callback) {
      observed.options = options;
      const request = new EventEmitter();
      request.end = () => {
        const response = new EventEmitter();
        response.statusCode = status;
        response.headers = headers;
        setImmediate(() => {
          callback(response);
          setImmediate(() => {
            if (body.length) response.emit("data", Buffer.from(body));
            response.emit("end");
          });
        });
      };
      request.destroy = (error) => setImmediate(() => request.emit("error", error));
      return request;
    },
  };
}

function proxyFor(status, headers, body, observed = {}, options = {}) {
  return createGeminiProxy({
    https: fakeHttps(status, headers, body, observed),
    zlib,
    crypto: {},
    db: {},
    prep: () => ({ all: () => [], get: () => null, run: () => ({}) }),
    log: () => {},
    dbg: () => {},
    maskKey: () => "masked...",
    json: options.json || (() => {}),
    requestPath: () => "/v1beta/models/test:generateContent",
    statsModelName: () => "test",
    REQUEST_TIMEOUT_MS: 1_000,
    MAX_RESPONSE_BYTES: 1_024,
    TRANSIENT_COOLDOWN_SECONDS: 60,
    poolKeys: options.poolKeys || (() => []),
    pacificDayStart: () => 0,
    resolveClientKey: () => null,
    clientAddress: () => "127.0.0.1",
    maskSecrets: (value) => value,
    clipBody: (value) => String(value),
    upstreamErrorPayload: () => null,
    errorCodeFromPayload: () => null,
    recordLog: () => {},
    recordUsageRow: () => {},
    setCooldown: () => {},
    setCooldownUntil: () => {},
    nextPacificReset: () => 0,
    isOpenAiCompatibilityRoute: options.isOpenAiCompatibilityRoute || isOpenAiCompatibilityRoute,
  });
}

test("relays successful Gemini responses immediately when streaming is requested", async () => {
  const observed = {};
  const proxy = proxyFor(200, { "content-type": "application/json", "content-length": "11" }, '{"ok":true}', observed);
  const result = await proxy.forwardToGemini(
    { url: "/v1beta/models/test:generateContent", method: "POST", headers: { "x-goog-api-key": "client-key", host: "proxy" } },
    Buffer.from("{}"),
    "gemini-key",
    { stream: true }
  );

  assert.equal(result.stream, true);
  assert.equal(result.status, 200);
  assert.equal(observed.options.headers["x-goog-api-key"], "gemini-key");
  assert.equal(observed.options.headers.authorization, undefined);
  assert.equal(observed.options.headers["content-length"], 2);

  const chunks = [];
  result.response.on("data", (chunk) => chunks.push(chunk));
  await once(result.response, "end");
  assert.equal(Buffer.concat(chunks).toString(), '{"ok":true}');
});

test("keeps unknown-size non-SSE responses on the bounded-buffer path", async () => {
  const proxy = proxyFor(200, { "content-type": "application/json" }, '{"ok":true}');
  const result = await proxy.forwardToGemini(
    { url: "/v1beta/models/test:generateContent", method: "POST", headers: {} },
    Buffer.from("{}"),
    "gemini-key",
    { stream: true }
  );

  assert.equal(result.stream, undefined);
  assert.equal(result.body.toString(), '{"ok":true}');
});

test("keeps Gemini error responses buffered for existing error classification", async () => {
  const proxy = proxyFor(429, { "content-type": "application/json" }, '{"error":{"status":"RESOURCE_EXHAUSTED"}}');
  const result = await proxy.forwardToGemini(
    { url: "/v1beta/models/test:generateContent", method: "POST", headers: {} },
    Buffer.from("{}"),
    "gemini-key",
    { stream: true }
  );

  assert.equal(result.stream, undefined);
  assert.equal(result.status, 429);
  assert.equal(result.body.toString(), '{"error":{"status":"RESOURCE_EXHAUSTED"}}');
});

test("inspects gzipped error bodies without altering the relayed bytes", async () => {
  const payload = JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", details: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }] } });
  const compressed = zlib.gzipSync(payload);
  const proxy = proxyFor(429, { "content-type": "application/json", "content-encoding": "gzip" }, compressed);
  const result = await proxy.forwardToGemini(
    { url: "/v1beta/models/test:generateContent", method: "POST", headers: { "accept-encoding": "gzip" } },
    Buffer.from("{}"),
    "gemini-key",
    { stream: true },
  );

  assert.equal(result.stream, undefined);
  assert.deepEqual(result.body, compressed);
  assert.equal(result.inspectionBody.toString(), payload);
});

test("inspects deflate and brotli error bodies without altering the relayed bytes", async () => {
  const payload = JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded" } });
  for (const [encoding, compress] of [["deflate", zlib.deflateSync], ["br", zlib.brotliCompressSync]]) {
    const compressed = compress(payload);
    const proxy = proxyFor(429, { "content-type": "application/json", "content-encoding": encoding }, compressed);
    const result = await proxy.forwardToGemini(
      { url: "/v1beta/models/test:generateContent", method: "POST", headers: { "accept-encoding": encoding } },
      Buffer.from("{}"),
      "gemini-key",
      { stream: true },
    );

    assert.equal(result.stream, undefined);
    assert.deepEqual(result.body, compressed);
    assert.equal(result.inspectionBody.toString(), payload);
  }
});


test("uses Bearer authentication for OpenAI-compatible upstream routes", async () => {
  const observed = {};
  const proxy = proxyFor(200, { "content-type": "application/json", "content-length": "11" }, '{"ok":true}', observed);
  const result = await proxy.forwardToGemini(
    { url: "/v1beta/openai/chat/completions", method: "POST", headers: { authorization: "Bearer proxy-client-key", host: "proxy" } },
    Buffer.from("{}"),
    "gemini-key",
    { stream: true }
  );

  assert.equal(result.stream, true);
  assert.equal(observed.options.headers.authorization, "Bearer gemini-key");
  assert.equal(observed.options.headers["x-goog-api-key"], undefined);
});


test("forwards model discovery directly without a response cache", async () => {
  const observed = {};
  const proxy = proxyFor(
    200,
    { "content-type": "application/json" },
    '{"models":[{"name":"models/gemini-live"}]}',
    observed,
    { poolKeys: () => [{ id: 7, api_key: "gemini-key" }] },
  );
  const response = {
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    on() {},
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
    end(body) { this.body = body; this.writableEnded = true; },
  };

  await proxy.handleModelsList(
    { url: "/v1beta/models?pageSize=1000", method: "GET", headers: {} },
    response,
  );

  assert.equal(observed.options.path, "/v1beta/models?pageSize=1000");
  assert.equal(observed.options.headers["x-goog-api-key"], "gemini-key");
  assert.equal(response.status, 200);
  assert.equal(response.body.toString(), '{"models":[{"name":"models/gemini-live"}]}');
});

test("rewrites upload URLs to the public request origin", async () => {
  const cases = [
    [{ host: "proxy.local:9008" }, "http://proxy.local:9008/upload/v1beta/files?upload_id=abc"],
    [{ host: "proxy.local", "x-forwarded-proto": "https" }, "https://proxy.local/upload/v1beta/files?upload_id=abc"],
    [{ host: "[::1]:9008" }, "http://[::1]:9008/upload/v1beta/files?upload_id=abc"],
    [{ host: "internal:9008", "x-forwarded-host": "public.example:8443", "x-forwarded-proto": "https" }, "https://public.example:8443/upload/v1beta/files?upload_id=abc"],
    [{ host: "proxy.local" }, "https://proxy.local/upload/v1beta/files?upload_id=abc", { encrypted: true }],
  ];
  for (const [requestHeaders, expected, socket] of cases) {
    const proxy = proxyFor(
      200,
      { "content-type": "application/json", "x-goog-upload-url": "https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=abc" },
      "{}",
      {},
      { poolKeys: () => [{ id: 7, api_key: "gemini-key" }] },
    );
    const response = {
      writableEnded: false,
      destroyed: false,
      headersSent: false,
      on() {},
      writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
      end(body) { this.body = body; this.writableEnded = true; },
    };
    await proxy.handleModelsList({ url: "/v1beta/models", method: "GET", headers: requestHeaders, ...(socket ? { socket } : {}) }, response);
    assert.equal(response.headers["x-goog-upload-url"], expected);
  }
});


test("maps standard OpenAI chat paths to Gemini's compatibility upstream", async () => {
  const observed = {};
  const proxy = proxyFor(200, { "content-type": "application/json", "content-length": "11" }, '{"ok":true}', observed);
  const result = await proxy.forwardToGemini(
    { url: "/v1/chat/completions", method: "POST", headers: { authorization: "Bearer proxy-client-key" } },
    Buffer.from("{}"),
    "gemini-key",
    { stream: true },
  );

  assert.equal(result.stream, true);
  assert.equal(observed.options.path, "/v1beta/openai/chat/completions");
  assert.equal(observed.options.headers.authorization, "Bearer gemini-key");
  assert.equal(observed.options.headers["x-goog-api-key"], undefined);
});

function passthroughHarness(upstream, options = {}) {
  const inserts = [];
  const logs = [];
  const usageRows = [];
  const cooldowns = [];
  const prep = (sql) => {
    if (sql.includes("FROM api_keys")) {
      return { all: () => [{ id: 7, label: "Gemini test", api_key: "gemini-key" }], get: () => null, run: () => ({}) };
    }
    if (sql.includes("FROM usage") || sql.includes("FROM model_key_state")) {
      return { all: () => [], get: () => null, run: () => ({}) };
    }
    if (sql.startsWith("INSERT INTO usage")) {
      return { run: (...args) => inserts.push({ table: "usage", args }) };
    }
    if (sql.startsWith("INSERT INTO model_key_state")) {
      return { run: (...args) => inserts.push({ table: "model_key_state", args }) };
    }
    if (sql.startsWith("INSERT INTO request_logs")) {
      return { run: (...args) => inserts.push({ table: "request_logs", args }) };
    }
    return { all: () => [], get: () => null, run: () => ({}) };
  };
  const response = new EventEmitter();
  response.writableEnded = false;
  response.destroyed = false;
  response.writeHead = function writeHead(status, headers) { this.status = status; this.headers = headers; };
  response.write = function write(chunk) { (this.chunks ||= []).push(chunk); return true; };
  response.end = function end(body) { if (body !== undefined) this.body = body; this.writableEnded = true; };
  response.destroy = function destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("close");
  };
  const proxy = createGeminiProxy({
    https: upstream,
    zlib,
    crypto,
    db: { exec() {} },
    prep,
    log: () => {},
    dbg: () => {},
    maskKey: () => "masked...",
    json: (res, status, value) => { res.status = status; res.body = JSON.stringify(value); res.writableEnded = true; },
    readBody: async () => Buffer.from("{}"),
    requestPath: () => "/v1beta/models/gemini-test:generateContent",
    statsModelName: () => "gemini-test",
    REQUEST_TIMEOUT_MS: 1_000,
    MAX_RESPONSE_BYTES: 4_096,
    TRANSIENT_COOLDOWN_SECONDS: 60,
    LOG_BODY_MAX_BYTES: 512,
    poolKeys: () => [],
    pacificDayStart: () => 0,
    resolveClientKey: () => ({ id: 3 }),
    clientAddress: () => "127.0.0.1",
    maskSecrets: (value) => value,
    clipBody: (value) => Buffer.isBuffer(value) ? value.toString() : String(value),
    upstreamErrorPayload: (body) => {
      try { return JSON.parse(body.toString()).error || {}; } catch { return null; }
    },
    errorCodeFromPayload: (error) => error ? String(error.status || error.code || error.message || "") : null,
    recordLog: (entry) => logs.push(entry),
    recordUsageRow: (...args) => usageRows.push(args),
    setCooldown: (...args) => cooldowns.push(args),
    setCooldownUntil: () => {},
    nextPacificReset: () => 123456789,
    isOpenAiCompatibilityRoute,
    classifyRoute: options.classifyRoute || (() => ({ kind: "inference", model: "gemini-test", statsModel: "gemini-test", logModel: "gemini-test", trackUsage: true })),
  });
  return { proxy, response, inserts, logs, usageRows, cooldowns };
}

function fakeStreamHttps(status, headers, emit) {
  return {
    request(options, callback) {
      const request = new EventEmitter();
      request.end = () => {
        const response = new EventEmitter();
        response.statusCode = status;
        response.headers = headers;
        response.destroy = () => { response.destroyed = true; };
        response.pipe = function pipe(destination) {
          response.on("data", (chunk) => destination.write(chunk));
          response.on("end", () => destination.end());
        };
        setImmediate(() => {
          callback(response);
          setImmediate(() => emit(response));
        });
      };
      request.destroy = (error) => setImmediate(() => request.emit("error", error));
      return request;
    },
  };
}

function fakeErrorHttps(message) {
  return {
    request() {
      const request = new EventEmitter();
      request.end = () => setImmediate(() => request.emit("error", new Error(message)));
      request.destroy = () => {};
      return request;
    },
  };
}

test("classifies a gzipped daily-quota error until Pacific midnight", async () => {
  const payload = JSON.stringify({
    error: {
      code: 429,
      status: "RESOURCE_EXHAUSTED",
      message: "Quota exceeded",
      details: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }],
    },
  });
  const compressed = zlib.gzipSync(payload);
  const { proxy, response, inserts } = passthroughHarness(fakeHttps(429, {
    "content-type": "application/json",
    "content-encoding": "gzip",
  }, compressed));
  await proxy.handleGeminiPassthrough(
    { url: "/v1beta/models/gemini-test:generateContent", method: "POST", headers: { "accept-encoding": "gzip" } },
    response,
    "gemini-test",
    "generateContent",
  );

  assert.equal(response.status, 429);
  assert.deepEqual(response.body, compressed);
  const cooldown = inserts.find((entry) => entry.table === "model_key_state");
  assert.deepEqual(cooldown.args, ["gemini-test", 7, 123456789, "daily_quota"]);
  const usage = inserts.find((entry) => entry.table === "usage");
  assert.equal(usage.args[7], "RESOURCE_EXHAUSTED");
  const log = inserts.find((entry) => entry.table === "request_logs");
  assert.equal(log.args[6], "failed");
  assert.equal(log.args[7], "RESOURCE_EXHAUSTED");
});

test("records an upstream stream error as failed instead of success", async () => {
  const upstream = fakeStreamHttps(200, { "content-type": "text/event-stream" }, (response) => {
    response.emit("data", Buffer.from("data: partial\n\n"));
    response.emit("error", new Error("stream failed"));
  });
  const { proxy, response, logs, usageRows } = passthroughHarness(upstream);
  await proxy.handleGeminiPassthrough(
    { url: "/v1beta/models/gemini-test:streamGenerateContent?alt=sse", method: "POST", headers: {} },
    response,
    "gemini-test",
    "streamGenerateContent",
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(response.destroyed, true);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].outcome, "failed");
  assert.equal(logs[0].errorCode, "STREAM_FAILED");
  assert.equal(logs[0].events.some((event) => event.type === "abort"), false);
  assert.equal(usageRows.length, 1);
  assert.equal(usageRows[0][3], "success");
});

test("records an upstream stream abort as failed instead of success", async () => {
  const upstream = fakeStreamHttps(200, { "content-type": "text/event-stream" }, (response) => {
    response.emit("data", Buffer.from("data: partial\n\n"));
    response.emit("aborted");
  });
  const { proxy, response, logs } = passthroughHarness(upstream);
  await proxy.handleGeminiPassthrough(
    { url: "/v1beta/models/gemini-test:streamGenerateContent?alt=sse", method: "POST", headers: {} },
    response,
    "gemini-test",
    "streamGenerateContent",
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(response.destroyed, true);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].outcome, "failed");
  assert.equal(logs[0].errorCode, "STREAM_ABORTED");
});

test("records a direct stream error once without treating it as a client abort", async () => {
  const upstream = fakeStreamHttps(200, { "content-type": "text/event-stream" }, (response) => {
    response.emit("data", Buffer.from("data: partial\n\n"));
    response.emit("error", new Error("upload stream failed"));
  });
  const { proxy, response, logs } = passthroughHarness(upstream, {
    classifyRoute: () => ({ kind: "metadata", model: null, statsModel: null, logModel: "[metadata]", trackUsage: false }),
  });
  await proxy.handleGeminiPassthrough(
    { url: "/upload/v1beta/files?upload_id=abc", method: "POST", headers: {} },
    response,
    null,
    null,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(logs.length, 1);
  assert.equal(logs[0].outcome, "failed");
  assert.equal(logs[0].errorCode, "STREAM_FAILED");
  assert.equal(logs[0].events.some((event) => event.type === "abort"), false);
});

test("records a direct client disconnect as aborted instead of a gateway failure", async () => {
  const { proxy, response, logs } = passthroughHarness(fakeErrorHttps("Client disconnected"), {
    classifyRoute: () => ({ kind: "metadata", model: null, statsModel: null, logModel: "[metadata]", trackUsage: false }),
  });
  response.destroyed = true;
  await proxy.handleGeminiPassthrough(
    { url: "/upload/v1beta/files?upload_id=abc", method: "POST", headers: {} },
    response,
    null,
    null,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(logs.length, 1);
  assert.equal(logs[0].outcome, "aborted");
  assert.equal(logs[0].status, null);
  assert.match(logs[0].errorCode, /Client disconnected/);
});

test("records a client abort during a stream exactly once", async () => {
  const upstream = fakeStreamHttps(200, { "content-type": "text/event-stream" }, (response) => {
    response.emit("data", Buffer.from("data: partial\n\n"));
  });
  const { proxy, response, logs } = passthroughHarness(upstream);
  await proxy.handleGeminiPassthrough(
    { url: "/v1beta/models/gemini-test:streamGenerateContent?alt=sse", method: "POST", headers: {} },
    response,
    "gemini-test",
    "streamGenerateContent",
  );
  response.emit("close");
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(logs.length, 1);
  assert.equal(logs[0].outcome, "aborted");
  assert.equal(logs[0].errorCode, "CLIENT_ABORTED");
});

test("does not cool down a key when the client disconnects before an upstream response", async () => {
  const { proxy, response, logs, cooldowns } = passthroughHarness(fakeErrorHttps("Client disconnected"));
  response.destroyed = true;
  await proxy.handleGeminiPassthrough(
    { url: "/v1beta/models/gemini-test:generateContent", method: "POST", headers: {} },
    response,
    "gemini-test",
    "generateContent",
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(cooldowns.length, 0);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].outcome, "aborted");
  assert.match(logs[0].errorCode, /Client disconnected/);
});
