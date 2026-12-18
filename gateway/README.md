# OrbitAi Gateway

OpenAI-compatible API gateway for OrbitAi — **zero dependencies**, Node ≥ 18.

Users create a key, paste two settings into Codex, and your whole model list
appears (`orbit`, `orbit/claude`, `orbit/gemini`, …) with every chat metered
and rate-limited per key.

## Quickstart

```bash
cd gateway

# 1. configure the upstream (any OpenAI-compatible provider)
cp .env.example .env       # then edit: PROVIDER_API_KEY=sk-...

# 2. mint a client key (printed once, only the hash is stored)
node keys.js create my-laptop

# 3. run
PROVIDER_API_KEY=sk-or-... node server.js
# → listening on http://localhost:8787
```

## Endpoints

| Route | Purpose |
|---|---|
| `GET /v1/models` | OpenAI-format list of all Orbit models — **57**: 10 classic aliases + all **47 site-picker models** as `orbit/<slug>` (e.g. `orbit/gpt-6-3-astra`, `orbit/claude-fable-5-2`) |
| `POST /v1/chat/completions` | Authenticated passthrough, SSE streaming supported |
| `POST /v1/keys` | Mint a signed `sk-orbit-…` key (header `x-admin-token`) |
| `GET /v1/images/models` | Image-generation model list (provider passthrough) |
| `POST /v1/images` (+ `/generations`) | Text-to-image, sync — key or free daily trial |
| `GET /v1/videos/models` | Video-generation model list (provider passthrough) |
| `POST /v1/videos` | Submit async video job → `{id, status, polling_url, media_token}` (key or free trial) |
| `GET /v1/videos/:id` | Poll job status until `completed` |
| `GET /v1/videos/:id/content` | Download the generated MP4 |
| `POST /v1/analyze` | Vision chat — `{prompt, images, vendor}` → `{reply, model}` (key or free trial) |
| `GET /health` | Liveness check (`minting: enabled/disabled`) |

**Browser key page:** the site serves `keys/index.html` at `/keys/` — paste
the admin token, click Generate, copy the key + Codex config. Signed keys are
stateless (`sk-orbit-<payload>.<hmac>`, verified with `KEY_SIGNING_SECRET`,
30-day expiry), so minting works on serverless hosts with no database.

Unknown (non-`orbit/...`) model ids pass through untouched, so clients that
send their own default model still work if your provider carries it.

## Key management

```bash
node keys.js create [label]     # mint   → sk-orbit-... (shown once)
node keys.js list               # list   → hash prefix + label
node keys.js revoke <prefix|label>
```

Keys are stored **hashed** (sha256) in `keys.json`, which is git-ignored.
Rate limit: `RATE_LIMIT_RPM` per key (default 30/min).

## Environment

| Var | Default | Meaning |
|---|---|---|
| `PROVIDER_BASE_URL` | `https://openrouter.ai/api/v1` | Any OpenAI-compatible upstream |
| `PROVIDER_API_KEY` | — (required) | Your provider key (server-side secret) |
| `CHAT_BASE_URL` | *(unset = provider)* | Optional **chat lane**: the site's own chat backend (e.g. `https://api.groq.com/openai/v1`). When set, `/v1/chat/completions` + model resolution use it; media/analyze stay on `PROVIDER_*` |
| `CHAT_API_KEY` | *(unset = provider key)* | Key for the chat lane |
| `CHAT_MAX_TOKENS` | `16384` when chat lane on, else off | Clamps `max_tokens`/`max_completion_tokens` before forwarding (Groq rejects higher values) |
| `PORT` | `8787` | Gateway port |
| `RATE_LIMIT_RPM` | `30` | Requests/minute/key |
| `MEDIA_FREE_PER_DAY` | `2` | Anonymous image/video trials per IP per day (0 = key required). Failed generations (upstream 4xx/5xx, e.g. 402 insufficient credits) are **refunded** — failures never eat the quota; our own validation 400s run before the guard and never consume it |
| `KEYS_FILE` | `./keys.json` | Key store location |

## Codex settings

Users paste this into `~/.codex/config.toml`:

```toml
model = "orbit"
model_provider = "orbit"

[model_providers.orbit]
name = "OrbitAi"
base_url = "http://localhost:8787/v1"   # your hosted gateway URL
env_key = "ORBIT_API_KEY"
wire_api = "chat"
```

```bash
export ORBIT_API_KEY=sk-orbit-...        # the key from `node keys.js create`
codex                                     # → orbit models listed, chats routed
```

## Customizing models

Edit `models.json` — each entry maps a public id to whatever your provider
calls it upstream:

```json
{ "id": "orbit/claude", "name": "Claude Sonnet", "upstream": "anthropic/claude-sonnet-4" }
```

Site-picker aliases skip the static `upstream` and use a `vendor` instead —
the gateway resolves it against the provider's **live** `/models` catalog at
request time (6h cache, text-output models only), so aliases never point at
dead slugs:

```json
{ "id": "orbit/gpt-6-3-astra", "name": "GPT 6.3 Astra", "vendor": "openai" }
```

## Deploying

Any always-on Node host works (VPS, Railway, Fly.io, Cloud Run). Keep
`PROVIDER_API_KEY` and `keys.json` as secrets — never commit them.
