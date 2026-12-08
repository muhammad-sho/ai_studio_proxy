# Code map

This repository is intentionally dependency-free. Keep Node.js built-ins, SQLite, the two-port design, and the public API contract.

## Stable runtime map

| Area | Owner | Change it when |
|---|---|---|
| Process startup, port binding, shutdown | `server.js` | Changing how the application starts or stops |
| Runtime defaults, limits, and safe parsing | `lib/config.js` | Changing an internal runtime default or its validation |
| SQLite schema, startup, statement cache | `lib/database.js` | Changing storage setup or fixed SQL ownership |
| HTTP primitives and security headers | `lib/http.js` | Changing JSON responses, headers, body limits, aborted-body handling, or static HTTP behavior |
| Connection-nominated header scrubbing | `lib/hop-by-hop.js` | Changing hop-by-hop header parsing shared by HTTP and WebSocket relays |
| Dashboard login, password recovery, cookies, CSRF, client-key formats, rate limits | `lib/auth.js` | Changing dashboard or proxy authentication |
| Route families and Gemini/OpenAI path parsing | `lib/routing.js` | Changing which port owns a path or credential format |
| Dashboard/admin API endpoints | `lib/admin-routes.js` | Changing setup, password recovery, keys, logs, statistics, or dashboard APIs |
| Usage, key ordering, cooldowns, retention | `lib/usage.js` | Changing quota accounting or key selection |
| Gemini forwarding, uploads, streams, models | `lib/gemini-proxy.js` | Changing upstream pass-through behavior or latency |
| Gemini Live WebSocket relay | `lib/websocket-proxy.js` | Changing `/ws/*` upgrade, credential, or socket relay behavior |
| Dashboard file loading, compression, and revalidation | `lib/dashboard-assets.js` | Changing dashboard static assets or their cache policy |
| Dashboard UI | `dashboard/` | Changing presentation, lazy panel loading, or a panel controller |
| Contract tests | `test/` | Adding a guard for a behavior or forwarding change |

## Module exports

| File | Entry point | Owns |
|---|---|---|
| `server.js` | application bootstrap | Dependency assembly, listeners, shutdown, minute sweep |
| `lib/config.js` | `loadConfig()` | Fixed runtime defaults, limits, and validated integer parsing |
| `lib/database.js` | `createDatabase()` | SQLite instance, schema, prepared-statement cache |
| `lib/http.js` | `createHttpHelpers()` | JSON output, security headers, bounded and abort-safe body reads |
| `lib/hop-by-hop.js` | `connectionTokens()` | Parsing `Connection`-nominated hop-by-hop header names |
| `lib/auth.js` | `createAuth()` | Sessions, password recovery, CSRF, client-key lookup, login throttling |
| `lib/routing.js` | route parsing exports | Path parsing, port-family gate, OpenAI route classification, usage model naming |
| `lib/dashboard-assets.js` | `createDashboardAssets()` | Access pages plus authenticated dashboard assets, gzip, ETags, and private revalidation |
| `lib/usage.js` | `createUsage()` | Pacific periods, selection statistics, cooldowns, retention, masking |
| `lib/gemini-proxy.js` | `createGeminiProxy()` | Upstream forwarding, streaming, uploads, classification, cooldowns, usage/log recording, upload-URL rewriting, and live model discovery |
| `lib/websocket-proxy.js` | `createWebSocketProxy()` | Gemini Live `/ws/*` upgrade authentication, key substitution, and bidirectional raw socket relay |
| `lib/admin-routes.js` | `createRequestHandler()` | Setup, login, dashboard APIs, key CRUD, route dispatch |

Every module is initialized once by `server.js`. Modules receive dependencies as arguments; they must not import the bootstrap file or reach into another module's private state.

Dashboard modules follow the same boundary: `dashboard/pages/` holds setup, sign-in, and password-recovery pages; `dashboard/dashboard.js` owns shell, authentication-aware fetches, navigation, and shared modals; a panel HTML file owns markup; its optional sibling `.js` file owns that panel's lazy controller. Keep a controller loaded only after its panel HTML is present.

## Public contract

- Admin routes stay on `ADMIN_PORT`; Gemini-compatible API, upload, and `/ws/*` WebSocket routes stay on `API_PORT`; `/health` stays on both.
- The standard Compose deployment has fixed ports and a fixed `./volumes` data location. Preserve cookie names, local-storage names, API paths, methods, and response properties.
- Every HTTP proxy request uses exactly one selected Gemini key. Native Gemini routes use `x-goog-api-key`; OpenAI-compatible routes use Bearer authentication. Browser CORS preflight `OPTIONS` is local; explicit `OPTIONS` on proxy routes is forwarded. Do not add retries, fallback attempts, or request/response rewriting beyond rewriting the returned `x-goog-upload-url` origin.
- Usage is retained indefinitely, including after keys are deleted, unless an administrator explicitly deletes usage history. Request logs remain separately retained under their existing policy.
- Dashboard assets and admin endpoints require a valid dashboard session. State-changing admin requests also require CSRF validation.

## Request flow

```text
listener → route-family gate → request handler
  admin: authentication → admin route → SQLite
  api: client-key auth → key selection → Gemini forwarder → success stream or classified error → usage/log recording
```

## Where to debug

| Symptom | Start here | Then check |
|---|---|---|
| Wrong port returns a route | `lib/routing.js` | `test/smoke.test.js` route-family test |
| Dashboard cannot sign in | `lib/auth.js` | setup/login test and cookie names |
| Dashboard tab has stale data | `dashboard/dashboard.js` and `dashboard/panels/` | `lib/admin-routes.js` usage scope |
| Wrong key was selected | `lib/usage.js` | usage/cooldown tests |
| Gemini response differs from upstream | `lib/gemini-proxy.js` | `test/gemini-proxy.test.js` and smoke tests |
| Statistics are missing | `lib/usage.js` | retained-usage test |
| Container starts but app is unavailable | `Dockerfile`, `entrypoint.sh`, `docker-compose.yml` | CI Compose deployment check |

## Refactoring rule

Each extracted module keeps the same inputs and outputs as the corresponding current code. Do not combine an extraction with a behavior change. Add or update a test first, extract one ownership area, then verify the route contract and full test suite before the next area.
