# AI Studio Proxy

A self-hosted proxy that lets you use **multiple Google Gemini API keys through one endpoint and one client key**.

The proxy routes requests between your Gemini API keys and balances usage **per model**, following Google's per-model usage limits.

```text
Your App
   ↓
AI Studio Proxy
   ↓
Multiple Gemini API Keys
   ↓
Google Gemini API
```

## Quick Start

### Docker Compose

```bash
mkdir ai-studio-proxy && cd ai-studio-proxy

curl -fsSL -o docker-compose.yml \
  https://raw.githubusercontent.com/muhammad-sho/ai_studio_proxy/main/docker-compose.yml

docker compose up -d
```

The Compose file works by itself and stores data in `./volumes`.

### Docker CLI

```bash
docker run -d \
  --name ai-studio-proxy \
  -p 9009:9009 \
  -p 9008:9008 \
  -v ./data:/data \
  ghcr.io/muhammad-sho/ai-studio-proxy:latest
```

Then open:

```text
http://YOUR_SERVER_IP:9009
```

The dashboard uses port 9009 and the Gemini-compatible proxy API uses port 9008.

If you forget the dashboard password, open the reset link on the sign-in page. Requesting a reset writes a one-time, 15-minute recovery code to the local service logs; enter that code to set a confirmed new password without email or another external service.

Add your Gemini API keys and create a client key.

That's it.

For internet-facing deployments, complete setup before exposing the ports (or set `SETUP_TOKEN` before starting) and terminate TLS at a reverse proxy. See the [deployment guide](docs/DEPLOYMENT.md) for TLS, backup, and upgrade guidance.

### Configuration

The service reads optional environment variables at startup, including `ADMIN_PORT`, `API_PORT`, `DB_PATH`, `CORS_ORIGIN`, `TRUST_PROXY`, `DEBUG`, `REQUEST_TIMEOUT_MS`, `MAX_BODY_BYTES`, `MAX_RESPONSE_BYTES`, `REMEMBER_ME_TTL_MS`, `LOG_BODY_MAX_BYTES`, `MAX_LOG_ENTRIES`, and `SETUP_TOKEN`. Set them in the container or Compose environment before starting. The service does not load `.env` files itself.

---

## Use It Like the Gemini API

Everything stays the same.

Just change the **URL**:

```text
https://generativelanguage.googleapis.com
```

to:

```text
http://YOUR_SERVER_IP:9008
```

Put your **client key** in the **same `x-goog-api-key` header** Google uses.

### Before

```bash
curl https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent \
  -H "x-goog-api-key: YOUR_GOOGLE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"parts":[{"text":"Hello"}]}]}'
```

### After

```bash
curl http://YOUR_SERVER_IP:9008/v1beta/models/gemini-2.5-flash:generateContent \
  -H "x-goog-api-key: YOUR_CLIENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"parts":[{"text":"Hello"}]}]}'
```

Only the URL and the key value change — the request format stays identical to Google's.

Model discovery requests (`GET /v1/models`, `/v1beta/models`, or `/v1alpha/models`) are forwarded live to Google, so the list is current when your client asks for it. They are not cached, load-balanced, or counted as model inference usage.

Your application uses **one endpoint and one client key**, while the proxy routes requests across your Gemini API keys.

### OpenAI SDK compatibility

Use the OpenAI SDK with the same proxy client key and this base URL:

```js
const client = new OpenAI({
  apiKey: "YOUR_CLIENT_KEY",
  baseURL: "http://YOUR_SERVER_IP:9008/v1beta/openai/",
});
```

OpenAI-compatible HTTP requests use `Authorization: Bearer YOUR_CLIENT_KEY`. The proxy replaces it with the selected Gemini key in the same format, while preserving the method, query, and body. Explicit `/v*/openai/` routes keep their path; standard `/v1/...` aliases are mapped to Google's compatibility path. Gemini Live WebSockets under `/ws/` are transparently relayed with the same proxy-client authentication and selected Gemini key; `access_token` or `Authorization: Token` for constrained Live sessions is preserved.

For clients that build the standard OpenAI paths directly under `/v1/`, the proxy also accepts `/v1/chat/completions`, `/v1/embeddings`, `/v1/images/generations`, supported audio/file/batch paths, and Bearer-authenticated `/v1/models`. These aliases are mapped to Google's `/v1beta/openai/` routes. Native Gemini requests using `x-goog-api-key` keep their original paths.

---

## Key Selection

For each model, ready keys are preferred over keys in cooldown. Among ready keys, the proxy selects the key with the **lowest successful request count for that model today plus in-flight requests**, breaking ties by key ID. If every key is cooling down, the key whose cooldown expires soonest is selected. No retry or fallback occurs if that key fails.

This balances usage across your keys.

### Cooldowns

* **401 / Google-reported invalid key / 408 / 429 / 500 / 502 / 503 / 504 and network failures:** key is paused for 60 seconds
* **Daily quota exceeded:** key is paused until midnight Pacific

Usage is counted **per model**, matching Google's model-specific usage limits.

---

## Dashboard

Open:

```text
http://YOUR_SERVER_IP:9009
```

The dashboard lets you:

* Manage Gemini API keys
* Create client keys
* View usage
* View cooldowns
* View request logs
* View statistics

---

## Repository

[GitHub Repository](https://github.com/muhammad-sho/ai_studio_proxy)

