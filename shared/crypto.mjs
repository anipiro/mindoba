// Ed25519 signatures over canonical JSON. Used for every mandate in the system.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { KEYS_DIR } from './config.mjs';

/** Deterministic JSON: object keys sorted, so the same object always hashes the same. */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
    .join(',')}}`;
}

export const sha256 = (input) =>
  crypto.createHash('sha256').update(typeof input === 'string' ? input : canonical(input)).digest('hex');

export function sign(payload, privateKeyPem) {
  return crypto.sign(null, Buffer.from(canonical(payload)), privateKeyPem).toString('base64url');
}

export function verify(payload, signature, publicKeyPem) {
  if (!signature || !publicKeyPem) return false;
  try {
    return crypto.verify(null, Buffer.from(canonical(payload)), publicKeyPem, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

export const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;

const publicFile = () => path.join(KEYS_DIR, 'public.json');

/** Creates a key pair for every party that does not have one yet. Run once by the launcher. */
export function ensureKeys(parties) {
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  const registry = fs.existsSync(publicFile()) ? JSON.parse(fs.readFileSync(publicFile(), 'utf8')) : {};
  for (const party of parties) {
    const keyFile = path.join(KEYS_DIR, `${party}.key.pem`);
    if (registry[party] && fs.existsSync(keyFile)) continue;
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    registry[party] = publicKey.export({ type: 'spki', format: 'pem' });
  }
  fs.writeFileSync(publicFile(), JSON.stringify(registry, null, 2));
  return registry;
}

/**
 * A random token shared by the local services, created once by the launcher.
 * Demo and admin endpoints accept a call only with it, so a request that
 * reaches a service from outside (for example through a public tunnel) cannot
 * change demo state unless it came through the authenticated console.
 */
export function ensureInternalToken() {
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  const file = path.join(KEYS_DIR, 'internal-token');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(24).toString('hex'));
  return fs.readFileSync(file, 'utf8');
}

let internalToken = null;
export function loadInternalToken() {
  // Not cached while missing: a process may ask before the launcher has written the file.
  if (!internalToken) {
    try {
      internalToken = fs.readFileSync(path.join(KEYS_DIR, 'internal-token'), 'utf8');
    } catch {
      internalToken = null;
    }
  }
  return internalToken;
}

/** A service may load only its own private key. */
export const loadPrivateKey = (party) => fs.readFileSync(path.join(KEYS_DIR, `${party}.key.pem`), 'utf8');

/** The public registry stands in for a real PKI / merchant registry. */
export const loadPublicKeys = () => JSON.parse(fs.readFileSync(publicFile(), 'utf8'));
