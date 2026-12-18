#!/usr/bin/env node
'use strict';
/**
 * OrbitAi gateway API key manager (zero dependencies).
 *
 *   node keys.js create [label]   -> mint a new sk-orbit-... key (printed once)
 *   node keys.js list             -> show active keys (prefix + label only)
 *   node keys.js revoke <prefix|label>
 *
 * Only sha256 hashes are stored, in keys.json (git-ignored).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const KEYS_FILE = process.env.KEYS_FILE || path.join(__dirname, 'keys.json');
const [cmd, ...args] = process.argv.slice(2);

function load() {
  try {
    return JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8'));
  } catch {
    return {};
  }
}
function save(store) {
  fs.writeFileSync(KEYS_FILE, JSON.stringify(store, null, 2) + '\n');
}
function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

if (cmd === 'create') {
  const label = args[0] || 'default';
  const key = 'sk-orbit-' + crypto.randomBytes(24).toString('hex');
  const store = load();
  store[sha256(key)] = {
    label,
    createdAt: new Date().toISOString(),
    rpm: Math.max(1, Number(process.env.RATE_LIMIT_RPM || 30)),
  };
  save(store);
  console.log('\n  New OrbitAi API key\n');
  console.log(`    ${key}`);
  console.log('\n  Copy it now — only its hash is stored.');
  console.log(`  Label: ${label}   (${Object.keys(store).length} key(s) total)\n`);
} else if (cmd === 'list') {
  const store = load();
  const rows = Object.entries(store);
  if (!rows.length) {
    console.log('  No keys yet. Create one: node keys.js create [label]');
  } else {
    console.log(`  ${rows.length} active key(s) in ${KEYS_FILE}:\n`);
    for (const [hash, rec] of rows) {
      console.log(`    ${hash.slice(0, 12)}…  label=${rec.label}  created=${rec.createdAt}  rpm=${rec.rpm || '?'}`);
    }
    console.log('');
  }
} else if (cmd === 'revoke') {
  const needle = args[0];
  if (!needle) {
    console.error('  Usage: node keys.js revoke <prefix-or-label>');
    process.exit(1);
  }
  const store = load();
  const hits = Object.entries(store).filter(
    ([hash, rec]) => hash.startsWith(needle) || rec.label === needle
  );
  if (!hits.length) {
    console.error(`  No key matching "${needle}". See: node keys.js list`);
    process.exit(1);
  }
  for (const [hash] of hits) delete store[hash];
  save(store);
  console.log(`  Revoked ${hits.length} key(s).`);
} else {
  console.log('\n  OrbitAi gateway key manager\n');
  console.log('    node keys.js create [label]     mint a new key');
  console.log('    node keys.js list               list active keys');
  console.log('    node keys.js revoke <pfx|label> revoke a key\n');
  process.exit(cmd ? 1 : 0);
}
