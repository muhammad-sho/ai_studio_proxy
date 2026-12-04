const WEBSOCKET_HOP_BY_HOP_HEADERS = new Set([
  "connection", "keep-alive", "proxy-connection", "proxy-authorization", "proxy-authenticate", "te", "trailer", "transfer-encoding", "upgrade",
  "content-length", "host", "cookie", "x-goog-api-key",
]);

function isWebSocketRoute(pathname) {
  return pathname === "/ws" || pathname.startsWith("/ws/");
}

function safeDestroy(socket) {
  if (!socket) return;
  try { socket.destroy(); } catch {}
}

function rejectUpgrade(socket, status, message) {
  const body = Buffer.byteLength(message);
  const response = `HTTP/1.1 ${status} ${message}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body}\r\nConnection: close\r\n\r\n${message}`;
  try { socket.end(response, () => safeDestroy(socket)); } catch { safeDestroy(socket); }
}

function headerValue(value) {
  return Array.isArray(value) ? value.join(", ") : String(value ?? "");
}

function sanitizedUpstreamHeaders(headers, preserveTokenAuthorization) {
  const result = {};
  for (const [name, value] of Object.entries(headers || {})) {
    const lower = name.toLowerCase();
    if (WEBSOCKET_HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (lower.startsWith("proxy-")) continue;
    if (lower === "authorization" && !preserveTokenAuthorization) continue;
    if (lower === "key") continue;
    result[name] = value;
  }
  return result;
}

function writeWebSocketUpgrade(socket, response) {
  const lines = ["HTTP/1.1 101 Switching Protocols", "Connection: Upgrade", "Upgrade: websocket"];
  const skipped = new Set(["connection", "upgrade", "content-length", "transfer-encoding"]);
  for (const [name, value] of Object.entries(response.headers || {})) {
    if (skipped.has(name.toLowerCase())) continue;
    lines.push(`${name}: ${headerValue(value)}`);
  }
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);
}

function createWebSocketProxy({
  https, requestPath, resolveClientKey, poolKeys, maskKey, log, REQUEST_TIMEOUT_MS,
}) {
  const timeoutMs = Math.max(1, Math.min(Number(REQUEST_TIMEOUT_MS) || 120_000, 2_147_483_647));

  function handleUpgrade(request, clientSocket, clientHead) {
    const pathname = requestPath(request);
    if (!isWebSocketRoute(pathname)) return safeDestroy(clientSocket);

    let clientKey;
    try { clientKey = resolveClientKey(request); } catch { clientKey = null; }
    if (!clientKey) return rejectUpgrade(clientSocket, 401, "Unauthorized");

    let keys;
    try { keys = poolKeys(); } catch { keys = []; }
    if (!keys.length) return rejectUpgrade(clientSocket, 503, "No Gemini API keys are configured");
    const selected = keys[0];

    let incomingUrl;
    try { incomingUrl = new URL(request.url || "/", "http://localhost"); } catch { incomingUrl = new URL(pathname, "http://localhost"); }
    const preserveTokenAuthorization = /^Token\s+\S+$/i.test(String((request.headers || {}).authorization || ""));
    const accessToken = incomingUrl.searchParams.get("access_token");
    const hasUpstreamToken = preserveTokenAuthorization || Boolean(accessToken && accessToken.trim());
    incomingUrl.searchParams.delete("key");

    const headers = sanitizedUpstreamHeaders(request.headers || {}, preserveTokenAuthorization);
    headers.connection = "Upgrade";
    headers.upgrade = "websocket";
    headers.host = "generativelanguage.googleapis.com";
    if (!hasUpstreamToken) headers["x-goog-api-key"] = selected.api_key;

    let upstreamSocket = null;
    let finished = false;
    let clientClosed = false;
    let upstreamRequest;

    const connectTimer = setTimeout(() => {
      if (finished) return;
      finished = true;
      safeDestroy(upstreamRequest);
      rejectUpgrade(clientSocket, 504, "Gateway Timeout");
    }, timeoutMs);
    connectTimer.unref?.();

    const closeBoth = () => {
      finished = true;
      clearTimeout(connectTimer);
      safeDestroy(clientSocket);
      safeDestroy(upstreamSocket);
      safeDestroy(upstreamRequest);
    };

    clientSocket.once("close", () => { clientClosed = true; closeBoth(); });
    clientSocket.once("error", closeBoth);

    try { clientSocket.pause(); } catch {}

    try {
      upstreamRequest = https.request({
        hostname: "generativelanguage.googleapis.com",
        port: 443,
        path: `${incomingUrl.pathname}${incomingUrl.search}`,
        method: "GET",
        headers,
        agent: false,
      });

      upstreamRequest.once("response", (response) => {
        clearTimeout(connectTimer);
        try { response.resume(); } catch {}
        if (finished) return;
        finished = true;
        safeDestroy(upstreamRequest);
        rejectUpgrade(clientSocket, 502, "Bad Gateway");
      });

      upstreamRequest.once("upgrade", (response, socket, upstreamHead) => {
        if (finished || clientClosed) {
          safeDestroy(socket);
          safeDestroy(upstreamRequest);
          return;
        }
        clearTimeout(connectTimer);
        upstreamSocket = socket;
        try { upstreamSocket.setNoDelay(true); } catch {}
        try { upstreamSocket.setKeepAlive(true); } catch {}
        try { upstreamSocket.setTimeout(0); } catch {}
        try { clientSocket.setNoDelay(true); } catch {}
        try { clientSocket.setKeepAlive(true); } catch {}
        upstreamSocket.once("error", closeBoth);
        upstreamSocket.once("close", () => {
          safeDestroy(upstreamSocket);
          if (!clientSocket.destroyed && !clientSocket.writableEnded) clientSocket.end();
        });
        writeWebSocketUpgrade(clientSocket, response);
        if (clientHead?.length) upstreamSocket.write(clientHead);
        if (upstreamHead?.length) clientSocket.write(upstreamHead);
        clientSocket.pipe(upstreamSocket);
        upstreamSocket.pipe(clientSocket);
        log("info", "Gemini", `websocket passthrough opened ${pathname} ${hasUpstreamToken ? "with preserved upstream token" : `via key ${maskKey(selected.api_key)}`}`);
      });

      upstreamRequest.once("error", (error) => {
        clearTimeout(connectTimer);
        if (finished) {
          safeDestroy(upstreamRequest);
          safeDestroy(upstreamSocket);
          return;
        }
        finished = true;
        if (!upstreamSocket) rejectUpgrade(clientSocket, 502, "Bad Gateway");
        else safeDestroy(upstreamSocket);
        log("warn", "Gemini", `websocket upstream error on ${pathname}: ${error.message}`);
      });

      upstreamRequest.end();
    } catch (error) {
      clearTimeout(connectTimer);
      finished = true;
      safeDestroy(upstreamRequest);
      rejectUpgrade(clientSocket, 502, "Bad Gateway");
      log("warn", "Gemini", `websocket upstream setup failed on ${pathname}: ${error.message}`);
    }
  }

  return { handleUpgrade, isWebSocketRoute };
}

module.exports = { createWebSocketProxy, isWebSocketRoute };
