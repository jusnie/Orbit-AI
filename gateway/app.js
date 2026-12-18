'use strict';
/**
 * OrbitAi gateway core — exported as a plain (req, res) handler so it runs
 * both standalone (server.js) and as a Vercel serverless function (api/[...slug].js).
 *
 * Routes (an optional leading /api prefix is stripped for Vercel):
 *   GET  /v1/models
 *   POST /v1/chat/completions
 *   GET  /health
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
const BODY_LIMIT = 2_000_000; // 2 MB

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

// keys.json (file-based, used when self-hosting) + API_KEYS env (used on
// serverless hosts where the filesystem is read-only). Only hashes are kept.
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

const buckets = new Map();

function checkAuth(req) {
  const m = /^Bearer\s+(\S+)/i.exec(req.headers.authorization || '');
  if (!m) {
    return {
      status: 401,
      message:
        'Missing API key. Send "Authorization: Bearer <key>". Create one with: node gateway/keys.js create',
    };
  }
  const hash = sha256(m[1]);
  const rec = loadKeys()[hash];
  if (!rec) return { status: 401, message: 'Invalid API key.' };

  const now = Date.now();
  const rpm = Number(rec.rpm) || DEFAULT_RPM;
  const hits = (buckets.get(hash) || []).filter((t) => now - t < 60_000);
  if (hits.length >= rpm) {
    return { status: 429, message: `Rate limit exceeded (${rpm}/min for this key). Try again shortly.` };
  }
  hits.push(now);
  buckets.set(hash, hits);
  return { rec };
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

/** Strip the Vercel /api prefix so routes are identical everywhere. */
function normalizePath(pathname) {
  if (pathname === '/api') return '/';
  if (pathname.startsWith('/api/')) return pathname.slice(4);
  return pathname;
}

function handler(req, res) {
  const url = new URL(req.url || '/', 'http://localhost');
  const route = `${req.method} ${normalizePath(url.pathname)}`;

  const run = async () => {
    if (route === 'GET /health') {
      return sendJSON(res, 200, {
        ok: true,
        provider: PROVIDER_BASE_URL,
        providerKey: PROVIDER_API_KEY ? 'set' : 'missing',
        models: MODELS.length,
      });
    }
    if (route === 'GET /v1/models') {
      const auth = checkAuth(req);
      if (auth.status) {
        return apiError(res, auth.status, auth.message, auth.status === 429 ? 'rate_limit_error' : 'invalid_request_error');
      }
      return handleModels(res);
    }
    if (route === 'POST /v1/chat/completions') return handleChat(req, res);
    return apiError(res, 404, `Unknown route: ${route}. Available: GET /v1/models, POST /v1/chat/completions, GET /health`);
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
