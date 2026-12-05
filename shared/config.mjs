// Shared configuration: ports, service URLs and data locations.
// Every service reads this file and nothing else from the other services.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  // .env is optional
}

const BASE = Number(process.env.PORT_BASE || 4000);

/** Merchant ids double as their sandbox bank client ids. Two tech shops and one grocery shop. */
export const MERCHANTS = ['eleqtroni', 'iafi-teqnika', 'sakhli-market'];

export const PORTS = {
  console: BASE,
  eleqtroni: BASE + 101,
  'iafi-teqnika': BASE + 102,
  'sakhli-market': BASE + 103,
  bank: BASE + 200,
  guard: BASE + 300,
  agent: BASE + 400,
};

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
