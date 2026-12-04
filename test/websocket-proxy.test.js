const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const { createWebSocketProxy, isWebSocketRoute } = require("../lib/websocket-proxy");
const { routeFamily } = require("../lib/routing");

class FakeSocket extends EventEmitter {
  constructor() {
    super();
    this.writes = [];
    this.destroyed = false;
    this.ended = false;
    this.paused = false;
  }
  write(chunk, callback) { this.writes.push(Buffer.from(chunk)); callback?.(); return true; }
  end(chunk, callback) { if (chunk) this.write(chunk); this.ended = true; callback?.(); this.emit("close"); }
  destroy() { if (this.destroyed) return; this.destroyed = true; this.emit("close"); }
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  pipe(destination) { this.pipedTo = destination; return destination; }
  setNoDelay() {}
  setKeepAlive() {}
  setTimeout() {}
}

function fakeUpgradeRequest(observed) {
  const request = new EventEmitter();
  request.end = () => { request.ended = true; };
  request.destroy = () => { request.destroyed = true; };
  observed.request = request;
  return request;
}

test("routes Gemini Live websockets to the API port", () => {
  assert.equal(isWebSocketRoute("/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"), true);
  assert.equal(routeFamily("/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"), "api");
  assert.equal(isWebSocketRoute("/wsomething"), false);
  assert.equal(routeFamily("/wsomething"), null);
});

test("transparently relays a websocket and swaps in the selected Gemini key", () => {
  const observed = {};
  const proxy = createWebSocketProxy({
    https: { request: (options) => { observed.options = options; return fakeUpgradeRequest(observed); }, },
    requestPath: (request) => new URL(request.url, "http://localhost").pathname,
    resolveClientKey: () => ({ id: 1 }),
    poolKeys: () => [{ id: 9, api_key: "gemini-key" }],
    maskKey: () => "masked...",
    log: () => {},
    REQUEST_TIMEOUT_MS: 1_000,
  });
  const client = new FakeSocket();
  const clientRequest = {
    url: "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=proxy-key&model=x",
    headers: { "x-goog-api-key": "proxy-key", "sec-websocket-key": "client-key", "sec-websocket-protocol": "chat" },
  };

  proxy.handleUpgrade(clientRequest, client, Buffer.from("client-head"));
  const upstream = new FakeSocket();
  observed.request.emit("upgrade", {
    statusCode: 101,
    headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-accept": "accept-value", "sec-websocket-protocol": "chat" },
  }, upstream, Buffer.from("upstream-head"));

  const upstreamOptions = observed.options || {};
  assert.equal(upstreamOptions.hostname, "generativelanguage.googleapis.com");
  assert.equal(upstreamOptions.path, "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?model=x");
  assert.equal(upstreamOptions.headers["x-goog-api-key"], "gemini-key");
  assert.equal(upstreamOptions.headers["sec-websocket-key"], "client-key");
  assert.equal(upstreamOptions.headers["sec-websocket-protocol"], "chat");
  assert.equal(upstreamOptions.headers.connection, "Upgrade");
  assert.equal(upstreamOptions.headers.upgrade, "websocket");
  assert.equal(observed.request.ended, true);

  const responseHead = Buffer.concat(client.writes).toString();
  assert.match(responseHead, /^HTTP\/1\.1 101 Switching Protocols\r\n/);
  assert.match(responseHead, /Sec-WebSocket-Accept: accept-value/i);
  assert.ok(upstream.writes.some((write) => write.toString() === "client-head"));
  assert.ok(client.writes.some((write) => write.toString() === "upstream-head"));
  assert.equal(client.pipedTo, upstream);
  assert.equal(upstream.pipedTo, client);
});

test("destroys a handed-over upstream socket if the client disconnects before upgrade", () => {
  const observed = {};
  const proxy = createWebSocketProxy({
    https: { request: () => fakeUpgradeRequest(observed) },
    requestPath: (request) => new URL(request.url, "http://localhost").pathname,
    resolveClientKey: () => ({ id: 1 }),
    poolKeys: () => [{ id: 9, api_key: "gemini-key" }],
    maskKey: () => "masked...",
    log: () => {},
    REQUEST_TIMEOUT_MS: 1_000,
  });
  const client = new FakeSocket();
  const upstream = new FakeSocket();

  proxy.handleUpgrade(
    { url: "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent", headers: { "x-goog-api-key": "proxy-key", "sec-websocket-key": "key" } },
    client,
    Buffer.alloc(0),
  );
  client.emit("close");
  observed.request.emit("upgrade", { headers: {} }, upstream, Buffer.alloc(0));

  assert.equal(observed.request.destroyed, true);
  assert.equal(upstream.destroyed, true);
  assert.equal(upstream.pipedTo, undefined);
});
