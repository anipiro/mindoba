// Shared configuration: ports, service URLs and data locations.
// Every service reads this file and nothing else from the other services.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  // .env is optional
}

const BASE = Number(process.env.PORT_BASE || 4000);

/** Where a new shop joins: one catalog file, `shops/<id>.json` (see shops/README.md). */
export const SHOPS_DIR = process.env.MINDOBA_SHOPS || path.join(ROOT, 'shops');
export const SHOP_ID = /^[a-z][a-z0-9-]{2,31}$/;

const BUILT_IN = ['eleqtroni', 'iafi-teqnika', 'sakhli-market'];

/** The shops that joined with one file. A file whose id is malformed or taken is skipped. */
function joinedShops() {
  let files = [];
  try {
    files = fs.readdirSync(SHOPS_DIR).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const ids = [];
  for (const file of files) {
    const id = file.slice(0, -'.json'.length);
    if (SHOP_ID.test(id) && !BUILT_IN.includes(id) && !ids.includes(id)) ids.push(id);
  }
  return ids.slice(0, 20);
}

/** Merchant ids double as their sandbox bank client ids. Two tech shops and one grocery shop, plus any that joined. */
export const MERCHANTS = [...BUILT_IN, ...joinedShops()];

/**
 * Hosted (Render and similar): MINDOBA_PUBLIC=1 puts the console on the host's PORT and on every interface.
 * The other services stay on 127.0.0.1 inside the container, so only the console is reachable from outside.
 */
export const PUBLIC = process.env.MINDOBA_PUBLIC === '1';
export const CONSOLE_HOST = PUBLIC ? '0.0.0.0' : '127.0.0.1';

export const PORTS = {
  console: PUBLIC && process.env.PORT ? Number(process.env.PORT) : BASE,
  eleqtroni: BASE + 101,
  'iafi-teqnika': BASE + 102,
  'sakhli-market': BASE + 103,
  ...Object.fromEntries(MERCHANTS.slice(BUILT_IN.length).map((id, i) => [id, BASE + 104 + i])),
  bank: BASE + 200,
  guard: BASE + 300,
  agent: BASE + 400,
};

/** A shop's catalog file: built-in shops ship with the merchant service, joined shops live in SHOPS_DIR. */
export const catalogPath = (id) =>
  BUILT_IN.includes(id) ? path.join(ROOT, 'services', 'merchant', 'catalogs', `${id}.json`) : path.join(SHOPS_DIR, `${id}.json`);

export const url = (service) => `http://127.0.0.1:${PORTS[service]}`;

export const DATA_DIR = process.env.MINDOBA_DATA || path.join(ROOT, 'data');
export const KEYS_DIR = path.join(DATA_DIR, 'keys');

/** Sandbox-only credentials. They exist so the flow has the same shape as a real acquirer API. */
export const SANDBOX_API_KEY = 'sandbox-apikey-not-a-secret';
export const sandboxSecret = (clientId) => `sandbox-secret-${clientId}`;

export const APPROVAL_TIMEOUT_MS = Number(process.env.APPROVAL_TIMEOUT_MS || 240_000);
export const PAYMENT_MANDATE_TTL_MS = 5 * 60_000;

/** Every product category a shop can list. Mandates name a subset. */
export const CATEGORIES = ['audio', 'peripherals', 'monitors', 'accessories', 'home', 'groceries', 'gift_cards'];
