'use strict';
/**
 * OrbitAi gateway core — exported as a plain (req, res) handler so it runs
 * both standalone (server.js) and as a Vercel serverless function (api/[...slug].js).
 *
 * Routes (an optional leading /api prefix is stripped for Vercel):
 *   GET  /v1/models              -> OpenAI-format model list
 *   POST /v1/chat/completions    -> authenticated passthrough (SSE streaming)
 *   POST /v1/keys                -> mint a new sk-orbit-... key (x-admin-token required)
 *   GET  /v1/images/models       -> image-generation model list (provider passthrough)
 *   POST /v1/images[/generations]-> text-to-image generation (sync)
 *   GET  /v1/videos/models       -> video-generation model list (provider passthrough)
 *   POST /v1/videos              -> submit async video job (returns id + poll path)
 *   GET  /v1/videos/:id          -> poll video job status
 *   GET  /v1/videos/:id/content  -> download generated video bytes
 *   GET  /health
 *
 * Keys come in two flavours, both accepted on every request:
 *   - env/file keys: raw secrets listed in API_KEYS / keys.json (hashed at rest)
 *   - signed keys:   sk-orbit-<payload>.<hmac> — stateless, no storage needed,
 *                    verified with KEY_SIGNING_SECRET, expire after 30 days
 *
 * Media generation is chat-style by default: MEDIA_FREE_PER_DAY (default 2)
 * anonymous trials per IP per UTC day for POST /v1/images and POST /v1/videos.
 * Video submissions return a 24h `media_token` so the browser can poll and
 * download without a key. Model lists are public. Keys remain the primary path.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PROVIDER_BASE_URL = String(
  process.env.PROVIDER_BASE_URL || 'https://openrouter.ai/api/v1'
).replace(/\/+$/, '');
const PROVIDER_API_KEY = process.env.PROVIDER_API_KEY || '';
// Optional chat lane: the site's own chat backend (OpenAI-compatible — e.g. the
// Groq endpoint the website itself falls back to). When set, /v1/chat/completions
// and vendor-model resolution use it; media/analyze stay on PROVIDER_*.
const CHAT_BASE_URL = String(process.env.CHAT_BASE_URL || '').replace(/\/+$/, '');
const CHAT_API_KEY = process.env.CHAT_API_KEY || '';
const chatBase = () => CHAT_BASE_URL || PROVIDER_BASE_URL;
const chatKey = () => CHAT_API_KEY || PROVIDER_API_KEY;
// Chat-lane output cap: Groq rejects max_tokens above the model's limit
// (e.g. 16384 on qwen/qwen3.8-27b) — clamp before forwarding. 0 = no clamp.
const CHAT_MAX_TOKENS = Number(process.env.CHAT_MAX_TOKENS || (CHAT_BASE_URL ? 16384 : 0));
const KEYS_FILE = process.env.KEYS_FILE || path.join(__dirname, 'keys.json');
const DEFAULT_RPM = Math.max(1, Number(process.env.RATE_LIMIT_RPM || 30));
const KEY_SIGNING_SECRET = process.env.KEY_SIGNING_SECRET || '';
const KEY_ADMIN_TOKEN = process.env.KEY_ADMIN_TOKEN || '';
// Anonymous media trials: free image/video generations per IP per UTC day
// (0 disables — every media request then needs an sk-orbit key). Best-effort
// per-instance counter; keys/tokens stay the primary auth path.
const MEDIA_FREE_PER_DAY = Math.max(0, Number(process.env.MEDIA_FREE_PER_DAY ?? 2));
const BODY_LIMIT = 5_000_000; // 5 MB (analyze carries base64 images; Vercel caps ~4.5 MB anyway)
const MAX_ANALYZE_IMAGES = 3;
const MAX_IMAGE_CHARS = 1_200_000; // ~900 KB raw after base64
const KEY_TTL_MS = 30 * 24 * 60 * 60 * 1000; // signed keys live 30 days

let catalog;
try {
  catalog = JSON.parse(fs.readFileSync(path.join(__dirname, 'models.json'), 'utf8'));
} catch (e) {
  catalog = { default: 'orbit', models: [] };
  catalog._error = `models.json missing: ${e.message}`;
}
const MODELS = Array.isArray(catalog.models) ? catalog.models : [];
const modelMap = new Map(MODELS.map((m) => [m.id, m]));
const DEFAULT_MODEL = catalog.default || 'orbit';

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function apiError(res, status, message, type = 'invalid_request_error') {
  sendJSON(res, status, { error: { message, type, code: null } });
}

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function hmac(data) {
  return crypto.createHmac('sha256', KEY_SIGNING_SECRET || 'missing-secret').update(data).digest();
}

// keys.json (file-based, self-hosting) + API_KEYS env (serverless) — hashed store.
function loadKeys() {
  let store = {};
  try {
    store = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8'));
  } catch {
    /* no file (serverless) — env keys below still apply */
  }
  const envKeys = String(process.env.API_KEYS || '')
    .split(/[\s,]+/)
    .filter(Boolean);
  for (const k of envKeys) {
    const h = sha256(k);
    if (!store[h]) store[h] = { label: 'env', createdAt: 'env', rpm: DEFAULT_RPM };
  }
  return store;
}

/** Verify a stateless signed key: sk-orbit-<b64url payload>.<b64url hmac> */
function verifySignedKey(raw) {
  if (!KEY_SIGNING_SECRET) return { error: 'server has no KEY_SIGNING_SECRET' };
  const m = /^sk-orbit-([A-Za-z0-9_-]{10,})\.([A-Za-z0-9_-]{10,})$/.exec(raw);
  if (!m) return null; // not a signed key — maybe an env key
  const [, payloadB64, sigB64] = m;
  const expect = b64url(hmac(payloadB64)); // same base64url form as at mint time
  const a = Buffer.from(sigB64);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { error: 'bad signature' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { error: 'bad payload' };
  }
  if (payload.v !== 1) return { error: 'unsupported key version' };
  if (payload.exp && Date.now() > payload.exp) return { error: 'key expired' };
  return { payload };
}

function mintKey() {
  const now = Date.now();
  const payload = { v: 1, iat: now, exp: now + KEY_TTL_MS, id: crypto.randomBytes(4).toString('hex') };
  const p = b64url(JSON.stringify(payload));
  const sig = b64url(hmac(p));
  return { key: `sk-orbit-${p}.${sig}`, expiresAt: new Date(payload.exp).toISOString() };
}

const buckets = new Map();

function checkAuth(req) {
  const m = /^Bearer\s+(\S+)/i.exec(req.headers.authorization || '');
  if (!m) {
    return {
      status: 401,
      message:
        'Missing API key. Send "Authorization: Bearer <key>". Generate one at /keys/ or with: node gateway/keys.js create',
    };
  }
  const raw = m[1];
  const hash = sha256(raw);

  // 1) stateless signed key?
  const signed = verifySignedKey(raw);
  if (signed && signed.error) return { status: 401, message: `Invalid API key: ${signed.error}.` };
  if (signed && signed.payload) {
    return rateLimit(hash);
  }
  // 2) env / file key?
  const rec = loadKeys()[hash];
  if (!rec) return { status: 401, message: 'Invalid API key.' };
  return rateLimit(hash);
}

function rateLimit(hash) {
  const now = Date.now();
  const rpm = DEFAULT_RPM;
  const hits = (buckets.get(hash) || []).filter((t) => now - t < 60_000);
  if (hits.length >= rpm) {
    return { status: 429, message: `Rate limit exceeded (${rpm}/min for this key). Try again shortly.` };
  }
  hits.push(now);
  buckets.set(hash, hits);
  return { ok: true };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function handleModels(res) {
  sendJSON(res, 200, {
    object: 'list',
    data: MODELS.map((m) => ({
      id: m.id,
      object: 'model',
      created: 1_767_000_000,
      owned_by: 'orbitai',
      description: m.description || undefined,
    })),
  });
}

/* ---- vendor -> live chat upstream (site-picker aliases, models.json) ---- */
const VENDOR_CHAT_KWS = {
  openai: { kw: ['openai/'] },
  anthropic: { kw: ['anthropic/claude'] },
  google: { kw: ['google/gemini'] },
  gemma: { kw: ['google/gemma', 'gemma'] },
  xai: { kw: ['x-ai/', 'xai/'] },
  meta: { kw: ['meta-llama/', 'meta/'] },
  mistral: { kw: ['mistralai/', 'mistral/'] },
  deepseek: { kw: ['deepseek/'] },
  qwen: { kw: ['qwen/'] },
  moonshot: { kw: ['moonshotai/', 'kimi'] },
  zhipu: { kw: ['z-ai/', 'zhipu/', 'glm-'] },
  auto: { kw: ['google/gemini'] },
};
// Used only when the live catalog can't be fetched — per lane, since the
// two lanes host different ids. Chat lane: the website's known-good Groq ids.
const FB_PROVIDER = {
  openai: 'openai/gpt-4.1',
  anthropic: 'anthropic/claude-sonnet-4',
  google: 'google/gemini-2.5-flash',
  gemma: 'google/gemma-3-27b-it',
  xai: 'x-ai/grok-4',
  meta: 'meta-llama/llama-3.3-70b-instruct',
  mistral: 'mistralai/mistral-large-2411',
  deepseek: 'deepseek/deepseek-chat',
  qwen: 'qwen/qwen3-235b-a22b',
  moonshot: 'moonshotai/kimi-k2',
  zhipu: 'z-ai/glm-4.5',
  auto: 'google/gemini-2.5-flash',
};
const FB_CHAT_UNIVERSAL = 'qwen/qwen3.8-27b'; // verified live on the site's Groq lane
// The website's own proven fallback chain — tried when a model is 429'd
// (Groq's token-per-day limits are per model, so rotation multiplies quota).
const CHAT_LANE_MODELS = ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'];

// Provider's live /models catalog (text-output models only), cached 6h —
// vendor aliases resolve against it so they never point at dead slugs.
let chatCatalog = null; // { ids: [], at }
let orFree = null; // { ids: [], at } — OpenRouter free-model candidates

async function liveChatIds() {
  if (chatCatalog && Date.now() - chatCatalog.at < 6 * 60 * 60 * 1000) return chatCatalog.ids;
  const empty = [];
  try {
    const r = await fetch(`${chatBase()}/models`, {
      headers: chatKey() ? { authorization: `Bearer ${chatKey()}` } : {},
    });
    if (!r.ok) throw new Error(`catalog HTTP ${r.status}`);
    const j = await r.json();
    const ids = (Array.isArray(j.data) ? j.data : [])
      .filter((m) => {
        if (!m || !m.id) return false;
        const out = m.output_modalities;
        return !Array.isArray(out) || out.includes('text'); // chat-capable only
      })
      .map((m) => m.id);
    chatCatalog = { ids, at: Date.now() };
    return ids;
  } catch {
    chatCatalog = { ids: empty, at: Date.now() };
    return empty;
  }
}

// OpenRouter FREE-model candidates: $0, no credit purchase required, rate
// limited by requests/day (not tokens/min) — the escape hatch when every
// Groq model rejects the input size. Router id first (it picks a fitting
// free model), then real :free ids from the provider catalog.
async function liveFreeIds() {
  const router = 'openrouter/free';
  const cached = orFree;
  if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached.ids;
  let ids = [router];
  try {
    const r = await fetch(`${PROVIDER_BASE_URL}/models`, {
      headers: PROVIDER_API_KEY ? { authorization: `Bearer ${PROVIDER_API_KEY}` } : {},
    });
    if (r.ok) {
      const j = await r.json();
      const free = (Array.isArray(j.data) ? j.data : [])
        .filter((m) => {
          if (!m || typeof m.id !== 'string' || m.id.indexOf(':free') === -1) return false;
          const out = m.output_modalities;
          if (Array.isArray(out) && !out.includes('text')) return false;
          const sp = m.supported_parameters;
          // Codex always sends tools — skip free models known to reject them
          return !Array.isArray(sp) || sp.includes('tools');
        })
        .map((m) => m.id);
      // tool-capable picks first; the auto-router (unknown capability) last
      ids = [...free.filter((f) => f !== router), router].slice(0, 3);
    }
  } catch {
    /* catalog unreachable — the static router id is still worth trying */
  }
  orFree = { ids, at: Date.now() };
  return ids;
}

async function resolveVendorUpstream(vendor) {
  const spec = VENDOR_CHAT_KWS[vendor] || VENDOR_CHAT_KWS.auto;
  const ids = await liveChatIds();
  for (const k of spec.kw) {
    const hit = ids.find((id) => id.toLowerCase().includes(k));
    if (hit) return hit;
  }
  if (CHAT_BASE_URL) return FB_CHAT_UNIVERSAL; // chat lane: site-style catch-all (open model)
  return FB_PROVIDER[vendor] || FB_PROVIDER.auto;
}

async function handleChat(req, res) {
  const auth = checkAuth(req);
  if (auth.status) {
    return apiError(res, auth.status, auth.message, auth.status === 429 ? 'rate_limit_error' : 'invalid_request_error');
  }

  let body;
  try {
    const raw = await readBody(req);
    body = JSON.parse(raw.toString('utf8'));
  } catch (e) {
    return apiError(res, e.status || 400, e.message || 'Invalid JSON body');
  }

  const requestedModel = typeof body.model === 'string' && body.model ? body.model : DEFAULT_MODEL;
  const entry = modelMap.get(requestedModel);
  const chatLane = !!CHAT_BASE_URL;
  let upstreamModel;
  if (entry && entry.upstream && !chatLane) {
    upstreamModel = entry.upstream; // static upstream (classic aliases, OpenRouter lane)
  } else if (entry) {
    upstreamModel = await resolveVendorUpstream(entry.vendor || 'auto'); // vendor -> live catalog of the active lane
  } else {
    upstreamModel = requestedModel; // passthrough: caller named a provider id directly
  }
  const payload = { ...body, model: upstreamModel };

  // Clamp output-token requests to the active lane's per-model limit
  // (Groq 400s above it; OpenRouter lane defaults to no clamp).
  if (CHAT_MAX_TOKENS > 0) {
    if (typeof payload.max_tokens === 'number' && payload.max_tokens > CHAT_MAX_TOKENS) {
      payload.max_tokens = CHAT_MAX_TOKENS;
    }
    if (typeof payload.max_completion_tokens === 'number' && payload.max_completion_tokens > CHAT_MAX_TOKENS) {
      payload.max_completion_tokens = CHAT_MAX_TOKENS;
    }
  }

  if (!chatKey()) {
    return apiError(
      res,
      503,
      "Server has no provider key configured. Set PROVIDER_API_KEY (and optionally CHAT_BASE_URL/CHAT_API_KEY) in the environment (or your host's secret settings).",
      'server_error'
    );
  }

  // Limit rotation (chat lane only): Groq's token caps are per model and come
  // back as 429 (TPD) or 413 (ITPM) — when the resolved model rejects the
  // request, retry the site's proven chain, then the lane catalog, then
  // OpenRouter's FREE models (request-count limited, NOT token-limited — the
  // escape hatch for Codex-sized inputs). Non-lane requests keep a single try.
  const targets = [{ model: upstreamModel, base: chatBase(), key: chatKey() }];
  if (CHAT_BASE_URL) {
    for (const m of [...CHAT_LANE_MODELS, ...(await liveChatIds())]) {
      if (m && !targets.some((t) => t.model === m) && targets.length < 5) {
        targets.push({ model: m, base: chatBase(), key: chatKey() });
      }
    }
    for (const m of await liveFreeIds()) {
      if (!targets.some((t) => t.model === m) && targets.length < 7) {
        targets.push({ model: m, base: PROVIDER_BASE_URL, key: PROVIDER_API_KEY });
      }
    }
  }

  let up = null;
  let lastLimit = null; // {status, text} of the last rejection (429/413 limit, or skipped target)
  // Per-model output caps ("max_tokens must be less than or equal to 4096")
  // come back as 400 — parse the cap from the message and retry with it
  // instead of failing the request.
  let outCap = typeof payload.max_tokens === 'number' ? payload.max_tokens : undefined;
  let capRetries = 0;
  for (let i = 0; i < targets.length; i++) {
    const tgt = targets[i];
    const attemptPayload = { ...payload, model: tgt.model };
    // Groq's strict validator rejects unknown message properties, and the
    // history legitimately carries extras from other legs of the ladder
    // (reasoning_content from reasoning models, reasoning_details from
    // OpenRouter relays). Whitelist the OpenAI chat fields for lane targets
    // only — OpenRouter fallback targets get the payload untouched.
    if (CHAT_BASE_URL && tgt.base === CHAT_BASE_URL && Array.isArray(attemptPayload.messages)) {
      attemptPayload.messages = attemptPayload.messages.map((m) => {
        if (!m || typeof m !== 'object' || Array.isArray(m)) return m;
        const keep = {};
        for (const k of ['role', 'content', 'name', 'tool_call_id', 'tool_calls', 'function_call']) {
          if (k in m) keep[k] = m[k];
        }
        return keep;
      });
    }
    if (outCap !== undefined) {
      attemptPayload.max_tokens = outCap;
      if (typeof attemptPayload.max_completion_tokens === 'number') {
        attemptPayload.max_completion_tokens = Math.min(attemptPayload.max_completion_tokens, outCap);
      }
    }
    try {
      up = await fetch(`${tgt.base}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tgt.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(attemptPayload),
      });
    } catch (e) {
      return apiError(res, 502, `Upstream provider unreachable: ${e.message}`, 'server_error');
    }
    if (up.status === 400) {
      const text = await up.text();
      const m = /less than or equal to `?(\d+)`?/i.exec(text);
      const n = m ? Number(m[1]) : NaN;
      if (capRetries < 2 && Number.isFinite(n) && n > 0 && (outCap === undefined || n < outCap)) {
        outCap = n;
        capRetries++;
        up = null;
        i--; // retry the SAME target with the model's real cap
        continue;
      }
      // Codex always attaches a `tools` schema; a model that rejects it (no
      // tool support, or a per-request tool-count cap) is the wrong TARGET,
      // not a malformed request — rotate to the next candidate.
      if (
        Array.isArray(payload.tools) && payload.tools.length &&
        /tool calling|does not support (function calling|tools)|`tools` (?:are )?not supported|at most \d+ tools|too many tools/i.test(text)
      ) {
        lastLimit = { status: 400, text };
        up = null;
        continue;
      }
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(text); // genuine validation error — surface it
    }
    if (up.status !== 429 && up.status !== 413) break;
    lastLimit = { status: up.status, text: await up.text() }; // token-limited — next candidate
    up = null;
  }
  if (!up) {
    res.writeHead(lastLimit ? lastLimit.status : 429, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(
      (lastLimit && lastLimit.text) || '{"error":{"message":"rate limited","code":"rate_limit_exceeded"}}'
    );
  }

  if (!up.ok) {
    const text = await up.text();
    res.writeHead(up.status, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(text);
  }

  if (payload.stream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    const reader = up.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
    } catch {
      /* client went away */
    }
    return res.end();
  }

  const data = await up.json();
  if (data && typeof data === 'object' && !Array.isArray(data)) data.model = requestedModel;
  return sendJSON(res, 200, data);
}

/** Mint endpoint: POST /v1/keys with header x-admin-token. */
async function handleMint(req, res) {
  if (!KEY_ADMIN_TOKEN) {
    return apiError(res, 503, 'Key minting is disabled: KEY_ADMIN_TOKEN is not configured on the server.', 'server_error');
  }
  if (!KEY_SIGNING_SECRET) {
    return apiError(res, 503, 'Key minting is disabled: KEY_SIGNING_SECRET is not configured on the server.', 'server_error');
  }
  const admin = String(req.headers['x-admin-token'] || '');
  const ok = admin.length === KEY_ADMIN_TOKEN.length && crypto.timingSafeEqual(Buffer.from(admin), Buffer.from(KEY_ADMIN_TOKEN));
  if (!ok) {
    return apiError(res, 403, 'Wrong admin token.', 'invalid_request_error');
  }
  // drain body (ignored) so keep-alive clients stay happy
  try {
    await readBody(req);
  } catch {
    /* empty body is fine */
  }
  const minted = mintKey();
  return sendJSON(res, 201, { ...minted, base_url_path: '/api/v1' });
}

/* ---------------- Media generation: OpenRouter /images + /videos ------------ */

function guardAuth(req, res) {
  const auth = checkAuth(req);
  if (auth.status) {
    apiError(res, auth.status, auth.message, auth.status === 429 ? 'rate_limit_error' : 'invalid_request_error');
    return false;
  }
  return true;
}

/* --- anonymous free trials (chat-style: no key for the first few) --- */
const trials = new Map(); // `${ip}|${YYYY-MM-DD}` -> count (in-memory, per instance)

function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '');
  if (xf) return xf.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function takeTrial(req) {
  if (!MEDIA_FREE_PER_DAY || !KEY_SIGNING_SECRET) return false;
  const day = new Date().toISOString().slice(0, 10);
  if (trials.size > 5000) {
    for (const k of trials.keys()) if (!k.endsWith(`|${day}`)) trials.delete(k);
  }
  const k = `${clientIp(req)}|${day}`;
  const n = trials.get(k) || 0;
  if (n >= MEDIA_FREE_PER_DAY) return false;
  trials.set(k, n + 1);
  return true;
}

/** Give a consumed trial back when the generation failed upstream
 *  (e.g. 402 insufficient credits) — failures must not eat the free quota. */
function refundTrial(req) {
  if (!MEDIA_FREE_PER_DAY || !KEY_SIGNING_SECRET) return;
  const day = new Date().toISOString().slice(0, 10);
  const k = `${clientIp(req)}|${day}`;
  const n = trials.get(k) || 0;
  if (n > 0) trials.set(k, n - 1);
}

/** Signed 24h token handed to anonymous callers so they can poll/download
 *  the video they just paid a trial for (never authorises NEW generations). */
function issueMediaToken() {
  if (!KEY_SIGNING_SECRET) return '';
  const now = Date.now();
  const p = b64url(
    JSON.stringify({ v: 1, typ: 'media', iat: now, exp: now + 24 * 60 * 60 * 1000, jti: crypto.randomBytes(6).toString('hex') })
  );
  return `mtp-${p}.${b64url(hmac(p))}`;
}

function verifyMediaToken(raw) {
  if (!KEY_SIGNING_SECRET || typeof raw !== 'string') return false;
  const m = /^mtp-([A-Za-z0-9_-]{10,})\.([A-Za-z0-9_-]{10,})$/.exec(raw);
  if (!m) return false;
  const expect = b64url(hmac(m[1]));
  const a = Buffer.from(m[2]);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const pl = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
    return pl.v === 1 && pl.typ === 'media' && Date.now() <= pl.exp;
  } catch {
    return false;
  }
}

/** Generation POSTs: a valid sk-orbit key OR a fresh anonymous trial.
 *  Returns 'key' | 'trial' | false so callers can refund failed trials. */
function guardMediaSubmit(req, res) {
  const auth = checkAuth(req);
  if (!auth.status) return 'key'; // valid key (rate-limited inside checkAuth)
  const missing = auth.status === 401 && /^Missing API key/.test(auth.message);
  if (missing) {
    if (takeTrial(req)) return 'trial';
    apiError(
      res,
      401,
      `Free media trial limit reached (${MEDIA_FREE_PER_DAY}/day per IP). ` +
        'Add an API key to keep going: generate one at /keys/ — or try again tomorrow.',
      'invalid_request_error'
    );
    return false;
  }
  apiError(res, auth.status, auth.message, auth.status === 429 ? 'rate_limit_error' : 'invalid_request_error');
  return false;
}

/** Polling / downloads: key OR the media token issued with the trial. */
function guardMediaRead(req, res) {
  const auth = checkAuth(req);
  if (!auth.status) return true;
  if (verifyMediaToken(String(req.headers['x-media-token'] || ''))) return true;
  apiError(res, auth.status, auth.message, auth.status === 429 ? 'rate_limit_error' : 'invalid_request_error');
  return false;
}

function guardProvider(res) {
  if (PROVIDER_API_KEY) return true;
  apiError(
    res,
    503,
    "Server has no PROVIDER_API_KEY configured. Set it in the environment (or your host's secret settings).",
    'server_error'
  );
  return false;
}

async function proxyJSON(req, res, upstreamPath, init) {
  let up;
  try {
    up = await fetch(`${PROVIDER_BASE_URL}${upstreamPath}`, init);
  } catch (e) {
    apiError(res, 502, `Upstream provider unreachable: ${e.message}`, 'server_error');
    return 502; // 5xx — callers refund trials on any upstream failure
  }
  const text = await up.text();
  res.writeHead(up.status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(text);
  return up.status; // callers refund trials on upstream 4xx/5xx
}

/** GET /v1/images/models | GET /v1/videos/models — public (no cost, no key). */
async function handleMediaModels(req, res, kind) {
  if (!guardProvider(res)) return;
  return proxyJSON(req, res, `/${kind}/models`, {
    headers: { authorization: `Bearer ${PROVIDER_API_KEY}` },
  });
}

/** POST /v1/images and POST /v1/images/generations (sync text-to-image) */
async function handleImageGen(req, res) {
  // validate BEFORE taking a trial — our own 400s must not burn quota
  let body;
  try {
    body = JSON.parse((await readBody(req)).toString('utf8'));
  } catch (e) {
    return apiError(res, e.status || 400, e.message || 'Invalid JSON body');
  }
  if (!body || typeof body.prompt !== 'string' || !body.prompt.trim()) {
    return apiError(res, 400, '"prompt" is required.');
  }
  if (typeof body.model !== 'string' || !body.model) {
    return apiError(res, 400, '"model" is required. List options via GET /v1/images/models.');
  }
  if (!guardProvider(res)) return;
  const auth = guardMediaSubmit(req, res);
  if (!auth) return;
  const status = await proxyJSON(req, res, '/images', {
    method: 'POST',
    headers: { authorization: `Bearer ${PROVIDER_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (auth === 'trial' && status >= 400) refundTrial(req);
}

/** Point polling_url at *our* route so the provider key never leaves the server. */
function rewritePollingUrl(text, id) {
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === 'object' && !Array.isArray(obj) && obj.id) {
      obj.polling_url = `/v1/videos/${encodeURIComponent(obj.id)}`;
      return JSON.stringify(obj);
    }
  } catch {
    /* not JSON — pass through */
  }
  return text;
}

/** POST /v1/videos — submit an async video job (returns immediately). */
async function handleVideoSubmit(req, res) {
  // validate BEFORE taking a trial — our own 400s must not burn quota
  let body;
  try {
    body = JSON.parse((await readBody(req)).toString('utf8'));
  } catch (e) {
    return apiError(res, e.status || 400, e.message || 'Invalid JSON body');
  }
  if (!body || typeof body.model !== 'string' || !body.model) {
    return apiError(res, 400, '"model" is required. List options via GET /v1/videos/models.');
  }
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
    return apiError(res, 400, '"prompt" is required.');
  }
  if (!guardProvider(res)) return;
  const auth = guardMediaSubmit(req, res);
  if (!auth) return;
  let up;
  try {
    up = await fetch(`${PROVIDER_BASE_URL}/videos`, {
      method: 'POST',
      headers: { authorization: `Bearer ${PROVIDER_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    if (auth === 'trial') refundTrial(req);
    return apiError(res, 502, `Upstream provider unreachable: ${e.message}`, 'server_error');
  }
  if (auth === 'trial' && up.status >= 400) refundTrial(req);
  const text = await up.text();
  // hand anonymous callers a poll token (safe: only authorises GET /videos/:id)
  let out = rewritePollingUrl(text, body.model);
  const token = issueMediaToken();
  if (token) {
    try {
      const o = JSON.parse(out);
      if (o && typeof o === 'object' && !Array.isArray(o)) {
        o.media_token = token;
        out = JSON.stringify(o);
      }
    } catch {
      /* not JSON — pass through */
    }
  }
  res.writeHead(up.status, { 'content-type': 'application/json; charset=utf-8' });
  return res.end(out);
}

/** GET /v1/videos/:id — poll job status. */
async function handleVideoPoll(req, res, id) {
  if (!guardMediaRead(req, res)) return;
  if (!guardProvider(res)) return;
  let up;
  try {
    up = await fetch(`${PROVIDER_BASE_URL}/videos/${encodeURIComponent(id)}`, {
      headers: { authorization: `Bearer ${PROVIDER_API_KEY}` },
    });
  } catch (e) {
    return apiError(res, 502, `Upstream provider unreachable: ${e.message}`, 'server_error');
  }
  const text = await up.text();
  res.writeHead(up.status, { 'content-type': 'application/json; charset=utf-8' });
  return res.end(rewritePollingUrl(text, id));
}

/** GET /v1/videos/:id/content — stream the generated MP4 to the browser. */
async function handleVideoContent(req, res, id, searchParams) {
  if (!guardMediaRead(req, res)) return;
  if (!guardProvider(res)) return;
  const idx = searchParams.get('index');
  const qs = idx ? `?index=${encodeURIComponent(idx)}` : '';
  let up;
  try {
    up = await fetch(`${PROVIDER_BASE_URL}/videos/${encodeURIComponent(id)}/content${qs}`, {
      headers: { authorization: `Bearer ${PROVIDER_API_KEY}` },
    });
  } catch (e) {
    return apiError(res, 502, `Upstream provider unreachable: ${e.message}`, 'server_error');
  }
  if (!up.ok) {
    const text = await up.text();
    res.writeHead(up.status, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(text);
  }
  const headers = { 'content-type': up.headers.get('content-type') || 'video/mp4' };
  const len = up.headers.get('content-length');
  if (len) headers['content-length'] = len;
  res.writeHead(200, headers);
  const reader = up.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
  } catch {
    /* client went away */
  }
  return res.end();
}

/* ---------------- Vision analysis: POST /v1/analyze ----------------------- */

// OpenRouter's public /models catalog, cached — used to pick a live
// vision-capable model matching the visitor's chosen site vendor.
let visionCatalog = null; // { all: [], vision: [], at }

async function loadVisionCatalog() {
  if (visionCatalog && Date.now() - visionCatalog.at < 6 * 60 * 60 * 1000) return visionCatalog;
  const empty = { all: [], vision: [], at: Date.now() };
  try {
    const r = await fetch(`${PROVIDER_BASE_URL}/models`, {
      headers: PROVIDER_API_KEY ? { authorization: `Bearer ${PROVIDER_API_KEY}` } : {},
    });
    if (!r.ok) throw new Error(`catalog HTTP ${r.status}`);
    const j = await r.json();
    const data = Array.isArray(j.data) ? j.data : [];
    const all = data.map((m) => m && m.id).filter(Boolean);
    const vision = data
      .filter((m) => Array.isArray(m.input_modalities) && m.input_modalities.includes('image'))
      .map((m) => m.id)
      .filter(Boolean);
    visionCatalog = { all, vision: vision.length ? vision : all, at: Date.now() };
  } catch {
    visionCatalog = empty;
  }
  return visionCatalog;
}

async function resolveVisionModel(vendor) {
  const cat = await loadVisionCatalog();
  const pool = cat.vision;
  if (!pool.length) return 'google/gemini-2.5-flash'; // last-resort slug
  const v = String(vendor || '').toLowerCase();
  const kw = /gpt|openai/.test(v) ? ['openai/']
    : /claude|anthropic/.test(v) ? ['anthropic/']
    : /gemini|google|gemma/.test(v) ? ['google/gemini']
    : /grok|x\.?\s?ai/.test(v) ? ['x-ai/', 'xai/']
    : /qwen/.test(v) ? ['qwen/']
    : /deepseek/.test(v) ? ['deepseek/']
    : /mistral|ministral/.test(v) ? ['mistral/']
    : /kimi|moonshot/.test(v) ? ['moonshot/']
    : /glm|zhipu|z\.?\s?ai/.test(v) ? ['z-ai/', 'zhipu/']
    : /meta|llama|muse/.test(v) ? ['meta/']
    : [];
  for (const k of kw) {
    const hit = pool.find((id) => id.toLowerCase().includes(k));
    if (hit) return hit;
  }
  const cheap = pool.find((id) => id.includes('gemini') && id.includes('flash'));
  return cheap || pool[0];
}

/** POST /v1/analyze — image understanding. {prompt, images:[dataUrl], vendor} */
async function handleAnalyze(req, res) {
  // validate BEFORE taking a trial — our own 400s must not burn quota
  let body;
  try {
    body = JSON.parse((await readBody(req)).toString('utf8'));
  } catch (e) {
    return apiError(res, e.status || 400, e.message || 'Invalid JSON body');
  }
  const images = Array.isArray(body && body.images) ? body.images.slice(0, MAX_ANALYZE_IMAGES) : [];
  if (!images.length) {
    return apiError(res, 400, '"images" is required: an array of data:image/...;base64,... URLs.');
  }
  for (const im of images) {
    if (typeof im !== 'string' || !im.startsWith('data:image/') || im.length > MAX_IMAGE_CHARS) {
      return apiError(
        res,
        400,
        `Each image must be a data:image URL under ${Math.round(MAX_IMAGE_CHARS / 1000)}KB (downscale client-side).`
      );
    }
  }
  if (!guardProvider(res)) return;
  const auth = guardMediaSubmit(req, res); // free daily trial OR sk-orbit key
  if (!auth) return;
  const prompt =
    typeof body.prompt === 'string' && body.prompt.trim()
      ? body.prompt
      : 'Describe and analyze this image in detail.';
  const model = await resolveVisionModel(typeof body.vendor === 'string' ? body.vendor : '');

  const content = [{ type: 'text', text: prompt }];
  for (const im of images) content.push({ type: 'image_url', image_url: { url: im } });

  let up;
  try {
    up = await fetch(`${PROVIDER_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${PROVIDER_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content }],
        max_tokens: 1200,
      }),
    });
  } catch (e) {
    if (auth === 'trial') refundTrial(req);
    return apiError(res, 502, `Upstream provider unreachable: ${e.message}`, 'server_error');
  }
  if (auth === 'trial' && up.status >= 400) refundTrial(req);
  const text = await up.text();
  if (!up.ok) {
    res.writeHead(up.status, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(text);
  }
  let reply = '';
  try {
    const j = JSON.parse(text);
    const msg = j.choices && j.choices[0] && j.choices[0].message;
    if (msg) {
      reply = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || '');
    }
  } catch {
    /* not JSON */
  }
  if (!reply) return apiError(res, 502, 'Vision provider returned no content.', 'server_error');
  return sendJSON(res, 200, { reply, model });
}

/** Strip the Vercel /api prefix so routes are identical everywhere. */
function normalizePath(pathname) {
  if (pathname === '/api') return '/';
  if (pathname.startsWith('/api/')) return pathname.slice(4);
  return pathname;
}

function handler(req, res) {
  // CORS — lets the /keys/ page (or any local page) call the gateway cross-origin
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
  res.setHeader('access-control-allow-headers', 'authorization,content-type,x-admin-token,x-media-token');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url || '/', 'http://localhost');
  // vercel.json rewrites /api/* -> the /api function and passes the
  // original tail as ?path=... — rebuild the real path from it.
  let pathname = url.pathname;
  const qp = url.searchParams.get('path');
  if (qp !== null && (pathname === '/api' || pathname === '/api/')) {
    pathname = '/api/' + String(qp).replace(/^\/+/, '');
  }
  const route = `${req.method} ${normalizePath(pathname)}`;

  const run = async () => {
    if (route === 'GET /health') {
      // Diagnostics: probe upstream + our own public chain so a broken
      // layer is visible without server logs (each probe reports status
      // + the first ~180 chars of the body).
      const probes = {};
      const authH = PROVIDER_API_KEY ? { authorization: `Bearer ${PROVIDER_API_KEY}` } : {};
      const probe = async (name, url, init) => {
        try {
          const t0 = Date.now();
          const r = await fetch(url, init);
          const text = await r.text();
          probes[name] = `${r.status} (${Date.now() - t0}ms) ${text.slice(0, 180)}`;
        } catch (e) {
          probes[name] = `ERR ${e.message}`;
        }
      };
      await probe('upModels', `${PROVIDER_BASE_URL}/models`, { headers: authH });
      if (CHAT_BASE_URL) {
        await probe('upChatModels', `${chatBase()}/models`, {
          headers: chatKey() ? { authorization: `Bearer ${chatKey()}` } : {},
        });
      }
      await probe('upImagesModels', `${PROVIDER_BASE_URL}/images/models`, { headers: authH });
      await probe(
        'upImagesPostFree400',
        `${PROVIDER_BASE_URL}/images`,
        {
          method: 'POST',
          headers: { ...authH, 'content-type': 'application/json' },
          body: '{}', // validation-rejected upstream: proves the POST endpoint exists at no cost
        }
      );
      const rawKey = String(process.env.API_KEYS || '').split(',')[0].trim();
      const isLocal = /^(127\.0\.0\.1|localhost)/.test(String(req.headers.host || ''));
      const proto = isLocal ? 'http' : String(req.headers['x-forwarded-proto'] || 'https');
      const host = req.headers.host || 'orbit-ai-jusnies-projects.vercel.app';
      await probe(
        'selfGenerationsRoute',
        `${proto}://${host}/api/v1/images/generations`,
        {
          method: 'POST',
          headers: {
            ...(rawKey ? { authorization: `Bearer ${rawKey}` } : {}),
            'content-type': 'application/json',
          },
          body: '{}', // our own validation error (missing prompt) — proves the user's exact route
        }
      );
      await probe('selfV1Models', `${proto}://${host}/api/v1/models`, {
        headers: rawKey ? { authorization: `Bearer ${rawKey}` } : {},
      });
      return sendJSON(res, 200, {
        ok: true,
        provider: PROVIDER_BASE_URL,
        providerKey: PROVIDER_API_KEY ? 'set' : 'missing',
        chatBase: CHAT_BASE_URL || null,
        chatKey: CHAT_BASE_URL ? (CHAT_API_KEY ? 'set' : 'missing') : 'off',
        chatMaxTokens: CHAT_MAX_TOKENS,
        chatFree: CHAT_BASE_URL ? await liveFreeIds() : null, // escape-hatch candidates (proves ladder end)
        models: MODELS.length,
        minting: KEY_ADMIN_TOKEN && KEY_SIGNING_SECRET ? 'enabled' : 'disabled',
        mediaFreePerDay: MEDIA_FREE_PER_DAY,
        probes,
      });
    }
    if (route === 'GET /v1/models') {
      const auth = checkAuth(req);
      if (auth.status) {
        return apiError(res, auth.status, auth.message, auth.status === 429 ? 'rate_limit_error' : 'invalid_request_error');
      }
      return handleModels(res);
    }
    if (route === 'POST /v1/keys') return handleMint(req, res);
    if (route === 'POST /v1/chat/completions') return handleChat(req, res);
    if (route === 'GET /v1/images/models') return handleMediaModels(req, res, 'images');
    if (route === 'POST /v1/images' || route === 'POST /v1/images/generations') return handleImageGen(req, res);
    if (route === 'GET /v1/videos/models') return handleMediaModels(req, res, 'videos');
    if (route === 'POST /v1/videos') return handleVideoSubmit(req, res);
    if (route === 'POST /v1/analyze') return handleAnalyze(req, res);
    let m;
    if ((m = /^GET \/v1\/videos\/([^/]+)\/content$/.exec(route))) {
      return handleVideoContent(req, res, decodeURIComponent(m[1]), url.searchParams);
    }
    if ((m = /^GET \/v1\/videos\/([^/]+)$/.exec(route))) {
      return handleVideoPoll(req, res, decodeURIComponent(m[1]));
    }
    return apiError(
      res,
      404,
      `Unknown route: ${route}. Available: GET /v1/models, POST /v1/chat/completions, POST /v1/keys, ` +
        'GET /v1/images/models, POST /v1/images, GET /v1/videos/models, POST /v1/videos, ' +
        'GET /v1/videos/:id, GET /v1/videos/:id/content, POST /v1/analyze, GET /health'
    );
  };

  run().catch((e) => {
    if (!res.headersSent) apiError(res, 500, e.message || 'Internal error', 'server_error');
    else res.end();
  });
}

handler.MODELS = MODELS;
handler.PROVIDER_BASE_URL = PROVIDER_BASE_URL;
handler.PROVIDER_API_KEY = PROVIDER_API_KEY;
handler.KEYS_FILE = KEYS_FILE;

module.exports = handler;
