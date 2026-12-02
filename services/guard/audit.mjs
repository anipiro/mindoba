// Append-only audit log. Every entry carries the hash of the previous one,
// so a changed or removed line breaks the chain and is detectable.
import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from '../../shared/crypto.mjs';

const GENESIS = '0'.repeat(64);

export function createAuditLog(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const entries = fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
  const listeners = new Set();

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
    verify() {
      let previous = GENESIS;
      for (const entry of entries) {
        const { hash, ...body } = entry;
        if (body.prev_hash !== previous || sha256(body) !== hash) return { valid: false, broken_at: entry.seq };
        previous = hash;
      }
      return { valid: true, entries: entries.length, head: previous };
    },
  };
}
