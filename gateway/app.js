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
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PROVIDER_BASE_URL = String(
  process.env.PROVIDER_BASE_URL || 'https://openrouter.ai/api/v1'
).replace(/\/+$/, '');
const PROVIDER_API_KEY = process.env.PROVIDER_API_KEY || '';
const KEYS_FILE = process.env.KEYS_FILE || path.join(__dirname, 'keys.json');
const DEFAULT_RPM = Math.max(1, Number(process.env.RATE_LIMIT_RPM || 30));
const KEY_SIGNING_SECRET = process.env.KEY_SIGNING_SECRET || '';
const KEY_ADMIN_TOKEN = process.env.KEY_ADMIN_TOKEN || '';
const BODY_LIMIT = 2_000_000; // 2 MB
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
  const upstreamModel = entry ? entry.upstream : requestedModel;
  const payload = { ...body, model: upstreamModel };

  if (!PROVIDER_API_KEY) {
    return apiError(
      res,
      503,
      "Server has no PROVIDER_API_KEY configured. Set it in the environment (or your host's secret settings).",
      'server_error'
    );
  }

  let up;
  try {
    up = await fetch(`${PROVIDER_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${PROVIDER_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    return apiError(res, 502, `Upstream provider unreachable: ${e.message}`, 'server_error');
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
    return apiError(res, 502, `Upstream provider unreachable: ${e.message}`, 'server_error');
  }
  const text = await up.text();
  res.writeHead(up.status, { 'content-type': 'application/json; charset=utf-8' });
  return res.end(text);
}

/** GET /v1/images/models | GET /v1/videos/models */
async function handleMediaModels(req, res, kind) {
  if (!guardAuth(req, res)) return;
  if (!guardProvider(res)) return;
  return proxyJSON(req, res, `/${kind}/models`, {
    headers: { authorization: `Bearer ${PROVIDER_API_KEY}` },
  });
}

/** POST /v1/images and POST /v1/images/generations (sync text-to-image) */
async function handleImageGen(req, res) {
  if (!guardAuth(req, res)) return;
  if (!guardProvider(res)) return;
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
  return proxyJSON(req, res, '/images', {
    method: 'POST',
    headers: { authorization: `Bearer ${PROVIDER_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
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
  if (!guardAuth(req, res)) return;
  if (!guardProvider(res)) return;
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
  let up;
  try {
    up = await fetch(`${PROVIDER_BASE_URL}/videos`, {
      method: 'POST',
      headers: { authorization: `Bearer ${PROVIDER_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return apiError(res, 502, `Upstream provider unreachable: ${e.message}`, 'server_error');
  }
  const text = await up.text();
  res.writeHead(up.status, { 'content-type': 'application/json; charset=utf-8' });
  return res.end(rewritePollingUrl(text, body.model));
}

/** GET /v1/videos/:id — poll job status. */
async function handleVideoPoll(req, res, id) {
  if (!guardAuth(req, res)) return;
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
  if (!guardAuth(req, res)) return;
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
  res.setHeader('access-control-allow-headers', 'authorization,content-type,x-admin-token');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url || '/', 'http://localhost');
  const route = `${req.method} ${normalizePath(url.pathname)}`;

  const run = async () => {
    if (route === 'GET /health') {
      return sendJSON(res, 200, {
        ok: true,
        provider: PROVIDER_BASE_URL,
        providerKey: PROVIDER_API_KEY ? 'set' : 'missing',
        models: MODELS.length,
        minting: KEY_ADMIN_TOKEN && KEY_SIGNING_SECRET ? 'enabled' : 'disabled',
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
        'GET /v1/videos/:id, GET /v1/videos/:id/content, GET /health'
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
