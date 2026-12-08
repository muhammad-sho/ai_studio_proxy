function createRequestHandler({
  crypto, db, prep, log, dbg, maskKey, json, securityHeaders, readBody,
  MAX_BODY_BYTES, SESSION_TTL_MS, REMEMBER_ME_TTL_MS, SETUP_TOKEN = "",
  parseApiRoute, parseUploadRoute,
  dashboardSessionValid, csrfValid, localKeyIsValid, clientAddress, rateLimited,
  reserveLoginAttempt, completeLoginAttempt, cancelLoginAttempt,
  passwordDigest, passwordValid, createPasswordResetCode, passwordResetCodeActive, storePasswordResetCode,
  passwordResetCodeValid, consumePasswordResetCode, recordLoginFailure, clearLoginFailures,
  recordLog, hasAdmin, createSession, destroySession, destroyAllSessions,
  cookieValue, rememberMeRequested, createRememberToken, rememberUserIdForToken,
  destroyRememberToken, destroyRememberTokensForUser,
  COOKIE_SESSION, COOKIE_CSRF, COOKIE_REMEMBER, hashValue, invalidateSecretMaskCache,
  accessPage, sendDashboard, serveDashboardAsset,
  handleGeminiPassthrough, handleModelsList,
  usageStats, routingBalanceScore, pacificDayStart, pacificMonthRange, pacificMonthString, laDayStartUtcOfDaysAgo, pacificDateStart, pacificDateEnd,
}) {
  const allowedLabelTables = new Set(["client_keys", "api_keys"]);

  function constantTimeEqual(left, right) {
    const a = Buffer.from(String(left));
    const b = Buffer.from(String(right));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function nextAutoLabel(table, prefix) {
    if (!allowedLabelTables.has(table)) throw new Error("invalid table for auto-label");
    let max = 0;
    for (const row of db.prepare(`SELECT label FROM ${table}`).all()) {
      const match = String(row.label).match(`^${prefix}(\\d+)$`);
      if (match) max = Math.max(max, Number(match[1]));
    }
    return `${prefix}${max + 1}`;
  }

  async function readJsonObject(request, response, errorMessage = "Invalid JSON") {
    try {
      const parsed = JSON.parse((await readBody(request)).toString());
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected a JSON object");
      return parsed;
    } catch {
      json(response, 400, { error: errorMessage });
      return null;
    }
  }

  function createClientKey(label) {
    const value = crypto.randomBytes(32).toString("base64url");
    db.prepare("INSERT INTO client_keys (label,key_hash,key_prefix,key_text,created_at) VALUES (?,?,?,?,?)")
      .run(label, hashValue(value), `${value.slice(0, 8)}...`, value, Date.now());
    invalidateSecretMaskCache();
    return value;
  }

  function requestIsSecure(request) {
    return request.headers["x-forwarded-proto"] === "https" || Boolean(request.socket && request.socket.encrypted);
  }

  function rememberCookieValue(rememberToken, secure) {
    return `${COOKIE_REMEMBER}=${rememberToken}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${Math.floor(REMEMBER_ME_TTL_MS / 1000)}${secure}`;
  }

  // Persistent "remember me" sign-in: a valid remember cookie mints a fresh
  // short-lived dashboard session. The remember token itself is stable for its
  // 30-day lifetime (no per-request rotation) so parallel asset loads after a
  // session expiry cannot race each other. Tokens are 256-bit random values
  // stored hashed, HttpOnly + SameSite=Strict (+ Secure on HTTPS).
  function tryRememberLogin(request, response) {
    if (dashboardSessionValid(request)) return true;
    let presented = null;
    try { presented = cookieValue(request, COOKIE_REMEMBER); } catch { return false; }
    if (!presented) return false;
    const userId = rememberUserIdForToken(presented);
    if (!userId) {
      try {
        response.setHeader("Set-Cookie",
          `${COOKIE_REMEMBER}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${requestIsSecure(request) ? "; Secure" : ""}`);
      } catch {}
      return false;
    }
    const { token, csrfToken } = createSession();
    const secure = requestIsSecure(request) ? "; Secure" : "";
    try {
      response.setHeader("Set-Cookie", [
        `${COOKIE_SESSION}=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
        `${COOKIE_CSRF}=${csrfToken}; Path=/; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
      ]);
    } catch {}
    try {
      const originalCookie = String((request.headers || {}).cookie || "");
      const retained = originalCookie.split(";").map((part) => part.trim()).filter((part) => {
        const separator = part.indexOf("=");
        const name = (separator === -1 ? part : part.slice(0, separator)).trim();
        return name !== COOKIE_SESSION && name !== COOKIE_CSRF;
      });
      request.headers.cookie = [...retained, `${COOKIE_SESSION}=${token}`, `${COOKIE_CSRF}=${csrfToken}`].join("; ");
    } catch {}
    log("info", "Auth", `remembered session restored for user #${userId} from ${clientAddress(request)} (session expires in ${SESSION_TTL_MS / 3600000}h)`);
    return true;
  }

  async function handleRequest(request, response) {
    securityHeaders(response);
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    if (Number(request.headers["content-length"] || 0) > MAX_BODY_BYTES) {
      json(response, 413, { error: "Request body is too large" });
      request.resume();
      return;
    }
    if (url.pathname === "/health") return json(response, 200, { ok: true });
    const uploadRoute = parseUploadRoute(url.pathname);
    const apiRoute = parseApiRoute(url.pathname);
    if (request.method === "OPTIONS") {
      const proxyRequestRoute = Boolean(uploadRoute || apiRoute);
      const preflight = Boolean(request.headers["access-control-request-method"]);
      if (!proxyRequestRoute || preflight) {
        response.writeHead(204);
        return response.end();
      }
    }
    if (uploadRoute) {
      return handleGeminiPassthrough(request, response, null, null);
    }
    if (apiRoute && apiRoute.subpath === "/models" && request.method === "GET") {
      if (!localKeyIsValid(request)) {
        const address = clientAddress(request);
        const traceId = crypto.randomUUID();
        log("warn", "Auth", `rejected ${request.method} ${url.pathname}: invalid client key from ${address}`);
        recordLog({
          model: "[metadata]",
          traceId,
          status: 401,
          outcome: "rejected",
          errorCode: "INVALID_CLIENT_KEY",
          events: [
            { t: 0, type: "receive", detail: `${request.method} ${url.pathname} from ${address}` },
            { t: 0, type: "reject", detail: "invalid client API key" },
          ],
        });
        return json(response, 401, { error: { code: 401, status: "UNAUTHENTICATED", message: "Invalid proxy API key" } });
      }
      return handleModelsList(request, response);
    }
    if (url.pathname === "/" && request.method === "GET") {
      if (!hasAdmin()) { response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return response.end(accessPage("setup.html")); }
      if (!dashboardSessionValid(request) && !tryRememberLogin(request, response)) {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return response.end(accessPage("signin.html"));
      }
      return sendDashboard(request, response);
    }
    if (url.pathname === "/reset-password" && request.method === "GET") {
      if (!hasAdmin()) { response.writeHead(303, { Location: "/" }); return response.end(); }
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return response.end(accessPage("reset-password.html"));
    }
    if (url.pathname === "/dashboard.css" || url.pathname === "/dashboard.js" || url.pathname.startsWith("/panels/")) {
      if (!dashboardSessionValid(request) && !tryRememberLogin(request, response)) return json(response, 401, { error: "Dashboard login required" });
      return serveDashboardAsset(request, response, url.pathname);
    }
    if (url.pathname === "/api/setup" && request.method === "POST") {
      if (hasAdmin()) return json(response, 409, { error: "Setup is already complete" });
      const address = clientAddress(request);
      if (!reserveLoginAttempt(address)) return json(response, 429, { error: "Too many setup attempts" });
      let outcome = "cancelled";
      try {
        const body = await readJsonObject(request, response);
        if (!body) return;
        if (SETUP_TOKEN) {
          const presentedSetupToken = request.headers["x-setup-token"] || body.setupToken || "";
          if (!constantTimeEqual(presentedSetupToken, SETUP_TOKEN)) {
            outcome = "failed";
            return json(response, 403, { error: "Valid setup token required" });
          }
        }
        if (!/^[a-zA-Z0-9_.-]{3,64}$/.test(String(body.username || ""))) return json(response, 400, { error: "Username must be 3-64 letters, numbers, _, ., or -" });
        if (String(body.password || "").length < 8) return json(response, 400, { error: "Password must be at least 8 characters" });
        if (String(body.passwordConfirmation || "") !== String(body.password || "")) return json(response, 400, { error: "Password confirmation does not match" });
        const salt = crypto.randomBytes(16).toString("hex");
        const passwordHash = await passwordDigest(String(body.password), salt);
        try {
          db.exec("BEGIN IMMEDIATE");
          if (hasAdmin()) { db.exec("ROLLBACK"); return json(response, 409, { error: "Setup is already complete" }); }
          db.prepare("INSERT INTO admin_users (username,password_hash,password_salt,created_at) VALUES (?,?,?,?)").run(String(body.username), passwordHash, salt, Date.now());
          db.exec("COMMIT");
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch {}
          if (String(error.code || "").includes("CONSTRAINT")) return json(response, 409, { error: "Setup is already complete" });
          throw error;
        }
        outcome = "success";
        return json(response, 201, { ok: true });
      } finally {
        if (outcome === "success") completeLoginAttempt(address, true);
        else if (outcome === "failed") completeLoginAttempt(address, false);
        else cancelLoginAttempt(address);
      }
    }
    if (url.pathname === "/api/password-reset-code" && request.method === "POST") {
      const address = clientAddress(request);
      if (rateLimited(address)) return json(response, 429, { error: "Too many recovery attempts; try again later" });
      const body = await readJsonObject(request, response);
      if (!body) return;
      const username = String(body.username || "");
      const user = /^[a-zA-Z0-9_.-]{3,64}$/.test(username)
        ? db.prepare("SELECT id FROM admin_users WHERE username = ?").get(username) : null;
      if (!user) {
        await passwordDigest("not-a-real-reset-code", "00000000000000000000000000000000");
        recordLoginFailure(address);
        return json(response, 202, { ok: true });
      }

      let resetCode = null;
      if (!passwordResetCodeActive()) {
        resetCode = await createPasswordResetCode();
        try {
          db.exec("BEGIN IMMEDIATE");
          if (!passwordResetCodeActive()) storePasswordResetCode(resetCode);
          else resetCode = null;
          db.exec("COMMIT");
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch {}
          throw error;
        }
      }
      if (resetCode) log("warn", "Auth", `Password reset code for '${username}': ${resetCode.code}. It expires in 15 minutes.`);
      return json(response, 202, { ok: true });
    }
    if (url.pathname === "/api/reset-password" && request.method === "POST") {
      const address = clientAddress(request);
      if (rateLimited(address)) return json(response, 429, { error: "Too many recovery attempts; try again later" });
      const body = await readJsonObject(request, response);
      if (!body) return;
      const username = String(body.username || "");
      const password = String(body.password || "");
      if (password.length < 8) return json(response, 400, { error: "Password must be at least 8 characters" });
      if (String(body.passwordConfirmation || "") !== password) return json(response, 400, { error: "Password confirmation does not match" });

      const user = /^[a-zA-Z0-9_.-]{3,64}$/.test(username)
        ? db.prepare("SELECT * FROM admin_users WHERE username = ?").get(username) : null;
      const resetCode = await passwordResetCodeValid(body.recoveryCode);
      if (!user) {
        await passwordValid(password, { password_salt: "00000000000000000000000000000000", password_hash: "00".repeat(64) });
      }
      if (!user || !resetCode) {
        recordLoginFailure(address);
        log("warn", "Auth", `failed local password recovery from ${address}`);
        return json(response, 401, { error: "Invalid username or recovery code" });
      }

      const passwordSalt = crypto.randomBytes(16).toString("hex");
      const passwordHash = await passwordDigest(password, passwordSalt);
      try {
        db.exec("BEGIN IMMEDIATE");
        if (!consumePasswordResetCode(resetCode)) {
          db.exec("ROLLBACK");
          recordLoginFailure(address);
          return json(response, 401, { error: "Invalid username or recovery code" });
        }
        db.prepare("UPDATE admin_users SET password_hash=?, password_salt=? WHERE id=?").run(passwordHash, passwordSalt, user.id);
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch {}
        throw error;
      }
      destroyAllSessions();
      destroyRememberTokensForUser(user.id);
      clearLoginFailures(address);
      log("info", "Auth", `administrator password reset from ${address}; all dashboard sessions were signed out`);
      return json(response, 200, { ok: true });
    }
    if (url.pathname === "/login" && request.method === "POST") {
      const address = clientAddress(request);
      if (!reserveLoginAttempt(address)) {
        log("warn", "Auth", `login rate-limited from ${address}`);
        return json(response, 429, { error: "Too many login attempts; try again later" });
      }
      let outcome = "cancelled";
      try {
        let raw;
        try { raw = (await readBody(request)).toString(); } catch { return json(response, 400, { error: "Invalid request" }); }
        const body = Object.fromEntries(new URLSearchParams(raw));
        const username = String(body.username || "");
        let user = username ? db.prepare("SELECT * FROM admin_users WHERE username = ?").get(username) : null;
        if (!user) {
          // burn comparable CPU so unknown usernames are not distinguishable by response time
          await passwordValid(String(body.password || ""), { password_salt: "00000000000000000000000000000000", password_hash: "00".repeat(64) });
        }
        if (!user || !(await passwordValid(String(body.password || ""), user))) {
          outcome = "failed";
          log("warn", "Auth", `failed login for username '${username || "(empty)"}' from ${address}`);
          return json(response, 401, { error: "Invalid username or password" });
        }
        outcome = "success";
        const { token, csrfToken } = createSession();
        const rememberRequested = rememberMeRequested(body.rememberMe ?? body.remember_me ?? body.remember);
        const secure = requestIsSecure(request) ? "; Secure" : "";
        const cookies = [
          `${COOKIE_SESSION}=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
          `${COOKIE_CSRF}=${csrfToken}; Path=/; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
        ];
        if (rememberRequested) {
          const { token: rememberToken } = createRememberToken(user.id);
          cookies.push(rememberCookieValue(rememberToken, secure));
          log("info", "Auth", `user '${username}' logged in from ${address} with remember-me (session expires in ${SESSION_TTL_MS / 3600000}h, remembered for ${Math.round(REMEMBER_ME_TTL_MS / 86400000)}d)`);
        } else {
          const stale = (() => { try { return cookieValue(request, COOKIE_REMEMBER); } catch { return null; } })();
          if (stale) {
            destroyRememberToken(stale);
            cookies.push(`${COOKIE_REMEMBER}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${secure}`);
          }
          log("info", "Auth", `user '${username}' logged in from ${address} (session expires in ${SESSION_TTL_MS / 3600000}h)`);
        }
        response.writeHead(302, { Location: "/", "Cache-Control": "no-store", "Set-Cookie": cookies }); return response.end();
      } finally {
        if (outcome === "success") completeLoginAttempt(address, true);
        else if (outcome === "failed") completeLoginAttempt(address, false);
        else cancelLoginAttempt(address);
      }
    }
    if (url.pathname === "/logout" && request.method === "POST") {
      if (!csrfValid(request)) return json(response, 403, { error: "Invalid CSRF token" });
      const presented = (() => { try { return cookieValue(request, COOKIE_REMEMBER); } catch { return null; } })();
      if (presented) destroyRememberToken(presented);
      destroySession(request);
      log("info", "Auth", `user logged out`);
      const logoutSecure = requestIsSecure(request) ? "; Secure" : "";
      response.writeHead(303, { Location: "/", "Cache-Control": "no-store", "Set-Cookie": [`${COOKIE_SESSION}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${logoutSecure}`, `${COOKIE_CSRF}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${logoutSecure}`, `${COOKIE_REMEMBER}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${logoutSecure}`] });
      return response.end();
    }
    if (url.pathname.startsWith("/api/admin") && !dashboardSessionValid(request) && !tryRememberLogin(request, response)) {
      if (!url.pathname.startsWith("/api/admin/state")) log("warn", "Auth", `rejected ${request.method} ${url.pathname}: no valid dashboard session`);
      return json(response, 401, { error: "Dashboard login required" });
    }
    if (url.pathname.startsWith("/api/admin") && request.method !== "GET" && !csrfValid(request)) {
      log("warn", "Auth", `rejected ${request.method} ${url.pathname}: invalid CSRF token`);
      return json(response, 403, { error: "Invalid CSRF token" });
    }
    if (url.pathname === "/api/admin/state" && request.method === "GET") {
      const keys = prep("SELECT id,label,CASE WHEN length(api_key)>12 THEN substr(api_key,1,6)||'...' ELSE '***' END AS masked FROM api_keys ORDER BY id").all();
      const clientKeys = prep("SELECT id,label,key_prefix AS masked FROM client_keys ORDER BY id").all();
      const usage = usageStats();
      const balanceScore = routingBalanceScore(usage, keys);
      const cooldowns = prep("SELECT s.model, s.key_id AS keyId, k.label, CASE WHEN length(k.api_key)>12 THEN substr(k.api_key,1,6)||'...' ELSE '***' END AS masked, s.cooldown_until AS until, s.cooldown_reason AS reason FROM model_key_state s JOIN api_keys k ON k.id = s.key_id WHERE s.cooldown_until > ? ORDER BY s.cooldown_until").all(Date.now());
      return json(response, 200, { keys, clientKeys, usage, balanceScore, resetAt: new Date(pacificDayStart()).toISOString(), resetTimezone: "America/Los_Angeles", modelsCheckedAt: null, models: [], cooldowns });
    }
    if (url.pathname === "/api/admin/cooldowns/clear" && request.method === "POST") {
      const cleared = db.prepare("DELETE FROM model_key_state").run().changes;
      log("info", "Admin", `cleared all model/key cooldowns (${cleared} row(s))`);
      return json(response, 200, { ok: true, cleared });
    }
    if (url.pathname === "/api/admin/logs" && request.method === "DELETE") {
      const body = await readJsonObject(request, response, "Confirmation required");
      if (!body) return;
      if (body.confirm !== "DELETE LOGS") return json(response, 400, { error: "Confirmation required" });
      const deleted = db.prepare("DELETE FROM request_logs").run().changes;
      log("warn", "Admin", `deleted ${deleted} request log entr${deleted === 1 ? "y" : "ies"}`);
      return json(response, 200, { ok: true, deleted });
    }
    if (url.pathname === "/api/admin/logs" && request.method === "GET") {
      const model = (url.searchParams.get("model") || "").trim();
      const outcome = (url.searchParams.get("outcome") || "").trim();
      const q = (url.searchParams.get("q") || "").trim();
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
      const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
      const where = [];
      const params = [];
      if (model) { where.push("model = ?"); params.push(model); }
      if (outcome) { where.push("outcome = ?"); params.push(outcome); }
      if (q) { where.push("(model LIKE ? ESCAPE '\\' OR IFNULL(key_label,'') LIKE ? ESCAPE '\\' OR IFNULL(error_code,'') LIKE ? ESCAPE '\\' OR IFNULL(CAST(status AS TEXT),'') LIKE ? ESCAPE '\\')"); const like = `%${q.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`; params.push(like, like, like, like); }
      const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
      const logs = db.prepare(`SELECT id, created_at, model, key_label, key_masked, status, outcome, error_code, attempt, trace_id FROM request_logs${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
      const total = db.prepare(`SELECT COUNT(*) AS c FROM request_logs${whereSql}`).get(...params).c;
      const logModels = db.prepare("SELECT DISTINCT model FROM request_logs ORDER BY model").all().map(r => r.model);
      return json(response, 200, { logs, total, limit, offset, models: logModels });
    }
    const logMatch = url.pathname.match(/^\/api\/admin\/logs\/(\d+)$/);
    if (logMatch && request.method === "GET") {
      const entry = db.prepare("SELECT * FROM request_logs WHERE id = ?").get(Number(logMatch[1]));
      if (!entry) return json(response, 404, { error: "Log entry not found" });
      return json(response, 200, entry);
    }
    if (url.pathname === "/api/admin/usage" && request.method === "DELETE") {
      const body = await readJsonObject(request, response, "Confirmation required");
      if (!body) return;
      if (body.confirm !== "DELETE USAGE") return json(response, 400, { error: "Confirmation required" });
      const deleted = db.prepare("DELETE FROM usage").run().changes;
      log("warn", "Admin", `deleted ${deleted} usage entr${deleted === 1 ? "y" : "ies"}`);
      return json(response, 200, { ok: true, deleted });
    }
    if (url.pathname === "/api/admin/usage" && request.method === "GET") {
      const allowedPeriods = new Set(["today", "7d", "30d", "month", "all"]);
      let period = url.searchParams.get("period") || "30d";
      const monthParam = url.searchParams.get("month") || "";
      const fromParam = (url.searchParams.get("from") || "").trim();
      const fromStart = pacificDateStart(fromParam);
      const toParam = (url.searchParams.get("to") || "").trim();
      const toEnd = pacificDateEnd(toParam);
      if (!allowedPeriods.has(period)) period = "30d";
      let start = 0;
      let end = Number.MAX_SAFE_INTEGER;
      let scope;
      if (fromStart || toEnd) {
        if (fromStart) start = fromStart;
        if (toEnd) end = toEnd;
        scope = fromStart && toEnd
          ? `${fromParam} to ${toParam} (Pacific)`
          : fromStart ? `since ${fromParam} (Pacific)` : `through ${toParam} (Pacific)`;
      } else if (/^\d{4}-(0[1-9]|1[0-2])$/.test(monthParam)) {
        [start, end] = pacificMonthRange(monthParam);
        scope = `month ${monthParam}`;
      } else if (period === "month") {
        [start, end] = pacificMonthRange(pacificMonthString());
        scope = `month ${pacificMonthString()}`;
      } else if (period === "today") {
        start = pacificDayStart();
        scope = "today (Pacific)";
      } else if (period === "7d") {
        start = laDayStartUtcOfDaysAgo(7);
        scope = "last 7 days";
      } else if (period === "30d") {
        start = laDayStartUtcOfDaysAgo(30);
        scope = "last 30 days";
      } else {
        scope = "all time";
      }
      const view = new Set(["all", "clients", "gemini", "statistics"]).has(url.searchParams.get("view"))
        ? url.searchParams.get("view") : "all";
      const payload = { period: scope };
      if (view === "all" || view === "clients") {
        payload.clients = prep(`SELECT u.client_key_id AS id, COALESCE(k.label, '(deleted #' || u.client_key_id || ')') AS label,
            COUNT(*) AS total, SUM(u.ok) AS success, COUNT(*) - SUM(u.ok) AS failed
          FROM usage u LEFT JOIN client_keys k ON k.id = u.client_key_id
          WHERE u.created_at >= ? AND u.created_at < ? GROUP BY u.client_key_id ORDER BY total DESC`).all(start, end);
        payload.matrix_client = prep(`SELECT COALESCE(k.label, '(deleted #' || u.client_key_id || ')') AS label,
            u.model AS model, COUNT(*) AS total
          FROM usage u LEFT JOIN client_keys k ON k.id = u.client_key_id
          WHERE u.created_at >= ? AND u.created_at < ? GROUP BY u.client_key_id, u.model ORDER BY total DESC`).all(start, end);
      }
      if (view === "all" || view === "gemini") {
        payload.keys = prep(`SELECT u.gemini_key_id AS id, COALESCE(k.label, '(deleted #' || u.gemini_key_id || ')') AS label,
            COUNT(*) AS total, SUM(u.ok) AS success, COUNT(*) - SUM(u.ok) AS failed
          FROM usage u LEFT JOIN api_keys k ON k.id = u.gemini_key_id
          WHERE u.created_at >= ? AND u.created_at < ? GROUP BY u.gemini_key_id ORDER BY total DESC`).all(start, end);
        payload.matrix_gemini = prep(`SELECT COALESCE(k.label, '(deleted #' || u.gemini_key_id || ')') AS label,
            u.model AS model, COUNT(*) AS total
          FROM usage u LEFT JOIN api_keys k ON k.id = u.gemini_key_id
          WHERE u.created_at >= ? AND u.created_at < ? GROUP BY u.gemini_key_id, u.model ORDER BY total DESC`).all(start, end);
      }
      if (view === "all" || view === "statistics") {
        payload.models = prep(`SELECT model, COUNT(*) AS total, SUM(ok) AS success, COUNT(*) - SUM(ok) AS failed,
            ROUND(AVG(latency_ms)) AS average_latency_ms
          FROM usage WHERE created_at >= ? AND created_at < ? GROUP BY model ORDER BY total DESC`).all(start, end);
        payload.failures_model = prep(`SELECT model, IFNULL(error_code, 'unknown') AS code, COUNT(*) AS n
          FROM usage WHERE ok = 0 AND created_at >= ? AND created_at < ? GROUP BY model, error_code ORDER BY n DESC`).all(start, end);
      }
      return json(response, 200, payload);
    }

    if (url.pathname === "/api/admin/client-keys" && request.method === "POST") {
      const body = await readJsonObject(request, response);
      if (!body) return;
      const label = String(body.label || "").trim() || nextAutoLabel("client_keys", "Client");
      const clientApiKey = createClientKey(label);
      log("info", "Admin", `client key created: '${label}' ${maskKey(clientApiKey)}`);
      return json(response, 201, { ok: true, clientApiKey });
    }
    const clientKeyMatch = url.pathname.match(/^\/api\/admin\/client-keys\/(\d+)$/);
    if (clientKeyMatch && request.method === "PATCH") {
      const keyId = Number(clientKeyMatch[1]);
      const body = await readJsonObject(request, response);
      if (!body) return;
      const existing = db.prepare("SELECT * FROM client_keys WHERE id=?").get(keyId);
      if (!existing) return json(response, 404, { error: "Client key not found" });
      let newKey = null;
      if (body.key !== undefined && typeof body.key !== "string") return json(response, 400, { error: "Key trigger must be a string" });
      const regenKey = body.key !== undefined && body.key.trim() !== "";
      const labelProvided = body.label !== undefined;
      let label = "";
      if (labelProvided) {
        if (typeof body.label !== "string") return json(response, 400, { error: "Label must be a string" });
        label = body.label.trim();
        if (!label) return json(response, 400, { error: "Label cannot be empty" });
      }
      if (regenKey) newKey = crypto.randomBytes(32).toString("base64url");
      db.exec("BEGIN IMMEDIATE");
      try {
        if (regenKey) {
          db.prepare("UPDATE client_keys SET key_hash=?, key_prefix=?, key_text=? WHERE id=?")
            .run(hashValue(newKey), `${newKey.slice(0, 8)}...`, newKey, keyId);
        }
        if (labelProvided) db.prepare("UPDATE client_keys SET label=? WHERE id=?").run(label, keyId);
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch {}
        throw error;
      }
      invalidateSecretMaskCache();
      log("info", "Admin", `client key #${keyId}${regenKey ? " regenerated" : " updated"}${labelProvided ? ` (label '${label}')` : ""}`);
      return json(response, 200, { ok: true, clientApiKey: newKey });
    }
    if (clientKeyMatch && request.method === "GET") {
      const row = db.prepare("SELECT label, key_text FROM client_keys WHERE id=?").get(Number(clientKeyMatch[1]));
      if (!row) return json(response, 404, { error: "Client key not found" });
      return json(response, 200, { ok: true, label: row.label, key: row.key_text || null });
    }
    if (clientKeyMatch && request.method === "DELETE") { db.prepare("DELETE FROM client_keys WHERE id=?").run(Number(clientKeyMatch[1])); invalidateSecretMaskCache(); log("info", "Admin", `client key #${clientKeyMatch[1]} deleted`); return json(response, 200, { ok: true }); }
    if (url.pathname === "/api/admin/keys" && request.method === "POST") {
      const body = await readJsonObject(request, response);
      if (!body) return;
      const bulkKeys = Array.isArray(body.keys) ? body.keys : null;
      if (bulkKeys) {
        const results = [];
        const insert = db.prepare("INSERT INTO api_keys (label,api_key,created_at) VALUES (?,?,?)");
        const dupeCheck = db.prepare("SELECT id FROM api_keys WHERE api_key = ?");
        try {
          db.exec("BEGIN IMMEDIATE");
          for (let i = 0; i < bulkKeys.length; i++) {
            const keyValue = String(bulkKeys[i] || "").trim();
            if (!keyValue) { results.push({ key: "(empty)", status: "skipped", error: "empty" }); continue; }
            if (dupeCheck.get(keyValue)) { results.push({ key: maskKey(keyValue), status: "skipped", error: "duplicate" }); continue; }
            const label = nextAutoLabel("api_keys", "Key");
            insert.run(label, keyValue, Date.now());
            results.push({ key: maskKey(keyValue), label, status: "added" });
            log("info", "Admin", `Gemini key added: '${label}' ${maskKey(keyValue)}`);
          }
          db.exec("COMMIT");
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch {}
          throw error;
        }
        invalidateSecretMaskCache();
        const added = results.filter((r) => r.status === "added").length;
        const skipped = results.filter((r) => r.status === "skipped").length;
        return json(response, 201, { ok: true, added, skipped, results });
      }
      const keyValue = String(body.key || "").trim();
      if (!keyValue) return json(response, 400, { error: "API key is required" });
      if (db.prepare("SELECT id FROM api_keys WHERE api_key = ?").get(keyValue)) return json(response, 409, { error: "This API key is already configured" });
      const label = String(body.label || "").trim() || nextAutoLabel("api_keys", "Key");
      db.prepare("INSERT INTO api_keys (label,api_key,created_at) VALUES (?,?,?)").run(label, keyValue, Date.now());
      invalidateSecretMaskCache();
      log("info", "Admin", `Gemini key added: '${label}' ${maskKey(keyValue)}`);
      return json(response, 201, { ok: true });
    }
    const keyMatch = url.pathname.match(/^\/api\/admin\/keys\/(\d+)$/);
    if (keyMatch && request.method === "PATCH") {
      const keyId = Number(keyMatch[1]);
      const body = await readJsonObject(request, response);
      if (!body) return;
      const existing = db.prepare("SELECT * FROM api_keys WHERE id=?").get(keyId);
      if (!existing) return json(response, 404, { error: "Gemini key not found" });
      if (body.key !== undefined && typeof body.key !== "string") return json(response, 400, { error: "Key must be a string" });
      const newValue = body.key === undefined ? "" : body.key.trim();
      const labelProvided = body.label !== undefined;
      let label = "";
      if (labelProvided) {
        if (typeof body.label !== "string") return json(response, 400, { error: "Label must be a string" });
        label = body.label.trim();
        if (!label) return json(response, 400, { error: "Label cannot be empty" });
      }
      let duplicate = false;
      db.exec("BEGIN IMMEDIATE");
      try {
        if (newValue) {
          duplicate = Boolean(db.prepare("SELECT id FROM api_keys WHERE api_key = ? AND id != ?").get(newValue, keyId));
          if (!duplicate) db.prepare("UPDATE api_keys SET api_key=? WHERE id=?").run(newValue, keyId);
        }
        if (labelProvided && !duplicate) db.prepare("UPDATE api_keys SET label=? WHERE id=?").run(label, keyId);
        if (duplicate) db.exec("ROLLBACK");
        else db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch {}
        throw error;
      }
      if (duplicate) return json(response, 409, { error: "This API key is already configured" });
      invalidateSecretMaskCache();
      log("info", "Admin", `Gemini key #${keyId} updated${newValue ? ` (new key ${maskKey(newValue)})` : ""}${labelProvided ? ` (label '${label}')` : ""}`);
      return json(response, 200, { ok: true });
    }
    if (keyMatch && request.method === "DELETE") {
      const keyId = Number(keyMatch[1]);
      const deleted = db.prepare("SELECT label FROM api_keys WHERE id=?").get(keyId);
      try {
        db.exec("BEGIN IMMEDIATE");
        prep("DELETE FROM model_key_state WHERE key_id=?").run(keyId);
        prep("DELETE FROM api_keys WHERE id=?").run(keyId);
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch {}
        throw error;
      }
      invalidateSecretMaskCache();
      log("info", "Admin", `Gemini key #${keyId}${deleted ? ` ('${deleted.label}')` : ""} deleted; historical usage retained`);
      return json(response, 200, { ok: true });
    }
    if (apiRoute) {
      return handleGeminiPassthrough(request, response, apiRoute.model, apiRoute.action);
    }
    dbg("HTTP", `no route matched: ${request.method} ${url.pathname}`);
    return json(response, 404, { error: "Not found" });
  }


  return { handleRequest };
}

module.exports = { createRequestHandler };
