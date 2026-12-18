# Orbit-AI

**OrbitAi** — a self-contained AI assistant web app (dark theme).

**Live site:** https://orbit-ai-jusnies-projects.vercel.app

## Structure

- `index.html` — the website: the complete OrbitAi web app as a single self-contained HTML file (inlined CSS/JS, favicon included). This is what the Vercel deployment serves.
- `gen.js` — **Image & Video studio**: adds SVG-icon Image / Video buttons to the top of the chat type bar. The model picked in the site's own 47-model picker drives generation (vendor-mapped to the provider's media engine: GPT→GPT-Image, Gemini→Veo, default→Seedream/Seedance; non-rendering models fall back with an honest caption). In **chat mode**, asking to "generate an image/video" auto-triggers generation with a live **Generating image… / Generating video…** status (questions are never hijacked), and **attached images are analyzed** ("Analyzing image…") via the gateway's vision route. Works **without any key** for the first `MEDIA_FREE_PER_DAY` (default 2) uses per IP per day — chat-style — then asks for an `sk-orbit` key; results render inline. Chat itself is untouched.
- `IORBIT/` — files from the Android app archive the site was built from. The original web app lives at `IORBIT/assets/www/index.html`; `IORBIT/assets/app_config.json` and `IORBIT/assets/app_icon.png` hold the app config and icon.

## ⚙️ Codex settings (use your models from Codex)

`gateway/` is a zero-dependency **OpenAI-compatible API gateway**: users get an
`sk-orbit-…` key, paste two settings into Codex, and your full model list
(`orbit`, `orbit/claude`, `orbit/gemini`, …) shows up — with per-key auth,
rate limits, and streaming.

**Run it:**

```bash
cd gateway
PROVIDER_API_KEY=sk-or-... node server.js     # provider = OpenRouter by default
node keys.js create my-laptop                  # mint a user key (CLI)
```

**Or generate keys from the browser:** open
`https://orbit-ai-jusnies-projects.vercel.app/keys/` → paste your admin
token → **Generate** → copy the `sk-orbit-…` key and the ready-made Codex
config. Keys are stateless (HMAC-signed), valid 30 days, rate-limited.

**Settings the user pastes into `~/.codex/config.toml`:**

```toml
model = "orbit"
model_provider = "orbit"

[model_providers.orbit]
name = "OrbitAi"
base_url = "http://localhost:8787/v1"   # hosted URL once deployed
env_key = "ORBIT_API_KEY"
wire_api = "chat"
```

All **47 site-picker models** are also available in Codex as `orbit/<slug>` —
e.g. `orbit/gpt-6-3-astra`, `orbit/claude-fable-5-2`, `orbit/gemini-4-carbon`,
`orbit/grok-4-7`, `orbit/glm-5-4`, `orbit/kimi-k3-1-pro`, `orbit/auto`.
Each resolves live to its vendor's current OpenRouter model (never a dead slug).

```bash
export ORBIT_API_KEY=sk-orbit-...        # from: node keys.js create
codex
```

Full docs: [`gateway/README.md`](gateway/README.md).

## Local preview

```bash
python3 -m http.server 8000
# open http://localhost:8000
```
