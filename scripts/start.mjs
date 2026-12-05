// Starts every component as its own process. Ctrl+C stops them all.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, DATA_DIR, MERCHANTS, PORTS } from '../shared/config.mjs';
import { ensureKeys, ensureInternalToken } from '../shared/crypto.mjs';
import { fetchUsdRate } from '../shared/rate.mjs';

fs.mkdirSync(DATA_DIR, { recursive: true });

// One USD rate for the whole run (TBC Exchange Rates API, else NBG, else fixed), handed to every service.
// It must be set before the Solana module loads, because quotes in USDC or USDG are priced with it.
const rate = await fetchUsdRate();
process.env.MINDOBA_USD_GEL = String(rate.usd_gel);
process.env.MINDOBA_RATE_SOURCE = rate.source;
if (rate.date) process.env.MINDOBA_RATE_DATE = rate.date;
if (rate.source !== 'fixed' && !process.env.USDC_PER_GEL) process.env.USDC_PER_GEL = (1 / rate.usd_gel).toFixed(4);
console.log(`[start] 1 USD = ${rate.usd_gel} GEL (${rate.source === 'tbc' ? 'TBC Exchange Rates API' : rate.source === 'nbg' ? 'National Bank of Georgia' : 'fixed fallback'})`);
const { ensureWallets } = await import('../shared/solana.mjs');
ensureKeys(['user', 'mindoba-guard', ...MERCHANTS]);
ensureInternalToken();
// Devnet wallets: "user" is the user's own wallet (held by the console, like the user's signing
// key), "payer" is the Guard's key (its spending wallet with SOL, the capped delegate with tGEL),
// "escrow" holds paid orders until delivery is confirmed, plus one per shop.
// They are kept between runs so that test funds sent to them are not lost.
ensureWallets(['user', 'payer', 'escrow', ...MERCHANTS]);

// The audit log is per run: the Guard keeps its other state in memory.
fs.rmSync(path.join(DATA_DIR, 'audit.jsonl'), { force: true });
fs.rmSync(path.join(DATA_DIR, 'mock-ledger.json'), { force: true });

const services = [
  { name: 'bank', file: 'services/bank/server.mjs' },
  ...MERCHANTS.map((id) => ({ name: id, file: 'services/merchant/server.mjs', env: { MERCHANT_ID: id } })),
  { name: 'guard', file: 'services/guard/server.mjs' },
  { name: 'agent', file: 'services/agent/server.mjs' },
  { name: 'console', file: 'services/console/server.mjs' },
];

// MINDOBA_ONE_PROCESS=1 (used on hosts with 512 MB): every service runs in this one Node process, each on its
// own port as before, so the libraries are loaded once. Same code, same ports, same trust boundaries over HTTP.
if (process.env.MINDOBA_ONE_PROCESS === '1') {
  for (const { file, env } of services) {
    const service = await import(pathToFileURL(path.join(ROOT, file)).href);
    await service.start(env?.MERCHANT_ID);
  }
} else {
  const children = services.map(({ name, file, env }) => {
    const child = spawn(process.execPath, [path.join(ROOT, file)], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.on('exit', (code) => {
      if (code) console.error(`[start] ${name} stopped with code ${code}`);
    });
    return child;
  });
  const stop = () => {
    for (const child of children) child.kill();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

setTimeout(() => {
  console.log(`\nMindoba is running. Open http://127.0.0.1:${PORTS.console}`);
  if (String(process.env.ACCESS_CODE || '').trim().toLowerCase() === 'off') console.log('ACCESS_CODE=off: visitors who come through a public link get in without a code.\n');
  else console.log(`Visitors who come through a public link are asked for the access code in ${path.join(DATA_DIR, 'access-code.txt')}\n`);
}, 1200);
