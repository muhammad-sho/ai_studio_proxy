const { connectionTokens } = require("./hop-by-hop");

function createGeminiProxy({
  https, zlib, crypto, db, prep, log, dbg, maskKey, json, readBody, requestPath, statsModelName,
  REQUEST_TIMEOUT_MS, MAX_RESPONSE_BYTES, TRANSIENT_COOLDOWN_SECONDS, LOG_BODY_MAX_BYTES,
  poolKeys, pacificDayStart, resolveClientKey, clientAddress,
  maskSecrets, clipBody, upstreamErrorPayload, errorCodeFromPayload, recordLog,
  recordUsageRow, setCooldown, setCooldownUntil, nextPacificReset, isOpenAiCompatibilityRoute, classifyRoute,
}) {
  const HOP_BY_HOP_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "proxy-authorization", "proxy-authenticate", "te", "trailer"]);
  const classify = classifyRoute || ((pathname, method, urlModel, action) => ({ kind: "inference", model: urlModel || null, trackUsage: true, statsModel: urlModel ? (action ? statsModelName(urlModel, action, pathname) : urlModel) : null, logModel: urlModel || "[untracked endpoint]" }));
  const pendingUsage = new Map();

  function secureClip(value) {
    const text = Buffer.isBuffer(value) ? value.toString("utf8") : String(value || "");
    return clipBody(maskSecrets(text));
  }

  function pendingKey(model, keyId) { return `${model}\u0000${keyId}`; }
  function pendingCount(model, keyId) { return pendingUsage.get(pendingKey(model, keyId)) || 0; }
  function reservePending(model, keyId) {
    const key = pendingKey(model, keyId);
    pendingUsage.set(key, (pendingUsage.get(key) || 0) + 1);
    return key;
  }
  function releasePending(key) {
    const count = pendingUsage.get(key) || 0;
    if (count <= 1) pendingUsage.delete(key);
    else pendingUsage.set(key, count - 1);
  }

  // Error classification and diagnostics need plain text, but the client still
  // receives Google's original bytes untouched. Decompress a copy only for the
  // buffered error-inspection path, with a hard output ceiling.
  function inflateDeflate(body, options) {
    try { return zlib.inflateSync(body, options); } catch { return zlib.inflateRawSync(body, options); }
  }

  function decodeForInspection(body, headers) {
    if (!body || !body.length) return body;
    const encodings = String((headers || {})["content-encoding"] || "")
      .split(",").map((value) => value.trim().toLowerCase()).filter(Boolean);
    if (!encodings.length || encodings.every((encoding) => encoding === "identity")) return body;
    const supported = new Set(["identity", "gzip", "x-gzip", "deflate", "br", "zstd"]);
    if (encodings.some((encoding) => !supported.has(encoding))) return body;
    const options = { maxOutputLength: Math.max(1, MAX_RESPONSE_BYTES) };
    try {
      let decoded = body;
      for (const encoding of encodings.reverse()) {
        if (encoding === "identity") continue;
        if (encoding === "gzip" || encoding === "x-gzip") decoded = zlib.gunzipSync(decoded, options);
        else if (encoding === "deflate") decoded = inflateDeflate(decoded, options);
        else if (encoding === "br") decoded = zlib.brotliDecompressSync(decoded, options);
        else if (encoding === "zstd" && typeof zlib.zstdDecompressSync === "function") decoded = zlib.zstdDecompressSync(decoded, options);
        else return body;
      }
      return decoded;
    } catch {}
    return body;
  }

  function filterResponseHeaders(upstreamHeaders) {
    const headers = {};
    const nominatedHopByHop = connectionTokens(upstreamHeaders);
    for (const [name, value] of Object.entries(upstreamHeaders || {})) {
      const lower = name.toLowerCase();
      if (!HOP_BY_HOP_HEADERS.has(lower) && !nominatedHopByHop.has(lower)) headers[name] = value;
    }
    return headers;
  }

  function rewriteUploadUrl(uploadUrl, request) {
    try {
      const hostHeader = String((request.headers || {})["x-forwarded-host"] || (request.headers || {}).host || "")
        .split(",")[0].trim();
      if (!hostHeader) return uploadUrl;
      const hostUrl = new URL(`http://${hostHeader}`);
      const forwardedProto = String((request.headers || {})["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
      const proto = forwardedProto === "http" || forwardedProto === "https"
        ? forwardedProto
        : (request.socket && request.socket.encrypted ? "https" : "http");
      const u = new URL(uploadUrl);
      u.protocol = `${proto}:`;
      u.hostname = hostUrl.hostname;
      u.port = hostUrl.port;
      return u.toString();
    } catch { return uploadUrl; }
  }

  function forwardToGemini(context, body, key, opts = {}) {
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const incomingUrl = new URL(context.url, "http://localhost");
      const upstreamUrl = new URL("https://generativelanguage.googleapis.com");
      const openAiAlias = isOpenAiCompatibilityRoute(incomingUrl.pathname, context.headers || {})
        && !/^\/(?:v1alpha|v1beta|v1)\/openai(?:\/|$)/.test(incomingUrl.pathname);
      upstreamUrl.pathname = openAiAlias
        ? `/v1beta/openai${incomingUrl.pathname.slice(3)}`
        : incomingUrl.pathname;
      upstreamUrl.search = incomingUrl.search;
      if (upstreamUrl.searchParams.has("key")) upstreamUrl.searchParams.set("key", key);
      const droppedHeaders = new Set(["host", "connection", "keep-alive", "transfer-encoding", "upgrade",
        "proxy-connection", "proxy-authorization", "proxy-authenticate", "te", "trailer",
        "authorization", "cookie", "content-length", "x-goog-api-key"]);
      const headers = {};
      const nominatedHopByHop = connectionTokens(context.headers || {});
      for (const [name, value] of Object.entries(context.headers || {})) {
        const lower = name.toLowerCase();
        if (!droppedHeaders.has(lower) && !nominatedHopByHop.has(lower) && !lower.startsWith("proxy-")) headers[name] = value;
      }
      headers["content-length"] = body.length;
      if (isOpenAiCompatibilityRoute(upstreamUrl.pathname)) headers.authorization = `Bearer ${key}`;
      else headers["x-goog-api-key"] = key;
      let settled = false;
      const finish = (fn, value) => { if (!settled) { settled = true; fn(value); } };
      const clientResponse = opts.clientResponse;
      const timeoutMs = Math.max(1, Math.min(REQUEST_TIMEOUT_MS, Number(opts.timeoutMs) || REQUEST_TIMEOUT_MS));
      const upstreamRequest = https.request({
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port || 443,
        path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
        method: context.method || "GET",
        timeout: timeoutMs,
        headers,
      }, (response) => {
        dbg("Upstream", `[${(opts.traceId || "").slice(0, 8)}] key ${maskKey(key)} -> ${context.method || "GET"} ${upstreamUrl.pathname} started (timeout ${timeoutMs}ms)`);
        const success = response.statusCode >= 200 && response.statusCode < 300;
        const responseLatencyMs = Date.now() - startedAt;
        const contentLength = Number(response.headers["content-length"]);
        const isEventStream = String(response.headers["content-type"] || "").includes("event-stream");
        // Preserve the configured response ceiling: non-SSE responses without a
        // trustworthy size keep the bounded-buffer path below.
        if (opts.stream && success && (isEventStream || (Number.isFinite(contentLength) && contentLength <= MAX_RESPONSE_BYTES))) {
          finish(resolve, { stream: true, status: response.statusCode, headers: response.headers, response, latencyMs: Date.now() - startedAt });
          return;
        }
        const chunks = [];
        let bytes = 0;
        let tooLarge = false;
        let complete = false;
        response.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes <= MAX_RESPONSE_BYTES) chunks.push(chunk);
          else tooLarge = true;
        });
        response.on("end", () => {
          complete = true;
          if (tooLarge) return finish(reject, Object.assign(new Error("Gemini response is too large"), { status: 502 }));
          dbg("Upstream", `key ${maskKey(key)} <- ${response.statusCode} (${Date.now() - startedAt}ms, ${bytes} bytes)`);
          const responseBody = Buffer.concat(chunks);
          finish(resolve, {
            status: response.statusCode || 502,
            headers: response.headers,
            body: responseBody,
            inspectionBody: success ? responseBody : decodeForInspection(responseBody, response.headers),
            latencyMs: responseLatencyMs,
          });
        });
        response.on("aborted", () => finish(reject, Object.assign(new Error("Upstream connection aborted mid-response"), { status: 502 })));
        response.on("error", (error) => finish(reject, error));
        response.on("close", () => {
          if (!complete) finish(reject, Object.assign(new Error("Upstream closed before completing the response"), { status: 502 }));
        });
      });
      if (clientResponse) {
        clientResponse.on("close", () => {
          if (!clientResponse.writableEnded && !settled) upstreamRequest.destroy(new Error("Client disconnected"));
        });
      }
      upstreamRequest.on("timeout", () => upstreamRequest.destroy(new Error("Gemini request timed out")));
      upstreamRequest.on("error", (error) => finish(reject, error));
      upstreamRequest.end(body);
    });
  }

  function contextFromRequest(request) {
    return { url: request.url, method: request.method, headers: request.headers };
  }

  function responseHeaders(result, request) {
    const headers = filterResponseHeaders(result.headers);
    if (request && headers["x-goog-upload-url"]) {
      headers["x-goog-upload-url"] = rewriteUploadUrl(headers["x-goog-upload-url"], request);
    }
    return headers;
  }

  function returnUpstream(response, result, request) {
    if (response.writableEnded || response.destroyed) return;
    response.writeHead(result.status, responseHeaders(result, request));
    return response.end(result.body);
  }

  function classifyUpstream(status, error) {
    error = error || {};
    const message = `${error.status || ""} ${error.code || ""} ${error.message || ""}`.toLowerCase();
    const detailsText = JSON.stringify(error.details || []).toLowerCase();
    if (message.includes("api_key_invalid") || detailsText.includes("api_key_invalid")
      || message.includes("invalid api key") || message.includes("api key not valid") || status === 401) return "invalid_key";
    if (/\b(per[_ ]?day|daily|requests per day|\brpd\b)\b/.test(message) || detailsText.includes("perday") || detailsText.includes("per_day")) return "daily_quota";
    if ([408, 429, 500, 502, 503, 504].includes(status)) return "transient";
    return "permanent";
  }


  function hasQuotaDetails(error) {
    return error ? JSON.stringify(error.details || []).includes("quotaId") : false;
  }

  // Model discovery is intentionally a live, non-metered pass-through. Model lists
  // are rare, so a fresh Google response is more useful than stored metadata.
  async function forwardModelDiscovery(context) {
    const key = poolKeys()[0];
    if (!key) {
      return {
        status: 503,
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify({ error: "No Gemini API keys" })),
      };
    }
    log("info", "Models", `live discovery: forwarding via key #${key.id} ${maskKey(key.api_key)}`);
    try {
      return await forwardToGemini(context, Buffer.alloc(0), key.api_key);
    } catch (error) {
      log("warn", "Models", `live discovery transport failure via key ${maskKey(key.api_key)}: ${error.message}`);
      return {
        status: 502,
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify({ error: "Gemini did not respond" })),
      };
    }
  }

  async function handleModelsList(request, response) {
    return returnUpstream(response, await forwardModelDiscovery(contextFromRequest(request)), request);
  }

  async function handleGeminiPassthrough(request, response, model, action) {
    const pathname = requestPath(request);
    let routePolicy = classify(pathname, request.method, model, action, null, request.headers);
    let modelName = routePolicy.statsModel || routePolicy.logModel || "[untracked endpoint]";
    const startedAt = Date.now();
    const traceId = crypto.randomUUID();
    const short = traceId.slice(0, 8);
    const events = [];
    const mark = (type, detail) => events.push({ t: Date.now() - startedAt, type, detail });

    mark("receive", `${request.method} ${requestPath(request)} from ${clientAddress(request)}`);
    const clientKey = resolveClientKey(request);
    if (!clientKey) {
      log("warn", "Auth", `[${short}] rejected ${request.method} ${requestPath(request)}: invalid client key from ${clientAddress(request)}`);
      mark("reject", "invalid client API key");
      recordLog({ model: modelName, traceId, events, status: 401, outcome: "rejected", errorCode: "INVALID_CLIENT_KEY" });
      return json(response, 401, { error: { code: 401, status: "UNAUTHENTICATED", message: "Invalid proxy API key" } });
    }
    mark("auth", "client key accepted");

    let body;
    try { body = await readBody(request); } catch (error) {
      mark("reject", `request body could not be read: ${error.message}`);
      recordLog({ model: modelName, traceId, events, status: error.status || 400, outcome: "rejected", errorCode: "BODY_READ_FAILED" });
      return json(response, error.status || 400, { error: error.message });
    }
    mark("body", `${Buffer.byteLength(body)} byte request body`);
    routePolicy = classify(pathname, request.method, model, action, body, request.headers);
    modelName = routePolicy.statsModel || routePolicy.logModel || "[untracked endpoint]";
    const trackUsage = routePolicy.trackUsage;
    mark("route", `${routePolicy.kind} route${routePolicy.model ? ` for ${routePolicy.model}` : ""}; usage tracking ${trackUsage ? "enabled" : "disabled"}`);

    const everyKey = trackUsage
      ? prep("SELECT * FROM api_keys ORDER BY id").all()
      : prep("SELECT * FROM api_keys ORDER BY id LIMIT 1").all();
    if (!everyKey.length) {
      log("warn", "Gemini", `[${short}] ${modelName}: request rejected, no Gemini API keys configured`);
      mark("reject", "no Gemini API keys configured");
      recordLog({ model: modelName, traceId, events, status: 503, outcome: "rejected", errorCode: "NO_KEYS_CONFIGURED" });
      return json(response, 503, { error: { code: 503, status: "UNAVAILABLE", message: "No Gemini API keys are configured" } });
    }
    if (!trackUsage) {
      const selected = everyKey[0];
      log("info", "Gemini", `[${short}] ${modelName}: direct ${routePolicy.kind} forward via key #${selected.id} ${maskKey(selected.api_key)}`);
      mark("select", `key #${selected.id} ${maskKey(selected.api_key)} (direct ${routePolicy.kind} forward)`);
      try {
        const result = await forwardToGemini(
          { url: request.url, method: request.method, headers: request.headers },
          body,
          selected.api_key,
          { clientResponse: response, traceId, stream: true },
        );
        if (result.stream) {
          const outHeaders = responseHeaders(result, request);
          response.writeHead(result.status, outHeaders);
          let captured = 0;
          const capturedChunks = [];
          let logged = false;
          const finishLog = (outcome, errorCode) => {
            if (logged) return;
            logged = true;
            recordLog({
              model: modelName, traceId, events,
              keyId: selected.id, keyLabel: selected.label, keyMasked: maskKey(selected.api_key),
              status: result.status, outcome, errorCode,
              attempt: 1, requestBody: body, responseBody: Buffer.concat(capturedChunks),
            });
          };
          result.response.on("data", (chunk) => {
            if (captured < LOG_BODY_MAX_BYTES) {
              const remaining = LOG_BODY_MAX_BYTES - captured;
              capturedChunks.push(chunk.subarray(0, remaining));
              captured += Math.min(chunk.length, remaining);
            }
          });
          result.response.on("end", () => finishLog("success", null));
          result.response.on("error", (error) => {
            mark("transport", `direct ${routePolicy.kind} stream failed: ${error.message}`);
            finishLog("failed", "STREAM_FAILED");
            if (!response.destroyed) response.destroy();
          });
          result.response.on("aborted", () => {
            mark("abort", `direct ${routePolicy.kind} stream aborted by upstream`);
            finishLog("failed", "STREAM_ABORTED");
            if (!response.destroyed) response.destroy();
          });
          response.on("close", () => {
            if (response.writableEnded || logged) return;
            mark("abort", "client disconnected during stream");
            finishLog("aborted", "CLIENT_ABORTED");
            try { result.response.destroy(); } catch {}
          });
          result.response.pipe(response);
          return;
        }
        const errorPayload = upstreamErrorPayload(result.inspectionBody || result.body);
        recordLog({
          model: modelName, traceId, events,
          keyId: selected.id, keyLabel: selected.label, keyMasked: maskKey(selected.api_key),
          status: result.status, outcome: result.status >= 200 && result.status < 300 ? "success" : "failed",
          errorCode: result.status >= 200 && result.status < 300 ? null : errorCodeFromPayload(errorPayload),
          attempt: 1, requestBody: body, responseBody: result.inspectionBody || result.body,
        });
        return returnUpstream(response, result, request);
      } catch (error) {
        mark("transport", `direct ${routePolicy.kind} forward failed: ${error.message}`);
        const aborted = response.writableEnded || response.destroyed || error.message === "Client disconnected";
        recordLog({
          model: modelName, traceId, events,
          keyId: selected.id, keyLabel: selected.label, keyMasked: maskKey(selected.api_key),
          status: aborted ? null : 502,
          outcome: aborted ? "aborted" : "failed",
          errorCode: aborted ? `transport: ${error.message}`.slice(0, 160) : "NO_UPSTREAM_RESPONSE",
          attempt: 1, requestBody: body,
        });
        if (aborted) return;
        return json(response, 502, { error: { code: 502, status: "BAD_GATEWAY", message: "Gemini did not respond" } });
      }
    }
    const usage = prep("SELECT gemini_key_id AS key_id, COUNT(*) AS count FROM usage WHERE model = ? AND ok = 1 AND created_at >= ? GROUP BY gemini_key_id")
      .all(modelName, pacificDayStart()).reduce((map, row) => map.set(row.key_id, row.count), new Map());
    const coolingRows = trackUsage ? new Map(prep("SELECT key_id, cooldown_until, cooldown_reason FROM model_key_state WHERE model = ?")
      .all(modelName).filter((row) => row.cooldown_until > Date.now()).map((row) => [row.key_id, row])) : new Map();
    for (const key of everyKey) {
      const cd = coolingRows.get(key.id);
      key.rank = cd ? 1 : 0;
      key.until = cd ? cd.cooldown_until : 0;
      key.reason = cd ? cd.cooldown_reason : null;
    }
    everyKey.sort((left, right) => left.rank - right.rank
      || left.until - right.until
      || ((usage.get(left.id) || 0) + pendingCount(modelName, left.id)) - ((usage.get(right.id) || 0) + pendingCount(modelName, right.id))
      || left.id - right.id);
    const readyCount = everyKey.filter((key) => key.rank === 0).length;
    dbg("Gemini", `[${short}] ${modelName}: ${readyCount} ready key(s), ${everyKey.length - readyCount} cooling down`);
    dbg("Gemini", `[${short}] ${modelName}: preference order ${everyKey.map((key) => `#${key.id}(${maskKey(key.api_key)}${key.rank === 1 ? `, ${key.reason}, ~${Math.max(0, Math.ceil((key.until - Date.now()) / 1000))}s left` : ""})`).join(" -> ")}`);
    mark("pool", `${everyKey.length} Gemini key(s); ready now: ${readyCount}`);
    mark("order", `preference ${everyKey.map((key) => `#${key.id}${key.rank === 1 ? ` (cooling: ${key.reason})` : ""}`).join(" > ")}`);
    const selected = everyKey[0];
    const upstreamContext = { url: request.url, method: request.method, headers: request.headers };
    if (selected.rank === 1) {
      log("warn", "Gemini", `[${short}] ${modelName}: all keys are cooling down; using key #${selected.id} (${selected.reason}, ~${Math.max(0, Math.ceil((selected.until - Date.now()) / 1000))}s left)`);
    }
    log("info", "Gemini", `[${short}] ${modelName}: using key #${selected.id} ${maskKey(selected.api_key)}`);
    mark("select", `key #${selected.id} "${selected.label}" ${maskKey(selected.api_key)} (${selected.rank === 1 ? `cooling: ${selected.reason}, ~${Math.max(0, Math.ceil((selected.until - Date.now()) / 1000))}s left` : "ready"}; ${usage.get(selected.id) || 0} success(es) today on this model)`);
    const callStartedAt = Date.now();
    const reservation = reservePending(modelName, selected.id);
    try {
      // Successful responses can be relayed immediately. Error responses remain buffered
      // below so quota classification and cooldown behavior stay unchanged.
      const relaySuccessfulResponse = true;
      const result = await forwardToGemini(upstreamContext, body, selected.api_key, { clientResponse: response, traceId, stream: relaySuccessfulResponse });
      if (result.stream) {
        const outHeaders = responseHeaders(result, request);
        response.writeHead(result.status, outHeaders);
        mark("relay", `streaming Google's successful response to the client (status ${result.status})`);
        if (trackUsage) recordUsageRow(modelName, clientKey.id, selected.id, "success", true, result.status, null, result.latencyMs);
        let captured = 0;
        const capturedChunks = [];
        let finalized = false;
        const finalize = (outcome, errorCode) => {
          if (finalized) return;
          finalized = true;
          recordLog({
            model: modelName, traceId, events,
            keyId: selected.id, keyLabel: selected.label, keyMasked: maskKey(selected.api_key),
            status: result.status, outcome, errorCode, attempt: 1,
            requestBody: body, responseBody: Buffer.concat(capturedChunks)
          });
          dbg("Gemini", `[${short}] stream finished (${captured} bytes relayed, ${outcome})`);
        };
        result.response.on("data", (chunk) => {
          if (captured < LOG_BODY_MAX_BYTES) {
            const remaining = LOG_BODY_MAX_BYTES - captured;
            capturedChunks.push(chunk.subarray(0, remaining));
            captured += Math.min(chunk.length, remaining);
          }
          if (!response.writableEnded && !response.destroyed && !response.write(chunk)) {
            result.response.pause();
            response.once("drain", () => result.response.resume());
          }
        });
        result.response.on("end", () => { response.end(); finalize("success", null); });
        result.response.on("error", (error) => {
          mark("transport", `upstream stream failed: ${error.message}`);
          finalize("failed", "STREAM_FAILED");
          if (!response.destroyed) response.destroy();
        });
        result.response.on("aborted", () => {
          mark("abort", "upstream stream aborted");
          finalize("failed", "STREAM_ABORTED");
          if (!response.destroyed) response.destroy();
        });
        response.on("close", () => {
          if (response.writableEnded || finalized) return;
          mark("abort", "client disconnected during stream");
          finalize("aborted", "CLIENT_ABORTED");
          try { result.response.destroy(); } catch {}
        });
        return;
      }
      const ok = result.status >= 200 && result.status < 300;
      const inspectedBody = result.inspectionBody || result.body;
      const errorPayload = ok ? null : upstreamErrorPayload(inspectedBody);
      const code = ok ? null : errorCodeFromPayload(errorPayload);
      mark("result", `key #${selected.id} <- Google responded ${result.status}${code ? ` (${code})` : ""} in ${result.latencyMs}ms`);
      if (code) {
        const inspectedText = Buffer.isBuffer(inspectedBody) ? inspectedBody.toString("utf8") : String(inspectedBody || "");
        mark("upstream", `Google's response for key #${selected.id}, decoded for inspection: ${inspectedText}`);
      }
      const classification = classifyUpstream(result.status, errorPayload);
      let cooldownUntil = null;
      let cooldownReason = null;
      if (trackUsage && classification === "daily_quota") {
        cooldownUntil = nextPacificReset();
        cooldownReason = "daily_quota";
        log("warn", "Gemini", `[${short}] key #${selected.id} hit daily quota on ${modelName}; cooldown until Pacific midnight`);
        mark("cooldown", `key #${selected.id} benched until Pacific midnight (daily_quota)`);
      } else if (trackUsage && (classification === "transient" || classification === "invalid_key")) {
        const reason = classification === "invalid_key" ? "invalid_key" : (hasQuotaDetails(errorPayload) ? "high_demand" : "capacity");
        cooldownUntil = Date.now() + TRANSIENT_COOLDOWN_SECONDS * 1000;
        cooldownReason = reason;
        log("warn", "Gemini", `[${short}] key #${selected.id} got ${result.status} (${classification}/${reason}) on ${modelName}; cooldown ${TRANSIENT_COOLDOWN_SECONDS}s`);
        mark("cooldown", `key #${selected.id} benched ${TRANSIENT_COOLDOWN_SECONDS}s (${reason})`);
      }
      mark("relay", `relaying Google's response as-is to the client (status ${result.status})`);
      try {
        db.exec("BEGIN");
        if (trackUsage) prep("INSERT INTO usage (created_at,model,client_key_id,gemini_key_id,outcome,ok,status,error_code,latency_ms) VALUES (?,?,?,?,?,?,?,?,?)")
          .run(Date.now(), modelName, clientKey.id, selected.id, ok ? "success" : "failed", ok ? 1 : 0, result.status, ok ? null : (code || `HTTP_${result.status}`), result.latencyMs);
        if (cooldownUntil !== null) prep("INSERT INTO model_key_state (model,key_id,cooldown_until,cooldown_reason) VALUES (?,?,?,?) ON CONFLICT(model,key_id) DO UPDATE SET cooldown_until=excluded.cooldown_until,cooldown_reason=excluded.cooldown_reason")
          .run(modelName, selected.id, cooldownUntil, cooldownReason);
        prep("INSERT INTO request_logs (created_at,model,key_id,key_label,key_masked,status,outcome,error_code,attempt,trace_id,events,request_body,response_body) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
          .run(Date.now(), modelName, selected.id, selected.label, maskKey(selected.api_key),
            result.status,
            ok ? "success" : "failed",
            code ? maskSecrets(String(code)) : null, 1, traceId,
            secureClip(JSON.stringify(events)),
            secureClip(body), secureClip(inspectedBody));
        db.exec("COMMIT");
      } catch (txError) {
        try { db.exec("ROLLBACK"); } catch {}
        log("error", "Log", `failed to persist request bookkeeping: ${txError.message}`);
      }
      return returnUpstream(response, result, request);
    } catch (error) {
      log("warn", "Gemini", `[${short}] key #${selected.id} transport failure on ${modelName}: ${error.message}`);
      mark("transport", `key #${selected.id} transport failure after ${Date.now() - callStartedAt}ms: ${error.message}`);
      if (response.writableEnded || response.destroyed || error.message === "Client disconnected") {
        mark("abort", "client disconnected during the request");
        recordLog({
          model: modelName, traceId, events, attempt: 1,
          keyId: selected.id, keyLabel: selected.label, keyMasked: maskKey(selected.api_key),
          status: null, outcome: "aborted", errorCode: `transport: ${error.message}`.slice(0, 160), requestBody: body
        });
        return;
      }
      if (trackUsage) setCooldown(modelName, selected.id, TRANSIENT_COOLDOWN_SECONDS, "upstream_error");
      mark("cooldown", `key #${selected.id} benched ${TRANSIENT_COOLDOWN_SECONDS}s (upstream_error)`);
    } finally {
      releasePending(reservation);
    }
    log("error", "Gemini", `[${short}] ${modelName}: no upstream response`);
    mark("fail", "Google did not respond; proxy generated a 502");
    if (trackUsage) recordUsageRow(modelName, clientKey?.id, selected?.id, "failed", false, 502, "NO_UPSTREAM_RESPONSE");
    recordLog({ model: modelName, traceId, events, status: 502, outcome: "failed", errorCode: "NO_UPSTREAM_RESPONSE", attempt: 1, requestBody: body });
    return json(response, 502, { error: { code: 502, status: "BAD_GATEWAY", message: "Gemini did not respond" } });
  }


  return { handleGeminiPassthrough, handleModelsList, forwardToGemini };
}

module.exports = { createGeminiProxy };
