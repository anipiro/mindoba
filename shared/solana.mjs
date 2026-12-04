// Solana Devnet rail: transfers that carry a memo binding them to a Payment
// Mandate, and independent on-chain verification of those transfers.
// Devnet only: the RPC endpoint is checked and anything else is refused.
import fs from 'node:fs';
import path from 'node:path';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
} from '@solana/web3.js';
import { KEYS_DIR } from './config.mjs';

export const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';
/** First 32 characters of the Devnet genesis hash, the same value the CAIP-2 id "solana:EtWT…" uses. */
export const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const MEMO_PROGRAM = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');

/** Demo conversion only: shop prices are in GEL, the Devnet rail settles in test SOL. */
export const LAMPORTS_PER_GEL = Number(process.env.LAMPORTS_PER_GEL || 100_000);
export const gelToLamports = (gel) => Math.round(Number(gel) * LAMPORTS_PER_GEL);
export const lamportsToSol = (lamports) => lamports / LAMPORTS_PER_SOL;
export const explorerTx = (signature) => `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
export const explorerAddress = (address) => `https://explorer.solana.com/address/${address}?cluster=devnet`;

let connection = null;
let checked = false;

/** Returns a connection, after making sure the endpoint really is Devnet. */
export async function devnet() {
  connection ||= new Connection(RPC_URL, 'confirmed');
  if (!checked) {
    const genesis = await connection.getGenesisHash();
    if (!genesis.startsWith(DEVNET_GENESIS)) throw new Error('SOLANA_RPC_URL is not a Devnet endpoint. Only Devnet is allowed.');
    checked = true;
  }
  return connection;
}

const walletFile = (name) => path.join(KEYS_DIR, `solana-${name}.json`);

/** Creates a Devnet wallet for each party that has none. The files stay in data/keys, outside git. */
export function ensureWallets(names) {
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  const addresses = {};
  for (const name of names) {
    if (!fs.existsSync(walletFile(name))) {
      fs.writeFileSync(walletFile(name), JSON.stringify([...Keypair.generate().secretKey]));
    }
    addresses[name] = loadWallet(name).publicKey.toBase58();
  }
  fs.writeFileSync(path.join(KEYS_DIR, 'solana-addresses.json'), JSON.stringify(addresses, null, 2));
  return addresses;
}

export const loadWallet = (name) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(walletFile(name), 'utf8'))));

/** Public addresses of every party, the Solana counterpart of the public key registry. */
export function walletAddresses() {
  const file = path.join(KEYS_DIR, 'solana-addresses.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

export async function balanceOf(address) {
  return (await devnet()).getBalance(new PublicKey(address));
}

/** Sends lamports with a memo and waits for confirmation. Returns the transaction signature. */
export async function transferWithMemo(from, toAddress, lamports, memo) {
  const conn = await devnet();
  const transaction = new Transaction().add(
    SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: new PublicKey(toAddress), lamports }),
    new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(memo, 'utf8') }),
  );
  return sendAndConfirmTransaction(conn, transaction, [from], { commitment: 'confirmed' });
}

/**
 * Reads a transaction back from the chain and checks it against what was agreed.
 * @returns {Promise<{ok: boolean, reason?: string, lamports?: number, from?: string, slot?: number}>}
 */
export async function verifyTransfer(signature, { to, minLamports, memo, from }) {
  if (typeof signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(signature)) {
    return { ok: false, reason: 'not a transaction signature' };
  }
  const conn = await devnet();
  let parsed = null;
  for (let attempt = 0; attempt < 5 && !parsed; attempt += 1) {
    parsed = await conn.getParsedTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    if (!parsed) await new Promise((resolve) => setTimeout(resolve, 800));
  }
  if (!parsed) return { ok: false, reason: 'transaction not found on Devnet' };
  if (parsed.meta?.err) return { ok: false, reason: 'transaction failed on chain' };

  const instructions = parsed.transaction.message.instructions;
  const transfer = instructions.find(
    (ix) => ix.program === 'system' && ix.parsed?.type === 'transfer' && ix.parsed.info.destination === to,
  );
  if (!transfer) return { ok: false, reason: 'no transfer to the expected wallet' };
  if (transfer.parsed.info.lamports < minLamports) return { ok: false, reason: 'transferred amount is too low' };
  if (from && transfer.parsed.info.source !== from) return { ok: false, reason: 'transfer came from an unexpected wallet' };
  const memos = instructions.filter((ix) => ix.program === 'spl-memo').map((ix) => String(ix.parsed));
  if (memo && !memos.includes(memo)) return { ok: false, reason: 'memo does not match the Payment Mandate' };
  return { ok: true, lamports: transfer.parsed.info.lamports, from: transfer.parsed.info.source, slot: parsed.slot };
}
