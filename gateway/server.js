#!/usr/bin/env node
'use strict';
/** Standalone runner for the OrbitAi gateway (same core as the Vercel function). */
const http = require('node:http');
const handler = require('./app.js');

const PORT = Number(process.env.PORT || 8787);

http.createServer((req, res) => handler(req, res)).listen(PORT, '0.0.0.0', () => {
  console.log(`OrbitAi gateway listening on http://0.0.0.0:${PORT}`);
  console.log(`  models:    ${handler.MODELS.length} (${handler.MODELS.map((m) => m.id).join(', ')})`);
  console.log(`  upstream:  ${handler.PROVIDER_BASE_URL}`);
  console.log(`  provider key: ${handler.PROVIDER_API_KEY ? 'set' : 'MISSING (requests will return 503)'}`);
  console.log(`  keys file: ${handler.KEYS_FILE}`);
});
