// Append-only audit log. Every entry carries the hash of the previous one,
// so a changed or removed line breaks the chain and is detectable. The Guard
// also signs the chain head, so a fully rewritten log does not pass either.
import fs from 'node:fs';
import path from 'node:path';
import { sha256, sign } from '../../shared/crypto.mjs';

const GENESIS = '0'.repeat(64);

/**
 * @param {string} file
 * @param {string} [privateKey]  the Guard's key, used to sign the chain head
 */
export function createAuditLog(file, privateKey) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const entries = fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
  const listeners = new Set();

  function verify() {
    let previous = GENESIS;
    for (const entry of entries) {
      const { hash, ...body } = entry;
      if (body.prev_hash !== previous || sha256(body) !== hash) return { valid: false, broken_at: entry.seq };
      previous = hash;
    }
    return { valid: true, entries: entries.length, head: previous };
  }

  return {
    /**
     * @param {string} actor  user | agent | guard | merchant:<id> | bank
     * @param {string} type   event name, for example payment_authorized
     */
    record(actor, type, mandateId, data = {}) {
      const body = {
        seq: entries.length + 1,
        ts: new Date().toISOString(),
        actor,
        type,
        mandate_id: mandateId || null,
        data,
        prev_hash: entries.at(-1)?.hash || GENESIS,
      };
      const entry = { ...body, hash: sha256(body) };
      entries.push(entry);
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
      for (const listener of listeners) listener(entry);
      return entry;
    },
    list: (mandateId) => (mandateId ? entries.filter((e) => e.mandate_id === mandateId) : entries),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    verify,
    /** The current chain head, signed with the Guard's key. Verifiable with the Guard's public key. */
    signedHead() {
      const state = verify();
      const payload = { type: 'AuditHead', valid: state.valid, entries: state.entries ?? entries.length, head: state.head ?? null, signed_at: new Date().toISOString() };
      return { payload, signature: privateKey ? sign(payload, privateKey) : null };
    },
  };
}
