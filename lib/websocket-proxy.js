const { isWebSocketRoute } = require("./routing");
const { connectionTokens } = require("./hop-by-hop");

const WEBSOCKET_HOP_BY_HOP_HEADERS = new Set([
  "connection", "keep-alive", "proxy-connection", "proxy-authorization", "proxy-authenticate", "te", "trailer", "transfer-encoding", "upgrade",
  "content-length", "host", "cookie", "x-goog-api-key",
]);

function safeDestroy(socket) {
  if (!socket) return;
  try { socket.destroy(); } catch {}
}

function safeWrite(socket, chunk) {
  try { socket.write(chunk); return true; } catch { safeDestroy(socket); return false; }
}

function safeLog(log, level, category, message) {
  try { log(level, category, message); } catch {}
}

function errorMessage(error) {
  if (error == null) return "Unknown error";
  if (typeof error.message === "string") return error.message;
  return String(error);
}

function rejectUpgrade(socket, status, message) {
  if (!socket) return;
  // Rejected upgrades occur before relay listeners are attached. Protect both
  // sync throws and async transport errors while writing the response.
  try { socket.once("error", () => safeDestroy(socket)); } catch { safeDestroy(socket); }
  try { socket.once("close", () => safeDestroy(socket)); } catch {}
  const body = Buffer.byteLength(message);
  const response = `HTTP/1.1 ${status} ${message}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body}\r\nConnection: close\r\n\r\n${message}`;
  try { socket.end(response, () => safeDestroy(socket)); } catch { safeDestroy(socket); }
}

function headerValue(value) {
  return Array.isArray(value) ? value.join(", ") : String(value ?? "");
}

function sanitizedUpstreamHeaders(headers, preserveTokenAuthorization) {
  const result = {};
  const nominatedHopByHop = connectionTokens(headers);
  for (const [name, value] of Object.entries(headers || {})) {
    const lower = name.toLowerCase();
    if (WEBSOCKET_HOP_BY_HOP_HEADERS.has(lower) || nominatedHopByHop.has(lower)) continue;
    if (lower.startsWith("proxy-")) continue;
    if (lower === "authorization" && !preserveTokenAuthorization) continue;
    if (lower === "key") continue;
    result[name] = value;
  }
  return result;
}

function writeWebSocketUpgrade(socket, response) {
  const lines = ["HTTP/1.1 101 Switching Protocols", "Connection: Upgrade", "Upgrade: websocket"];
  const skipped = new Set(["connection", "upgrade", "content-length", "transfer-encoding", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer"]);
  const nominatedHopByHop = connectionTokens(response.headers);
  for (const [name, value] of Object.entries(response.headers || {})) {
    const lower = name.toLowerCase();
    if (skipped.has(lower) || nominatedHopByHop.has(lower) || lower.startsWith("proxy-")) continue;
    lines.push(`${name}: ${headerValue(value)}`);
  }
  return safeWrite(socket, `${lines.join("\r\n")}\r\n\r\n`);
}

function createWebSocketProxy({
  https, requestPath, resolveClientKey, poolKeys, maskKey, log, REQUEST_TIMEOUT_MS,
}) {
  const timeoutMs = Math.max(1, Math.min(Number(REQUEST_TIMEOUT_MS) || 120_000, 2_147_483_647));

  function handleUpgradeInner(request, clientSocket, clientHead) {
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
    if (incomingUrl.searchParams.has("access_token") && !(accessToken && accessToken.trim())) incomingUrl.searchParams.delete("access_token");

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
        try {
          clearTimeout(connectTimer);
          try { response.resume(); } catch {}
          if (finished) return;
          finished = true;
          safeDestroy(upstreamRequest);
          rejectUpgrade(clientSocket, 502, "Bad Gateway");
          safeLog(log, "warn", "Gemini", `websocket upstream returned non-upgrade status ${response.statusCode || 502} on ${pathname}`);
        } catch (error) {
          closeBoth();
          safeLog(log, "warn", "Gemini", `websocket response handling failed on ${pathname}: ${errorMessage(error)}`);
        }
      });

      upstreamRequest.once("upgrade", (response, socket, upstreamHead) => {
        try {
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
            try {
              safeDestroy(upstreamSocket);
              if (!clientSocket.destroyed && !clientSocket.writableEnded) clientSocket.end();
            } catch { closeBoth(); }
          });
          if (!writeWebSocketUpgrade(clientSocket, response)) { closeBoth(); return; }
          if (clientHead?.length) safeWrite(upstreamSocket, clientHead);
          if (upstreamHead?.length) safeWrite(clientSocket, upstreamHead);
          try {
            clientSocket.pipe(upstreamSocket);
            upstreamSocket.pipe(clientSocket);
          } catch (error) {
            closeBoth();
            safeLog(log, "warn", "Gemini", `websocket relay setup failed on ${pathname}: ${errorMessage(error)}`);
            return;
          }
          const authDescription = hasUpstreamToken ? "with preserved upstream token" : `via key ${maskKey(selected.api_key)}`;
          safeLog(log, "info", "Gemini", `websocket passthrough opened ${pathname} ${authDescription}`);
        } catch (error) {
          closeBoth();
          safeLog(log, "warn", "Gemini", `websocket upgrade handling failed on ${pathname}: ${errorMessage(error)}`);
        }
      });

      upstreamRequest.once("error", (error) => {
        try {
          clearTimeout(connectTimer);
          if (finished) {
            safeDestroy(upstreamRequest);
            safeDestroy(upstreamSocket);
            return;
          }
          finished = true;
          if (!upstreamSocket) rejectUpgrade(clientSocket, 502, "Bad Gateway");
          else safeDestroy(upstreamSocket);
          safeLog(log, "warn", "Gemini", `websocket upstream error on ${pathname}: ${errorMessage(error)}`);
        } catch (handlerError) {
          closeBoth();
          safeLog(log, "warn", "Gemini", `websocket error handling failed on ${pathname}: ${errorMessage(handlerError)}`);
        }
      });

      upstreamRequest.end();
    } catch (error) {
      clearTimeout(connectTimer);
      finished = true;
      safeDestroy(upstreamRequest);
      rejectUpgrade(clientSocket, 502, "Bad Gateway");
      safeLog(log, "warn", "Gemini", `websocket upstream setup failed on ${pathname}: ${errorMessage(error)}`);
    }
  }

  function handleUpgrade(request, clientSocket, clientHead) {
    try { return handleUpgradeInner(request, clientSocket, clientHead); } catch (error) {
      safeDestroy(clientSocket);
      let pathname = "";
      try { pathname = requestPath(request); } catch {}
      safeLog(log, "warn", "Gemini", `websocket handler failed${pathname ? ` on ${pathname}` : ""}: ${errorMessage(error)}`);
    }
  }

  return { handleUpgrade, isWebSocketRoute };
}

module.exports = { createWebSocketProxy, isWebSocketRoute };
